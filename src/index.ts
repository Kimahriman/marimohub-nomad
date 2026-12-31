import {
  ADAPTER_API_VERSION,
  type ComputeAdapterModule,
} from '@marimo-hub/core/ports/externalAdapter';
import type { SandboxId } from '@marimo-hub/core/ids';
import { Nomad } from './nomad';
import { NomadSandbox } from './sandbox';

export default {
  apiVersion: ADAPTER_API_VERSION,
  kind: 'compute',
  create(context) {
    const nomad = new Nomad(context);
    return {
      capabilities: { multiPort: false, computeProfiles: true },
      create: (id, options = {}) => new NomadSandbox(nomad, id, options, true),
      connectExisting: (id, options = {}) => new NomadSandbox(nomad, id, options, false),
      destroyExisting: (id, options) => nomad.destroy(id, options?.reconnectReference),
      async listActive() {
        return (await nomad.list()).map(({ sandbox, createdAt }) => ({
          id: sandbox as SandboxId,
          createdAt,
        }));
      },
      async [Symbol.asyncDispose]() {
        await nomad.close();
      },
      async proxy() {
        // The Node server handles signed HTTP and WebSocket proxy routes.
        return null;
      },
    };
  },
} satisfies ComputeAdapterModule;
