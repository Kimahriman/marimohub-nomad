import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent } from 'undici';
import type { AdapterFactoryContext } from '@marimo-hub/core/ports/externalAdapter';
import type { CreateSandboxOptions } from '@marimo-hub/core/ports/sandbox';
import { AGENT_PROTOCOL_VERSION } from '@marimo-hub/compute-commons';
import { requestSandboxAgent } from '@marimo-hub/compute-commons/agentTransport';
import { deriveAgentToken, validateAgentSecret } from '@marimo-hub/compute-commons/node';

export const KERNEL_PORT = 2718;
const AGENT_SERVICE = 'marimohub-agent';
const PARENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const OWNER_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/;

interface Job {
  ID: string;
  ParentID?: string;
  CreateIndex: number;
  Meta?: Record<string, string>;
  Stop?: boolean;
  Status?: string;
}

interface Port {
  Label: string;
  HostIP: string;
  Value: number;
}

interface Allocation {
  ID: string;
  JobID: string;
  DesiredStatus: string;
  ClientStatus: string;
  AllocatedResources?: { Shared?: { Ports?: Port[] } };
}

interface ServiceRegistration {
  AllocID: string;
  ServiceName: string;
  Address: string;
  Port: number;
}

export interface SandboxEndpoint {
  allocation: string;
  jobId: string;
  agentHost: string;
  agentPort: number;
  kernelHost: string;
  kernelPort: number;
  token: string;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function parseProfileJobs(raw: string | undefined): ReadonlyMap<string, string> {
  const entries = new Map<string, string>();
  if (!raw?.trim()) return entries;

  for (const mapping of raw.split(';')) {
    const [profile, job, extra] = mapping.split('=').map((field) => field.trim());
    if (
      !profile ||
      !/^[a-z0-9-]{1,32}$/.test(profile) ||
      !job ||
      !PARENT_ID.test(job) ||
      extra !== undefined
    ) {
      throw new Error('MARIMOHUB_NOMAD_PROFILE_JOBS must use profile=job;profile=job syntax');
    }
    if (entries.has(profile)) {
      throw new Error(`MARIMOHUB_NOMAD_PROFILE_JOBS has a duplicate mapping for "${profile}"`);
    }
    entries.set(profile, job);
  }
  return entries;
}

class NomadError extends Error {
  constructor(
    readonly status: number,
    method: string,
  ) {
    super(`Nomad ${method} failed (HTTP ${status})`);
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof NomadError && error.status === 404;
}

function running(allocation: Allocation): boolean {
  return allocation.DesiredStatus === 'run' && allocation.ClientStatus === 'running';
}

export class Nomad {
  private readonly address: URL;
  private readonly dispatcher?: Agent;
  private closing?: Promise<void>;
  private readonly namespace: string;
  private readonly profileJobs: ReadonlyMap<string, string>;
  private readonly defaultJob: string;
  private readonly owner: string;
  private readonly secret: string;
  private readonly readyTimeout: number;
  private readonly purge: boolean;
  private readonly userIdMeta: boolean;
  private readonly apiToken?: string;
  private readonly apiTokenFile?: string;
  private readonly clientHost?: string;

  constructor(private readonly context: AdapterFactoryContext) {
    const { env } = context;
    if (env.MARIMOHUB_SANDBOX_EXPOSURE?.trim().toLowerCase() !== 'proxy') {
      throw new Error('Nomad compute requires MARIMOHUB_SANDBOX_EXPOSURE=proxy');
    }
    const address = new URL(env.MARIMOHUB_NOMAD_ADDR ?? 'http://127.0.0.1:4646');
    if (address.username || address.password || address.search || address.hash) {
      throw new Error('MARIMOHUB_NOMAD_ADDR must not contain credentials, a query, or a fragment');
    }
    if (address.protocol === 'unix:') {
      let socketPath: string;
      try {
        socketPath = decodeURIComponent(address.pathname);
      } catch (error) {
        throw new Error('MARIMOHUB_NOMAD_ADDR contains an invalid Unix socket path', { cause: error });
      }
      if (
        address.host ||
        !socketPath.startsWith('/') ||
        socketPath === '/' ||
        socketPath.includes('\0')
      ) {
        throw new Error('MARIMOHUB_NOMAD_ADDR must specify an absolute Unix socket path');
      }
      // Keep the request URL HTTP; the dispatcher connects to the Unix socket instead of TCP.
      this.address = new URL('http://localhost');
      this.dispatcher = new Agent({ connect: { socketPath } });
    } else if (address.protocol === 'http:' || address.protocol === 'https:') {
      this.address = address;
    } else {
      throw new Error('MARIMOHUB_NOMAD_ADDR must be an HTTP(S) or Unix socket URL');
    }
    this.namespace = env.MARIMOHUB_NOMAD_NAMESPACE?.trim() || 'default';
    if (this.namespace === '*') throw new Error('Nomad compute requires a single namespace');
    this.defaultJob = env.MARIMOHUB_NOMAD_DEFAULT_JOB?.trim() || 'standard';
    if (!PARENT_ID.test(this.defaultJob)) throw new Error('Invalid MARIMOHUB_NOMAD_DEFAULT_JOB');
    this.profileJobs = parseProfileJobs(env.MARIMOHUB_NOMAD_PROFILE_JOBS);
    this.owner = env.MARIMOHUB_NOMAD_OWNER?.trim() ?? '';
    if (!OWNER_ID.test(this.owner)) {
      throw new Error(
        'MARIMOHUB_NOMAD_OWNER must be 1–32 characters, start with an ASCII letter or digit, and contain only ASCII letters, digits, dots, underscores, or hyphens',
      );
    }
    this.secret = env.MARIMOHUB_NOMAD_AGENT_SECRET ?? '';
    validateAgentSecret(this.secret, 'MARIMOHUB_NOMAD_AGENT_SECRET');
    this.readyTimeout = Number(env.MARIMOHUB_NOMAD_READY_TIMEOUT_MS ?? 120_000);
    if (
      !Number.isSafeInteger(this.readyTimeout) ||
      this.readyTimeout < 1 ||
      this.readyTimeout > 2_147_483_647
    ) {
      throw new Error(
        'MARIMOHUB_NOMAD_READY_TIMEOUT_MS must be a positive integer no greater than 2147483647',
      );
    }
    this.purge = env.MARIMOHUB_NOMAD_PURGE?.trim().toLowerCase() === 'true';
    this.userIdMeta = env.MARIMOHUB_NOMAD_USER_ID_META?.trim().toLowerCase() === 'true';
    this.apiToken = env.MARIMOHUB_NOMAD_TOKEN?.trim() || undefined;
    this.apiTokenFile = env.MARIMOHUB_NOMAD_TOKEN_FILE?.trim() || undefined;
    this.clientHost = env.MARIMOHUB_NOMAD_CLIENT_HOST?.trim() || undefined;
    if (this.clientHost && !/^[\w.-]+$/.test(this.clientHost)) {
      throw new Error('MARIMOHUB_NOMAD_CLIENT_HOST must be a hostname or IPv4 address');
    }
  }

  async close(): Promise<void> {
    if (this.dispatcher) await (this.closing ??= this.dispatcher.close());
  }

  private id(sandbox: string, userId?: string) {
    if (!userId) return `mh-${this.owner}-${sandbox}`;
    // Reserve the leading underscore for encoded IDs so they cannot match literal IDs.
    const user = PARENT_ID.test(userId) ? userId : `_${Buffer.from(userId).toString('base64url')}`;
    return `mh-${this.owner}-${user}-${sandbox}`;
  }

  private jobPath(id: string) {
    return `/job/${encodeURIComponent(id)}`;
  }

  private async readApiToken(signal: AbortSignal): Promise<string | undefined> {
    if (this.apiToken || !this.apiTokenFile) return this.apiToken;

    let token: string;
    try {
      token = (await readFile(this.apiTokenFile, { encoding: 'utf8', signal })).trim();
    } catch (error) {
      signal.throwIfAborted();
      throw new Error('Could not read MARIMOHUB_NOMAD_TOKEN_FILE', { cause: error });
    }
    if (!token) throw new Error('MARIMOHUB_NOMAD_TOKEN_FILE is empty');
    return token;
  }

  private async request<T>(
    path: string,
    options: {
      method?: 'POST' | 'DELETE';
      query?: Record<string, string>;
      body?: unknown;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    const url = new URL(this.address);
    url.pathname = url.pathname.replace(/\/$/, '') + '/v1' + path;
    url.search = new URLSearchParams({ namespace: this.namespace, ...options.query }).toString();
    const timeout = AbortSignal.timeout(10_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const token = await this.readApiToken(signal);
    const headers = new Headers();
    if (token) {
      if (!/^[!-~]+$/.test(token)) throw new Error('Invalid Nomad API token');
      headers.set('X-Nomad-Token', token);
    }
    if (options.body !== undefined) headers.set('content-type', 'application/json');
    const method = options.method ?? 'GET';
    const init: RequestInit & { dispatcher?: Agent } = {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: 'error',
      signal,
      ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
    };
    const response = await fetch(url, init);
    if (!response.ok) {
      await response.body?.cancel();
      throw new NomadError(response.status, method);
    }
    return response.json() as Promise<T>;
  }

  private owns(job: Job, sandbox: string): boolean {
    if (job.Meta?.owner !== this.owner || job.Meta.sandbox !== sandbox) return false;
    const id = this.id(sandbox);
    if (job.ID === id) return true;
    if (!job.ParentID) return false;
    const dispatch = `${job.ParentID}/dispatch-`;
    return (
      job.ID.startsWith(`${dispatch}${id}-`) ||
      job.ID.startsWith(`${dispatch}${this.id(sandbox, job.Meta.userId)}-`)
    );
  }

  private jobs(signal?: AbortSignal): Promise<Job[]> {
    return this.request<Job[]>('/jobs', { query: { meta: 'true' }, signal });
  }

  private async findJob(sandbox: string, reference?: string, signal?: AbortSignal) {
    const allocation = reference ? await this.getAllocation(reference, signal) : undefined;
    if (reference && !allocation) return;
    const matches = (await this.jobs(signal)).filter((job) => this.owns(job, sandbox));
    if (allocation) return matches.find((job) => job.ID === allocation.JobID);
    return (
      matches.find((job) => !job.Stop && job.Status !== 'dead') ??
      matches.sort((a, b) => b.CreateIndex - a.CreateIndex)[0]
    );
  }

  private async getAllocation(id: string, signal?: AbortSignal): Promise<Allocation | undefined> {
    try {
      return await this.request<Allocation>(`/allocation/${encodeURIComponent(id)}`, { signal });
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  private token(sandbox: string, generation: string) {
    return deriveAgentToken(
      this.secret,
      JSON.stringify([this.namespace, this.owner, sandbox, generation]),
    );
  }

  private async dispatch(
    sandbox: string,
    generation: string,
    options: CreateSandboxOptions,
    signal: AbortSignal,
    previousJob?: Job,
  ): Promise<Job> {
    const profile = options.computeProfile;
    const parent = profile ? (this.profileJobs.get(profile) ?? profile) : this.defaultJob;
    if (!PARENT_ID.test(parent)) throw new Error('Invalid Nomad parent job name');
    const id = this.id(sandbox);
    const userId = this.userIdMeta ? options.owner?.userId : undefined;
    // Nomad retains the previous dispatch token until the stopped job is collected.
    const idempotencyToken = previousJob ? `${id}-${hash(previousJob.ID)}` : id;
    const { DispatchedJobID } = await this.request<{ DispatchedJobID: string }>(
      `${this.jobPath(parent)}/dispatch`,
      {
        method: 'POST',
        signal,
        body: {
          IdPrefixTemplate: this.id(sandbox, userId),
          IdempotencyToken: idempotencyToken,
          Meta: {
            owner: this.owner,
            sandbox,
            generation,
            createdAt: new Date().toISOString(),
            ...(userId ? { userId } : {}),
          },
          Payload: Buffer.from(this.token(sandbox, generation)).toString('base64'),
        },
      },
    );
    const job = await this.request<Job>(this.jobPath(DispatchedJobID), { signal });
    if (!this.owns(job, sandbox) || job.ParentID !== parent) {
      throw new Error('Nomad dispatch returned a job outside this sandbox');
    }
    return job;
  }

  private async endpoint(
    allocation: Allocation,
    token: string,
    signal: AbortSignal,
  ): Promise<SandboxEndpoint | undefined> {
    const ports = allocation.AllocatedResources?.Shared?.Ports;
    const agentPort = ports?.find((port) => port.Label === 'agent');
    const kernelPort = ports?.find((port) => port.Label === 'kernel');
    if (!agentPort?.Value || !kernelPort?.Value) {
      const services = await this.request<ServiceRegistration[] | null>(
        `${this.jobPath(allocation.JobID)}/services`,
        { signal },
      );
      const agent = services?.find(
        (service) =>
          service.AllocID === allocation.ID &&
          (service.ServiceName === AGENT_SERVICE || service.ServiceName === allocation.JobID) &&
          Number.isInteger(service.Port) &&
          service.Port > 0 &&
          service.Port <= 65535 &&
          service.Address,
      );
      if (!agent) return;
      return {
        allocation: allocation.ID,
        jobId: allocation.JobID,
        agentHost: agent.Address,
        agentPort: agent.Port,
        kernelHost: agent.Address,
        kernelPort: KERNEL_PORT,
        token,
      };
    }
    const agentHost = this.clientHost ?? agentPort.HostIP;
    const kernelHost = this.clientHost ?? kernelPort.HostIP;
    if (!agentHost || !kernelHost) return;
    return {
      allocation: allocation.ID,
      jobId: allocation.JobID,
      agentHost,
      agentPort: agentPort.Value,
      kernelHost,
      kernelPort: kernelPort.Value,
      token,
    };
  }

  missing(sandbox: string) {
    return this.context.errors.notFound(`Nomad sandbox ${sandbox} is gone`);
  }

  async allocationRunning(id: string, jobId: string): Promise<boolean> {
    const allocation = await this.getAllocation(id);
    return allocation?.JobID === jobId && running(allocation);
  }

  async open(sandbox: string, create: boolean, options: CreateSandboxOptions, reference?: string) {
    const signal = AbortSignal.timeout(this.readyTimeout);
    let job = await this.findJob(sandbox, reference, signal);
    let generation: string | undefined;
    try {
      if ((!job || job.Stop) && create && !reference) {
        const previousJob = job;
        options.onProgress?.({
          phase: 'allocating',
          detail: 'Waiting for Nomad to schedule the sandbox',
        });
        generation = randomUUID();
        try {
          job = await this.dispatch(sandbox, generation, options, signal, previousJob);
        } catch (error) {
          // A dispatch may commit even when its HTTP response is lost.
          job = await this.findJob(sandbox, undefined, signal);
          if (!job || job.ID === previousJob?.ID) throw error;
        }
        if (options.reuse === false && job.Meta?.generation !== generation) {
          throw new Error('A Nomad job already exists for this sandbox');
        }
      } else if (job && create && options.reuse === false) {
        throw new Error('A Nomad job already exists for this sandbox');
      }
      if (!job || job.Stop || job.Status === 'dead' || !job.Meta?.generation) {
        throw this.missing(sandbox);
      }
      const jobId = job.ID;
      const token = this.token(sandbox, job.Meta.generation);
      while (!signal.aborted) {
        const allocations = await this.request<Allocation[]>(`${this.jobPath(jobId)}/allocations`, {
          signal,
        });
        const active = allocations.filter(
          (alloc) =>
            alloc.JobID === jobId &&
            alloc.DesiredStatus === 'run' &&
            (!reference || alloc.ID === reference),
        );
        const allocation = active.find(running);
        if (allocation) {
          const detail = await this.getAllocation(allocation.ID, signal);
          const endpoint =
            detail?.JobID === jobId && running(detail)
              ? await this.endpoint(detail, token, signal)
              : undefined;
          if (endpoint) {
            try {
              const health = (await requestSandboxAgent({
                ip: endpoint.agentHost,
                port: endpoint.agentPort,
                token,
                transport: 'pod-tls',
                path: '/health',
                init: { signal },
                timeoutMs: 2_000,
                maxResponseBytes: 4096,
              })) as { ok: boolean; protocolVersion: number };
              if (health.ok && health.protocolVersion === AGENT_PROTOCOL_VERSION) return endpoint;
            } catch {
              // Nomad can report a running task before the agent starts listening.
            }
          }
        }
        if (!create && !active.some(running)) throw this.missing(sandbox);
        if (
          allocations.length &&
          !active.some((alloc) => ['pending', 'running'].includes(alloc.ClientStatus))
        ) {
          throw new Error('Nomad sandbox allocation stopped before it became ready');
        }
        await delay(400, undefined, { signal });
      }
      throw signal.reason;
    } catch (error) {
      if (generation) {
        try {
          // Only reclaim the generation registered by this attempt.
          await this.destroy(sandbox, undefined, generation);
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            'Nomad sandbox startup and cleanup failed',
          );
        }
      }
      if (signal.aborted)
        throw new Error('Timed out waiting for the Nomad sandbox agent', { cause: error });
      throw error;
    }
  }

  async destroy(sandbox: string, reference?: string, generation?: string): Promise<void> {
    const job = await this.findJob(sandbox, reference);
    if (!job || (job.Stop && !this.purge) || (generation && job.Meta?.generation !== generation)) {
      return;
    }
    if (reference) {
      const allocations = await this.request<Allocation[]>(
        `${this.jobPath(job.ID)}/allocations`,
      ).catch((error) => {
        if (isMissing(error)) return [];
        throw error;
      });
      if (
        !allocations.some((allocation) => allocation.ID === reference) ||
        allocations.some(
          (allocation) =>
            allocation.ID !== reference &&
            allocation.DesiredStatus === 'run' &&
            ['pending', 'running'].includes(allocation.ClientStatus),
        )
      )
        return;
    }
    try {
      await this.request(this.jobPath(job.ID), {
        method: 'DELETE',
        query: { purge: String(this.purge) },
      });
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }

  async list() {
    const found = new Map<string, { sandbox: string; createdAt?: string }>();
    for (const job of await this.jobs()) {
      const sandbox = job.Meta?.sandbox;
      if (!sandbox || !this.owns(job, sandbox) || job.Stop || job.Status === 'dead') continue;
      found.set(sandbox, { sandbox, createdAt: job.Meta?.createdAt });
    }
    return [...found.values()];
  }
}
