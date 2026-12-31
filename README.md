# Nomad compute for marimohub

This Node adapter dispatches a Nomad parameterized batch job for each marimohub
notebook sandbox. It uses the sandbox image’s authenticated agent for
commands, processes, environment variables, and binary files. marimohub’s
built-in proxy forwards kernel HTTP and WebSocket traffic.

## Run locally with Compose

Start the stack from the repository root with a Compose-compatible container
runtime.

```sh
docker compose up --build -d
```

For Podman or Apple Container, use `podman compose up --build -d` or
`container-compose up --build -d` with your runtime.

Open a notebook in [marimohub](http://localhost:3001) and watch its sandbox
launch in the [Nomad UI](http://localhost:14646/ui/).
Set `MARIMOHUB_RAW_EXEC_HUB_PORT` and `MARIMOHUB_RAW_EXEC_NOMAD_PORT` to change
the published ports. Both bind to localhost.

The one-shot `storage-init` service sets ownership of the hub's named volume.
After it succeeds, the main container starts Nomad 2.1.1 as a non-root user.
Once the Nomad client is healthy, the one-shot `nomad-jobs` service registers
the hub and the `small`, `medium`, and `large` notebook parent jobs. Every job
uses the built-in `raw_exec` driver.

Each notebook launch starts with a fresh directory inside its Nomad allocation.
The launcher points `/workspace` at that directory and stops the agent and its
child processes when the allocation ends. The hub restores saved notebook
content from its storage volume. The internal agent and kernel use fixed
ports, so close the active notebook session before opening another.

Use this setup for local development with trusted notebooks. Tasks share the
container's filesystem, network and user account. Profile CPU and memory
settings are scheduling reservations and the driver provides no per-task
resource isolation. See the [Nomad `raw_exec` documentation](https://developer.hashicorp.com/nomad/docs/deploy/task-driver/raw_exec).

Run `docker compose down` or the equivalent for your Compose provider to stop
the stack. The hub storage volume persists, and Nomad starts with fresh state
each time. To restart the stack, bring it down and back up so Compose
registers the jobs again.

### Notebook compute profiles

On the project page, open the three-dot menu beside a notebook and choose
**Change compute…**. **small** is the default and reserves 500 MHz and 1 GiB.
**medium** reserves 1,000 MHz and 2 GiB. **large** reserves 2,000 MHz and 4 GiB.
Selecting a profile changes the parent job used for the next session.

## Build the plugin

Use Node.js 24.11 or newer. Install the pnpm version declared in
`package.json` into your user-local prefix, then build and test the plugin.

```sh
npm install --global pnpm
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

The pinned marimohub source archive in
[package.json](package.json) supplies the real compute interfaces and shared
agent client. TypeScript checks the adapter against that source, and Vite
bundles it into `dist/compute.mjs`. The integration test exercises the bundle
against a mock Nomad API and a local TLS-PSK sandbox endpoint.

## Connect a Node deployment to Nomad

Build the bundle and pack it into an npm-installable tarball.

```sh
pnpm build
pnpm pack
```

GitHub Actions also packs and uploads the tarball after tests pass on a pushed
version tag. Use a tag matching `package.json`, such as `v0.4.0`, then download
the `.tgz` from the workflow run's artifacts.

Install the tarball in the marimohub server's application directory with
`npm install /path/to/marimohub-nomad-0.4.0.tgz`. You can also mount
`dist/compute.mjs` directly into the server container.

| Environment variable | Value |
| --- | --- |
| `MARIMOHUB_COMPUTE_BACKEND` | `library` |
| `MARIMOHUB_COMPUTE_LIBRARY` | `marimohub-nomad` for the installed package, or the absolute path to the mounted `compute.mjs` |
| `MARIMOHUB_NOMAD_ADDR` | Nomad API HTTP(S) URL or Unix socket URL (`unix:/path/to/api.sock` or `unix:///path/to/api.sock`). Defaults to `http://127.0.0.1:4646`. |
| `MARIMOHUB_NOMAD_NAMESPACE` | Nomad namespace. Defaults to `default`. |
| `MARIMOHUB_NOMAD_DEFAULT_JOB` | Parent job used when marimohub supplies no profile. Defaults to `standard`. Compose uses `small`. |
| `MARIMOHUB_NOMAD_PROFILE_JOBS` | Optional semicolon-separated `profile=job` mappings. Missing entries use the profile name directly. |
| `MARIMOHUB_NOMAD_TOKEN` | Nomad API token or workload identity JWT. A non-empty value takes precedence over the file. |
| `MARIMOHUB_NOMAD_TOKEN_FILE` | Path to a token file readable by the hub. The adapter reads it before each Nomad API request when the token environment variable is unset or blank. |
| `MARIMOHUB_NOMAD_OWNER` | Stable, unique deployment identifier for scoping sandbox discovery and cleanup. Use 1–32 ASCII letters, digits, dots, underscores, or hyphens, starting with a letter or digit. |
| `MARIMOHUB_NOMAD_AGENT_SECRET` | Secret of at least 32 bytes. Use the same secret on every hub replica. |
| `MARIMOHUB_NOMAD_READY_TIMEOUT_MS` | Scheduling and agent readiness deadline in milliseconds. Defaults to `120000`. |
| `MARIMOHUB_NOMAD_PURGE` | Set to `true` to purge stopped sandbox jobs immediately. Defaults to `false`, which lets Nomad garbage-collect them. |
| `MARIMOHUB_NOMAD_USER_ID_META` | Set to `true` to include the session owner's marimohub user ID in the dispatch ID prefix and in optional `userId` job metadata. Defaults to `false`. |
| `MARIMOHUB_NOMAD_CLIENT_HOST` | Optional hostname override for all sandbox ports. For multiple clients, omit it so each allocation uses its assigned host IP. |
| `MARIMOHUB_SANDBOX_EXPOSURE` | `proxy` |
| `MARIMOHUB_SANDBOX_PROXY_ACK_UNTRUSTED` | `true` to acknowledge marimohub’s same-origin proxy behavior |
| `MARIMOHUB_AUTH_SESSION_SECRET` | marimohub session and kernel proxy signing secret |

### Workload identity ACL policy

On an ACL-enabled Nomad cluster, add the `identity` block to the marimohub task
and merge the token file path into its existing `env` block. Leave
`MARIMOHUB_NOMAD_TOKEN` unset so the adapter reads the current token from disk
before each request. [Nomad workload identity documentation](https://developer.hashicorp.com/nomad/docs/concepts/workload-identity)

```hcl
identity {
  file = true
}

env {
  MARIMOHUB_NOMAD_TOKEN_FILE = "${NOMAD_SECRETS_DIR}/nomad_token"
}
```

When the Hub itself runs as a Nomad task, you can use its local
[Task API](https://developer.hashicorp.com/nomad/api-docs/task-api) Unix socket
instead of reaching the agent over TCP. Add this to the Hub's environment:

```hcl
env {
  MARIMOHUB_NOMAD_ADDR = "${NOMAD_UNIX_ADDR}"
}
```

On Nomad versions that do not set `NOMAD_UNIX_ADDR`, use
`unix:${NOMAD_SECRETS_DIR}/api.sock` instead. Keep the workload identity and token
file configuration above: the Task API requires authentication even when
cluster ACLs are disabled. Socket access only replaces the Nomad API transport;
the Hub still needs network access to each sandbox's agent and kernel.

Save this policy as `marimohub-compute.hcl`. The namespace in the policy must
match `MARIMOHUB_NOMAD_NAMESPACE`, which defaults to `default`. These
capabilities let the adapter find jobs and allocations, dispatch notebook
jobs, and stop them when sessions end. The `purge-job` capability also permits
immediate purging when enabled. These capabilities apply across the named
namespace. [Nomad ACL policy capabilities](https://developer.hashicorp.com/nomad/docs/secure/acl/policies)

```hcl
namespace "default" {
  capabilities = ["list-jobs", "read-job", "dispatch-job", "purge-job"]
}
```

With a management ACL token, attach the policy to the hub task's workload
identity. The example uses the job ID, group, and task names from the
[hub jobspec](docker/raw-exec/hub.nomad.hcl). Set `-namespace` to the namespace
where the **hub** runs, which can differ from the notebook namespace in the
policy. [Nomad ACL policy apply reference](https://developer.hashicorp.com/nomad/commands/acl/policy/apply)

```sh
nomad acl policy apply \
  -namespace default -job marimohub -group hub -task hub \
  marimohub-compute marimohub-compute.hcl
```

### Sandbox jobs

Register each parent as a parameterized `batch` job with a single sandbox
allocation. The template defines placement, the task driver, and the resource
requirements. Set `MARIMOHUB_COMPUTE_PROFILES` on the hub to a comma-separated
list of profile names. By default each name identifies a parent job directly.
For a different parent ID, set
`MARIMOHUB_NOMAD_PROFILE_JOBS='io-heavy=notebook-storage;isolated=notebook-isolated'`.
Use `MARIMOHUB_COMPUTE_APP_PROFILES` to specify profiles for published apps.

Follow the [sandbox jobspec](docker/raw-exec/sandbox.nomad.hcl) for the dispatch
contract. The parent accepts metadata keys `owner`, `sandbox`, `generation`,
and `createdAt`, plus a required payload containing the agent credential. The
launch command reads and removes the payload file before starting the agent.
Limit access to dispatched job payloads to trusted operators.
The adapter sends `mh-<owner>-<sandbox-id>` as the dispatch ID prefix.

To enable `userId` metadata, add `userId` to `meta_optional` in each parent
job's `parameterized` block and register the updated parents before setting
`MARIMOHUB_NOMAD_USER_ID_META=true` on the hub. For OIDC users, the marimohub
user ID is the `sub` claim. Dispatches without a user ID omit the metadata key.
With a user ID, the prefix becomes `mh-<owner>-<user-id>-<sandbox-id>`.
User IDs that start with an ASCII letter or digit and contain only ASCII
letters, digits, dots, underscores, or hyphens appear directly in the prefix.
Other user IDs appear as base64url with a leading underscore. The `userId`
metadata always contains the original value when present.

The hub reaches the agent through a Nomad service named `marimohub-agent`, or
through Nomad host ports labeled `agent` and `kernel`. With service discovery,
the hub uses port 2718 on the same sandbox address for the kernel. Stopping a
session stops its dispatched child and leaves the parent registered.
