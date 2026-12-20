import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const upstream = fileURLToPath(new URL('./node_modules/marimohub/packages/', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@marimo-hub\/core\//, replacement: upstream + 'core/src/' },
      { find: /^@marimo-hub\/compute-commons\//, replacement: upstream + 'compute-commons/src/' },
      {
        find: '@marimo-hub/compute-commons',
        replacement: upstream + 'compute-commons/src/index.ts',
      },
    ],
  },
  build: {
    target: 'node24',
    lib: { entry: 'src/index.ts', formats: ['es'], fileName: () => 'compute.mjs' },
    rollupOptions: { external: [/^node:/] },
  },
});
