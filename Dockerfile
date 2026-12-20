ARG HUB_IMAGE=ghcr.io/marimo-team/marimohub:0.7.8
ARG SANDBOX_IMAGE=ghcr.io/marimo-team/marimo-sandbox@sha256:799c58de9e0ac286971670f767ce7ffbacb12cd7c5d716eb40d7a601506e4235

FROM node:24-bookworm-slim AS build
WORKDIR /plugin
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"
RUN pnpm install --frozen-lockfile
COPY tsconfig.json vite.config.ts ./
COPY src ./src
RUN pnpm run build

FROM ${HUB_IMAGE} AS hub
COPY --from=build /plugin/dist/compute.mjs /opt/marimohub/compute.mjs

FROM hashicorp/nomad:2.1.1 AS nomad

FROM ${SANDBOX_IMAGE} AS raw-exec
USER root
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/* \
    && rmdir /workspace \
    && install -d -o appuser -g appuser /run/marimohub-workspace /app/storage \
    && ln -s /run/marimohub-workspace/current /workspace
COPY --from=nomad /bin/nomad /usr/local/bin/nomad
COPY --from=hub /usr/local/bin/node /usr/local/bin/node
COPY --from=hub /app/dist /app/dist
COPY --from=hub /app/public /app/public
COPY --from=hub /opt/marimohub/compute.mjs /opt/marimohub/compute.mjs
COPY docker/raw-exec/nomad.hcl docker/raw-exec/sandbox.py /etc/marimohub/raw-exec/
USER appuser
ENTRYPOINT ["/usr/bin/tini", "--", "nomad"]
CMD ["agent", "-dev", "-config=/etc/marimohub/raw-exec/nomad.hcl"]

FROM hub AS runtime
