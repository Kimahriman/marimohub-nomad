import {
  AgentHttpError,
  agentResponseBudget,
  AGENT_TRANSPORT_GRACE_MS,
  buildFindFilesCommand,
  classifyListFilesFailure,
  parseFindFilesOutput,
  readBoundedFile,
  removeUndefined,
  shellQuote,
  validateOutputBudget,
} from '@marimo-hub/compute-commons';
import { requestSandboxAgent } from '@marimo-hub/compute-commons/agentTransport';
import {
  execResult,
  listFilesFailure,
  readFileFailure,
  type BoundedReadOptions,
  type ConnectSandboxOptions,
  type ExecOptions,
  type ExecResult,
  type GitCheckoutOptions,
  type ListFilesOptions,
  type ListFilesResult,
  type ReadFileResult,
  type SandboxFileWrite,
  type SandboxInstance,
  type SandboxProcess,
  type SetEnvVarsOptions,
  type StartProcessOptions,
} from '@marimo-hub/core/ports/sandbox';
import { KERNEL_PORT, type Nomad, type SandboxEndpoint } from './nomad';

const FILE_LIMIT = 25 * 1024 ** 2;
const BATCH_LIMIT = 8 * 1024 ** 2;
const COMMAND_TIMEOUT = 120_000;
const WAIT_TIMEOUT = 30_000;
const RESPONSE_LIMIT = agentResponseBudget(Math.ceil(FILE_LIMIT / 3) * 4);

interface CommandOutput {
  success: boolean;
  stdout: string;
  stderr: string;
  truncated?: boolean;
}

export class NomadSandbox implements SandboxInstance {
  readonly supportsBucketMount = false;
  private opening?: Promise<SandboxEndpoint>;
  private endpoint?: SandboxEndpoint;
  private destroying = false;

  constructor(
    private readonly nomad: Nomad,
    private readonly id: string,
    private readonly options: ConnectSandboxOptions,
    private readonly create: boolean,
  ) {}

  get reconnectReference() {
    return this.endpoint?.allocation ?? this.options.reconnectReference;
  }

  private async resolve(): Promise<SandboxEndpoint> {
    if (this.destroying) throw this.nomad.missing(this.id);
    if (this.endpoint) return this.endpoint;
    this.opening ??= this.nomad.open(
      this.id,
      this.create,
      this.options,
      this.options.reconnectReference,
    );
    try {
      this.endpoint = await this.opening;
      if (this.destroying) throw this.nomad.missing(this.id);
      return this.endpoint;
    } finally {
      this.opening = undefined;
    }
  }

  async ready(): Promise<void> {
    const endpoint = await this.resolve();
    if (!(await this.nomad.allocationRunning(endpoint.allocation, endpoint.jobId))) {
      throw this.nomad.missing(this.id);
    }
  }

  private async agent<T>(
    path: string,
    method: 'GET' | 'POST' | 'DELETE',
    body?: object,
    timeout: number = COMMAND_TIMEOUT,
    maxResponseBytes = RESPONSE_LIMIT,
    parse = true,
  ): Promise<T> {
    const endpoint = await this.resolve();
    if (!(await this.nomad.allocationRunning(endpoint.allocation, endpoint.jobId))) {
      throw this.nomad.missing(this.id);
    }
    try {
      return (await requestSandboxAgent({
        ip: endpoint.agentHost,
        port: endpoint.agentPort,
        token: endpoint.token,
        transport: 'pod-tls',
        path,
        init: { method, body: body === undefined ? undefined : JSON.stringify(body) },
        timeoutMs: timeout === 0 || timeout === Infinity ? 0 : timeout + AGENT_TRANSPORT_GRACE_MS,
        maxResponseBytes,
        parse,
      })) as T;
    } catch (error) {
      const active = await this.nomad
        .allocationRunning(endpoint.allocation, endpoint.jobId)
        .catch(() => undefined);
      if (active === false) throw this.nomad.missing(this.id);
      throw error;
    }
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const { timeout = COMMAND_TIMEOUT, maxOutputBytes } = options;
    if (maxOutputBytes !== undefined) validateOutputBudget(maxOutputBytes);
    const output = await this.agent<CommandOutput>(
      '/exec',
      'POST',
      {
        command,
        timeoutMs: timeout === Infinity ? 0 : timeout,
      },
      timeout,
      agentResponseBudget(maxOutputBytes) ?? RESPONSE_LIMIT,
    );
    if (
      output.truncated ||
      (maxOutputBytes !== undefined &&
        Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr) > maxOutputBytes)
    ) {
      return execResult(false, '', 'Sandbox output limit exceeded', 'BACKEND_ERROR');
    }
    return execResult(output.success, output.stdout, output.stderr);
  }

  async execStream(
    command: string,
    options: ExecOptions = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const result = await this.exec(command, options);
    return new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(result.stdout));
        controller.close();
      },
    });
  }

  async getHomeDirectory(): Promise<string> {
    const result = await this.exec('printf "%s" "$HOME"');
    if (!result.success || !result.stdout.startsWith('/'))
      throw new Error('Could not resolve the sandbox home directory');
    return result.stdout;
  }

  async readFile(path: string): Promise<ReadFileResult> {
    try {
      const { contentBase64 } = await this.agent<{ contentBase64: string }>(
        `/files/read?path=${encodeURIComponent(path)}`,
        'GET',
      );
      const bytes = Buffer.from(contentBase64, 'base64');
      const text = bytes.toString('utf8');
      return Buffer.from(text).equals(bytes)
        ? { success: true, encoding: 'utf-8', content: text }
        : { success: true, encoding: 'base64', content: contentBase64 };
    } catch (error) {
      if (error instanceof AgentHttpError)
        return readFileFailure(error.status === 404 ? 'NOT_FOUND' : 'READ_FAILED');
      throw error;
    }
  }

  readFileBounded(path: string, options: BoundedReadOptions): Promise<ReadFileResult> {
    return readBoundedFile(path, options, (command, limits) => this.exec(command, limits));
  }

  async writeFiles(files: readonly SandboxFileWrite[]): Promise<void> {
    const prepared = files.map((file) => ({ path: file.path, bytes: Buffer.from(file.content) }));
    for (const file of prepared) {
      if (file.bytes.length > FILE_LIMIT)
        throw new Error('File exceeds the sandbox agent size limit');
    }
    let batch: { path: string; contentBase64: string }[] = [];
    let bytes = 0;
    for (const file of prepared) {
      if (batch.length && bytes + file.bytes.length > BATCH_LIMIT) {
        await this.agent('/files/write', 'POST', { files: batch });
        batch = [];
        bytes = 0;
      }
      batch.push({ path: file.path, contentBase64: file.bytes.toString('base64') });
      bytes += file.bytes.length;
    }
    if (batch.length) await this.agent('/files/write', 'POST', { files: batch });
  }

  async listFiles(path: string, options?: ListFilesOptions): Promise<ListFilesResult> {
    const output = await this.exec(buildFindFilesCommand(path, options));
    if (!output.success) {
      return listFilesFailure(
        output.error.code === 'BACKEND_ERROR' ? 'BACKEND_ERROR' : classifyListFilesFailure(output),
      );
    }
    return { success: true, files: parseFindFilesOutput(output.stdout, path, options) };
  }

  async gitCheckout(repo: string, options?: GitCheckoutOptions): Promise<void> {
    const branch = options?.branch === undefined ? '' : `--branch ${shellQuote(options.branch)} `;
    const result = await this.exec(
      `git clone ${branch}-- ${shellQuote(repo)} ${shellQuote(options?.targetDir ?? '.')}`,
    );
    if (!result.success) throw new Error('Sandbox git checkout failed');
  }

  async setEnvVars(vars: Record<string, string>, options?: SetEnvVarsOptions): Promise<void> {
    await this.agent('/env', 'POST', options?.onlyIfUnset ? { defaults: vars } : { forced: vars });
  }

  async mountBucket(): Promise<void> {
    throw new Error('Nomad compute uses workspace file transfers');
  }

  async unmountBucket(): Promise<void> {}

  async startProcess(command: string, options: StartProcessOptions = {}): Promise<SandboxProcess> {
    const { id } = await this.agent<{ id: string }>('/processes', 'POST', {
      command,
      processId: options.processId,
      cwd: options.cwd,
      env: removeUndefined(options.env ?? {}),
      timeoutMs: options.timeout === Infinity ? 0 : options.timeout,
    });
    const path = `/processes/${encodeURIComponent(id)}`;
    return {
      id,
      command,
      kill: async (signal = 'TERM') => {
        try {
          await this.agent(
            `${path}?signal=${encodeURIComponent(signal)}`,
            'DELETE',
            undefined,
            10_000,
            4096,
            false,
          );
        } catch (error) {
          if (!(error instanceof AgentHttpError && error.status === 404)) throw error;
        }
      },
      waitForPort: async (port, { mode, path: httpPath, timeout = WAIT_TIMEOUT } = {}) => {
        await this.agent(
          `${path}/wait-port`,
          'POST',
          {
            port,
            mode,
            path: httpPath,
            timeoutMs: timeout === Infinity ? 0 : timeout,
          },
          timeout,
        );
      },
      getLogs: () => this.agent<{ stdout: string; stderr: string }>(`${path}/logs`, 'GET'),
    };
  }

  async exposePort(port: number) {
    if (port !== KERNEL_PORT)
      throw new Error(`Nomad compute exposes only kernel port ${KERNEL_PORT}`);
    await this.ready();
    const endpoint = this.endpoint!;
    const host = endpoint.kernelHost.includes(':')
      ? `[${endpoint.kernelHost}]`
      : endpoint.kernelHost;
    return { url: `http://${host}:${endpoint.kernelPort}` };
  }

  async destroy(): Promise<void> {
    this.destroying = true;
    await this.opening?.catch(() => undefined);
    await this.nomad.destroy(this.id, this.reconnectReference);
  }
}
