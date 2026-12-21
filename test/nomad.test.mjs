import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import plugin from '../dist/compute.mjs';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

async function exerciseLifecycle(
  t,
  { profile, parent, profileJobs, privateNetwork, lostResponse },
) {
  let job;
  let allocationId = 'allocation-1';
  let dispatches = 0;
  let expectedToken;
  const agentPort = await listen(
    t,
    createSecureServer(
      {
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
        ciphers: 'ECDHE-PSK-CHACHA20-POLY1305',
        pskCallback: (_socket, identity) =>
          identity === 'marimohub' && expectedToken ? Buffer.from(expectedToken, 'hex') : null,
      },
      async (request, response) => {
        assert.equal(request.headers.authorization, `Bearer ${expectedToken}`);
        if (request.url === '/health') {
          response.end(JSON.stringify({ ok: true, protocolVersion: 2 }));
        } else if (request.url === '/exec') {
          let body = '';
          for await (const chunk of request) body += chunk;
          response.end(
            JSON.stringify({ success: true, stdout: JSON.parse(body).command, stderr: '' }),
          );
        } else {
          response.writeHead(404).end();
        }
      },
    ),
  );

  const allocation = () => ({
    ID: allocationId,
    JobID: job.ID,
    ClientStatus: 'running',
    DesiredStatus: 'run',
  });
  const nomadPort = await listen(
    t,
    createServer(async (request, response) => {
      const url = new URL(request.url, 'http://nomad');
      const path = decodeURIComponent(url.pathname);
      assert.equal(url.searchParams.get('namespace'), 'notebooks');
      assert.equal(request.headers['x-nomad-token'], 'nomad-api-token');
      function send(data) {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(data));
      }
      if (request.method === 'POST') {
        let body = '';
        for await (const chunk of request) body += chunk;
        const dispatch = JSON.parse(body);
        assert.equal(path, `/v1/job/${parent}/dispatch`);
        assert.equal(url.searchParams.get('idempotency_token'), dispatch.IdPrefixTemplate);
        assert.deepEqual(Object.keys(dispatch).sort(), ['IdPrefixTemplate', 'Meta', 'Payload']);
        assert.equal(dispatch.Meta.sandbox, 'sandbox-1');
        expectedToken = Buffer.from(dispatch.Payload, 'base64').toString();
        assert.match(expectedToken, /^[0-9a-f]{64}$/);
        job = {
          ID: `${parent}/dispatch-${dispatch.IdPrefixTemplate}-1234-test`,
          ParentID: parent,
          Meta: dispatch.Meta,
        };
        dispatches++;
        if (lostResponse) response.destroy();
        else send({ DispatchedJobID: job.ID });
      } else if (path === '/v1/jobs') {
        assert.equal(url.searchParams.get('meta'), 'true');
        send(job ? [job, { ...job, ID: 'unrelated-job' }] : []);
      } else if (!job) {
        response.writeHead(404).end();
      } else if (path === `/v1/job/${job.ID}/allocations`) {
        // The list stub omits allocated ports.
        send(
          allocationId === 'allocation-1'
            ? [allocation()]
            : [
                {
                  ...allocation(),
                  ID: 'allocation-1',
                  DesiredStatus: 'stop',
                  ClientStatus: 'complete',
                },
                allocation(),
              ],
        );
      } else if (path === `/v1/job/${job.ID}/services`) {
        send([
          {
            AllocID: 'stale',
            ServiceName: 'marimohub-agent',
            Address: '127.0.0.2',
            Port: agentPort,
          },
          {
            AllocID: allocationId,
            ServiceName: 'marimohub-agent',
            Address: '127.0.0.1',
            Port: agentPort,
          },
        ]);
      } else if (path === `/v1/allocation/${allocationId}`) {
        send({
          ...allocation(),
          AllocatedResources: privateNetwork
            ? undefined
            : {
                Shared: {
                  Ports: [
                    { Label: 'agent', HostIP: '127.0.0.1', Value: agentPort },
                    { Label: 'kernel', HostIP: '127.0.0.1', Value: 26500 },
                  ],
                },
              },
        });
      } else if (path === '/v1/allocation/allocation-1') {
        send({
          ...allocation(),
          ID: 'allocation-1',
          ClientStatus: 'complete',
          DesiredStatus: 'stop',
        });
      } else if (path === `/v1/job/${job.ID}` && request.method === 'DELETE') {
        assert.equal(url.searchParams.get('purge'), 'true');
        job = undefined;
        send({});
      } else if (path === `/v1/job/${job.ID}`) {
        send(job);
      } else {
        response.writeHead(404).end();
      }
    }),
  );

  const context = {
    env: {
      MARIMOHUB_SANDBOX_EXPOSURE: 'proxy',
      MARIMOHUB_NOMAD_ADDR: `http://127.0.0.1:${nomadPort}`,
      MARIMOHUB_NOMAD_NAMESPACE: 'notebooks',
      MARIMOHUB_NOMAD_OWNER: 'test',
      MARIMOHUB_NOMAD_DEFAULT_JOB: 'site-default',
      MARIMOHUB_NOMAD_PROFILE_JOBS: profileJobs,
      MARIMOHUB_NOMAD_TOKEN: 'nomad-api-token',
      MARIMOHUB_NOMAD_AGENT_SECRET: 'a-long-test-secret-for-the-sandbox-agent',
    },
    errors: { notFound: (message) => Object.assign(new Error(message), { code: 'NOT_FOUND' }) },
  };
  const provider = plugin.create(context);
  const sandbox = provider.create('sandbox-1', {
    reuse: false,
    computeProfile: profile,
  });
  assert.equal(dispatches, 0);
  await Promise.all([sandbox.ready(), sandbox.ready()]);
  assert.equal(dispatches, 1);
  assert.deepEqual(await sandbox.exposePort(2718), {
    url: `http://127.0.0.1:${privateNetwork ? 2718 : 26500}`,
  });
  assert.deepEqual(
    (await provider.listActive()).map((item) => item.id),
    ['sandbox-1'],
  );

  const reconnectReference = sandbox.reconnectReference;
  const anotherProvider = plugin.create(context);
  const attached = anotherProvider.connectExisting('sandbox-1', { reconnectReference });
  assert.deepEqual(await attached.exec('echo reconnect'), {
    success: true,
    stdout: 'echo reconnect',
    stderr: '',
  });
  allocationId = 'allocation-2';
  await assert.rejects(
    anotherProvider.connectExisting('sandbox-1', { reconnectReference }).ready(),
    { code: 'NOT_FOUND' },
  );
  await anotherProvider.destroyExisting('sandbox-1', { reconnectReference });
  assert.ok(job);
  await anotherProvider.create('sandbox-1').destroy();
  await anotherProvider.create('sandbox-1').destroy();
  assert.equal(job, undefined);
  assert.equal(dispatches, 1);
  await assert.rejects(attached.exec('echo after teardown'), { code: 'NOT_FOUND' });
}

test('dispatches the named profile and uses its registered private endpoint', (t) =>
  exerciseLifecycle(t, { profile: 'large', parent: 'large', privateNetwork: true }));

test('dispatches a mapped parent and uses the template’s allocated host ports', (t) =>
  exerciseLifecycle(t, {
    profile: 'large',
    parent: 'team-analytics',
    profileJobs: 'small=site-default; large = team-analytics',
  }));

test('recovers a committed dispatch after a lost response and uses the fallback parent', (t) =>
  exerciseLifecycle(t, { parent: 'site-default', lostResponse: true }));

async function tokenFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'marimohub-nomad-token-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'nomad_token');
  const tokens = [];
  const port = await listen(
    t,
    createServer((request, response) => {
      tokens.push(request.headers['x-nomad-token']);
      response.end('[]');
    }),
  );
  const provider = (env) =>
    plugin.create({
      env: {
        MARIMOHUB_SANDBOX_EXPOSURE: 'proxy',
        MARIMOHUB_NOMAD_ADDR: `http://127.0.0.1:${port}`,
        MARIMOHUB_NOMAD_OWNER: 'test',
        MARIMOHUB_NOMAD_AGENT_SECRET: 'a-long-test-secret-for-the-sandbox-agent',
        ...env,
      },
    });
  return { tokenFile, tokens, provider };
}

test('reads the current token after the token file is replaced', async (t) => {
  const { tokenFile, tokens, provider } = await tokenFixture(t);
  const adapter = provider({ MARIMOHUB_NOMAD_TOKEN_FILE: tokenFile });
  await writeFile(tokenFile, 'first.identity.token\n');
  await adapter.listActive();

  await writeFile(tokenFile + '.new', 'rotated.identity.token\n');
  await rename(tokenFile + '.new', tokenFile);
  await adapter.listActive();

  assert.deepEqual(tokens, ['first.identity.token', 'rotated.identity.token']);
});

test('prefers the environment token and allows requests without configured credentials', async (t) => {
  const { tokenFile, tokens, provider } = await tokenFixture(t);
  await provider({
    MARIMOHUB_NOMAD_TOKEN: ' environment-token ',
    MARIMOHUB_NOMAD_TOKEN_FILE: tokenFile,
  }).listActive();
  await provider({}).listActive();
  assert.deepEqual(tokens, ['environment-token', undefined]);
});

test('fails before making a request when the configured token file has no usable token', async (t) => {
  const { tokenFile, tokens, provider } = await tokenFixture(t);
  const adapter = provider({
    MARIMOHUB_NOMAD_TOKEN: ' ',
    MARIMOHUB_NOMAD_TOKEN_FILE: tokenFile,
  });
  await assert.rejects(adapter.listActive(), /Could not read MARIMOHUB_NOMAD_TOKEN_FILE/);
  await writeFile(tokenFile, '\n');
  await assert.rejects(adapter.listActive(), /MARIMOHUB_NOMAD_TOKEN_FILE is empty/);
  await writeFile(tokenFile, 'invalid\nidentity-token');
  await assert.rejects(adapter.listActive(), { message: 'Invalid Nomad API token' });
  await writeFile(tokenFile, 'valid.identity.token\n');
  await adapter.listActive();
  assert.deepEqual(tokens, ['valid.identity.token']);
});

test('rejects malformed and duplicate compute profile mappings', () => {
  for (const profileJobs of ['large', 'large=', 'large=one=two', 'large=one;large=two']) {
    assert.throws(
      () =>
        plugin.create({
          env: {
            MARIMOHUB_SANDBOX_EXPOSURE: 'proxy',
            MARIMOHUB_NOMAD_PROFILE_JOBS: profileJobs,
            MARIMOHUB_NOMAD_OWNER: 'test',
            MARIMOHUB_NOMAD_AGENT_SECRET: 'a-long-test-secret-for-the-sandbox-agent',
          },
        }),
      /MARIMOHUB_NOMAD_PROFILE_JOBS/,
    );
  }
});
