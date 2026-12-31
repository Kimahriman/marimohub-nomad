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

async function listenNomad(t, server, socketScheme) {
  if (!socketScheme) return `http://127.0.0.1:${await listen(t, server)}`;
  const dir = await mkdtemp(join(tmpdir(), 'mh-nomad-'));
  const socket = join(dir, 'api socket.sock');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, 'listening');
  return socketScheme + socket.replace(' ', '%20');
}

async function exerciseLifecycle(
  t,
  {
    profile,
    parent,
    profileJobs,
    privateNetwork,
    lostResponse,
    purge,
    userIdMeta,
    socketScheme,
    userId = 'oidc-subject',
    userIdInPrefix = userId,
  },
) {
  let job;
  const stoppedJobs = [];
  const dispatchTokens = new Set();
  let allocationId = 'allocation-1';
  let dispatches = 0;
  let deletions = 0;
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
  const nomadAddress = await listenNomad(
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
        const includeUserId = userIdMeta === 'true' && dispatches === 0;
        assert.equal(
          dispatch.IdPrefixTemplate,
          includeUserId ? `mh-test-${userIdInPrefix}-sandbox-1` : 'mh-test-sandbox-1',
        );
        const dispatchToken = dispatch.IdempotencyToken;
        if (!stoppedJobs.length) assert.equal(dispatchToken, 'mh-test-sandbox-1');
        assert.ok(dispatchToken);
        assert.ok(!dispatchTokens.has(dispatchToken));
        dispatchTokens.add(dispatchToken);
        assert.deepEqual(Object.keys(dispatch).sort(), [
          'IdPrefixTemplate',
          'IdempotencyToken',
          'Meta',
          'Payload',
        ]);
        assert.equal(dispatch.Meta.sandbox, 'sandbox-1');
        if (includeUserId) assert.equal(dispatch.Meta.userId, userId);
        else assert.ok(!Object.hasOwn(dispatch.Meta, 'userId'));
        expectedToken = Buffer.from(dispatch.Payload, 'base64').toString();
        assert.match(expectedToken, /^[0-9a-f]{64}$/);
        job = {
          ID: `${parent}/dispatch-${dispatch.IdPrefixTemplate}-1234-${dispatches}`,
          ParentID: parent,
          CreateIndex: dispatches + 1,
          Meta: dispatch.Meta,
        };
        dispatches++;
        if (lostResponse) response.destroy();
        else send({ DispatchedJobID: job.ID });
      } else if (path === '/v1/jobs') {
        assert.equal(url.searchParams.get('meta'), 'true');
        send(job ? [...stoppedJobs, job, { ...job, ID: 'unrelated-job' }] : stoppedJobs);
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
        assert.equal(url.searchParams.get('purge'), purge ?? 'false');
        deletions++;
        if (purge !== 'true') stoppedJobs.push({ ...job, Stop: true, Status: 'dead' });
        job = undefined;
        send({});
      } else if (path === `/v1/job/${job.ID}`) {
        send(job);
      } else {
        response.writeHead(404).end();
      }
    }),
    socketScheme,
  );

  const context = {
    env: {
      MARIMOHUB_SANDBOX_EXPOSURE: 'proxy',
      MARIMOHUB_NOMAD_ADDR: nomadAddress,
      MARIMOHUB_NOMAD_NAMESPACE: 'notebooks',
      MARIMOHUB_NOMAD_OWNER: 'test',
      MARIMOHUB_NOMAD_DEFAULT_JOB: 'site-default',
      MARIMOHUB_NOMAD_PROFILE_JOBS: profileJobs,
      MARIMOHUB_NOMAD_PURGE: purge,
      MARIMOHUB_NOMAD_USER_ID_META: userIdMeta,
      MARIMOHUB_NOMAD_TOKEN: 'nomad-api-token',
      MARIMOHUB_NOMAD_AGENT_SECRET: 'a-long-test-secret-for-the-sandbox-agent',
    },
    errors: { notFound: (message) => Object.assign(new Error(message), { code: 'NOT_FOUND' }) },
  };
  const provider = plugin.create(context);
  t.after(() => provider[Symbol.asyncDispose]());
  const sandbox = provider.create('sandbox-1', {
    reuse: false,
    computeProfile: profile,
    owner: { projectId: 'test-project', userId },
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
  t.after(() => anotherProvider[Symbol.asyncDispose]());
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
  assert.equal(deletions, 1);
  assert.deepEqual(await anotherProvider.listActive(), []);
  await assert.rejects(attached.exec('echo after teardown'), { code: 'NOT_FOUND' });
  if (purge !== 'true') {
    assert.equal(stoppedJobs.length, 1);
    allocationId = 'allocation-3';
    const replacement = anotherProvider.create('sandbox-1', {
      reuse: false,
      computeProfile: profile,
    });
    await replacement.ready();
    assert.equal(dispatches, 2);
    assert.equal(replacement.reconnectReference, 'allocation-3');
    await replacement.destroy();
    assert.equal(stoppedJobs.length, 2);
  }
}

test('dispatches the named profile and uses its registered private endpoint', (t) =>
  exerciseLifecycle(t, { profile: 'large', parent: 'large', privateNetwork: true }));

test('dispatches a mapped parent and uses the template’s allocated host ports', (t) =>
  exerciseLifecycle(t, {
    profile: 'large',
    parent: 'team-analytics',
    profileJobs: 'small=site-default; large = team-analytics',
    purge: 'true',
    userIdMeta: 'true',
  }));

test('recovers a committed dispatch after a lost response and uses the fallback parent', (t) =>
  exerciseLifecycle(t, {
    parent: 'site-default',
    lostResponse: true,
    purge: 'false',
    userIdMeta: 'true',
    userId: 'tenant/user',
    userIdInPrefix: '_dGVuYW50L3VzZXI',
  }));

test(
  'dispatches, connects, lists and stops jobs via the Task API Unix socket',
  { skip: process.platform === 'win32' },
  (t) => exerciseLifecycle(t, {
    profile: 'large',
    parent: 'large',
    socketScheme: 'unix://',
  }),
);

async function tokenFixture(t, socketScheme) {
  const dir = await mkdtemp(join(tmpdir(), 'marimohub-nomad-token-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'nomad_token');
  const tokens = [];
  const address = await listenNomad(
    t,
    createServer((request, response) => {
      assert.equal(request.url, '/v1/jobs?namespace=default&meta=true');
      tokens.push(request.headers['x-nomad-token']);
      response.end('[]');
    }),
    socketScheme,
  );
  const provider = (env) => {
    const adapter = plugin.create({
      env: {
        MARIMOHUB_SANDBOX_EXPOSURE: 'proxy',
        MARIMOHUB_NOMAD_ADDR: address,
        MARIMOHUB_NOMAD_OWNER: 'test',
        MARIMOHUB_NOMAD_AGENT_SECRET: 'a-long-test-secret-for-the-sandbox-agent',
        ...env,
      },
    });
    t.after(() => adapter[Symbol.asyncDispose]());
    return adapter;
  };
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

test(
  'reads rotated tokens via the Unix socket and closes its dispatcher',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { tokenFile, tokens, provider } = await tokenFixture(t, 'unix:');
    const adapter = provider({ MARIMOHUB_NOMAD_TOKEN_FILE: tokenFile });
    await writeFile(tokenFile, 'first.identity.token\n');
    await adapter.listActive();
    await writeFile(tokenFile + '.new', 'rotated.identity.token\n');
    await rename(tokenFile + '.new', tokenFile);
    await adapter.listActive();
    await adapter[Symbol.asyncDispose]();
    await assert.rejects(adapter.listActive());
    assert.deepEqual(tokens, ['first.identity.token', 'rotated.identity.token']);
  },
);

test('rejects unsupported or malformed Nomad addresses', () => {
  for (const address of [
    'ftp://localhost',
    'http://user:pass@localhost',
    'http://localhost?foo=bar',
    'https://localhost#fragment',
    'unix:relative.sock',
    'unix://localhost/api.sock',
    'unix:///',
    'unix:/tmp/api.sock?foo=bar',
    'unix:/tmp/api.sock#fragment',
    'unix:/tmp/api%00.sock',
    'unix:/tmp/api%not-encoded.sock',
  ]) {
    assert.throws(
      () => plugin.create({
        env: {
          MARIMOHUB_SANDBOX_EXPOSURE: 'proxy',
          MARIMOHUB_NOMAD_ADDR: address,
          MARIMOHUB_NOMAD_OWNER: 'test',
          MARIMOHUB_NOMAD_AGENT_SECRET: 'a-long-test-secret-for-the-sandbox-agent',
        },
      }),
      /MARIMOHUB_NOMAD_ADDR/,
    );
  }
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

test('validates the deployment owner used in dispatch IDs', () => {
  const provider = (owner) =>
    plugin.create({
      env: {
        MARIMOHUB_SANDBOX_EXPOSURE: 'proxy',
        MARIMOHUB_NOMAD_OWNER: owner,
        MARIMOHUB_NOMAD_AGENT_SECRET: 'a-long-test-secret-for-the-sandbox-agent',
      },
    });
  assert.doesNotThrow(() => provider('a'.repeat(32)));
  for (const owner of ['', 'a'.repeat(33), 'team/name', 'team name', '-team']) {
    assert.throws(() => provider(owner), /MARIMOHUB_NOMAD_OWNER/);
  }
});
