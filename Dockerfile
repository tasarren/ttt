FROM node:26.12.1-bookworm-slim@sha256:1884ec272c7c06aba7696262fb822dc602f8fa5eb978d03617d6bfe487d7ebac AS base
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git procps libevent-core-2.1-7 libncursesw6 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace
COPY .orchestrator/scripts/verification/storage-runtime/pnpm-install.ts .orchestrator/scripts/verification/storage-runtime/pnpm-install.ts
RUN TMPDIR=/workspace/.orchestrator/tmp/bootstrap node .orchestrator/scripts/verification/storage-runtime/pnpm-install.ts 12.15.0 55b5ed0092bd11176c1669598e231ae52e7cedac59de6efd0d415730f37d0598
RUN rm -rf .orchestrator/tmp

FROM base AS tmux-build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential pkg-config bison curl libevent-dev libncurses-dev \
    && rm -rf /var/lib/apt/lists/*
COPY .orchestrator/scripts/build-tmux.sh .orchestrator/scripts/tmux-checksums.sha256 .orchestrator/scripts/
ARG TMUX_VERSION=3.4
RUN sh .orchestrator/scripts/build-tmux.sh "$TMUX_VERSION"

FROM base AS dependencies
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/board/package.json packages/board/
COPY packages/cli/package.json packages/cli/
COPY packages/migrations/package.json packages/migrations/
COPY packages/tmux/package.json packages/tmux/
COPY packages/ui-lib/package.json packages/ui-lib/
COPY packages/webapp/package.json packages/webapp/
RUN pnpm install --frozen-lockfile

FROM node:24.11.0-bookworm-slim@sha256:76d0ed0ed93bed4f4376211e9d8fddac4d8b3fbdb54cc45955696001a3c91152 AS verification-inputs
# Historical fixtures retain their independently generated pnpm 11 locks and manifests.
RUN corepack enable && corepack install --global pnpm@11.24.0
WORKDIR /workspace
COPY .orchestrator/scripts/ .orchestrator/scripts/
RUN node .orchestrator/scripts/prepare-verification.mjs

FROM dependencies AS verify
COPY --from=tmux-build /usr/local/bin/tmux /usr/local/bin/tmux
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.base.json eslint.config.mjs .jscpd.json README.md LICENSE ./
COPY packages/ packages/
COPY docs/ docs/
COPY skills/ skills/
COPY --from=verification-inputs /workspace/.orchestrator/scripts/ .orchestrator/scripts/
COPY .orchestrator/vendor/density/ /opt/density/
RUN node /workspace/.orchestrator/scripts/verification/density/verify-artifacts.mjs \
    && node /workspace/.orchestrator/scripts/verification/density/download-scc.mjs
ENV PATH=/opt/density:$PATH
ENV TMPDIR=/workspace/.orchestrator/tmp
RUN mkdir -p "$TMPDIR"
CMD ["sh", ".orchestrator/scripts/check-container.sh"]

# Developer-only stage: bundle the pinned local auditor sources from an extra build context.
# Usage: docker build --build-context agl=/opt/coding/agl-harness --target density .
FROM dependencies AS density
ARG AGL_REVISION=unrecorded
ENV AGL_REVISION=${AGL_REVISION}
COPY --from=agl packages/auditors /agl/packages/auditors
COPY --from=agl packages/core /agl/packages/core
COPY .orchestrator/scripts/verification/density/ /density/
RUN mkdir -p /density/app /out && cd /density/app \
    && pnpm add --config.node-linker=hoisted execa@9.6.1 zod@4.1.8 gray-matter@4.0.3 yaml@2.9.0 drizzle-orm@1.0.0-rc.4 @modelcontextprotocol/sdk@1.29.0 rolldown@1.2.15 \
    && ln -s /density/app/node_modules /density/node_modules \
    && cp /density/build-auditor.mjs /density/app/ \
    && node /density/app/build-auditor.mjs \
    && node /density/record-inventory.mjs
