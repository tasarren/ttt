ARG PNPM_VERSION=12.15.0
ARG TMUX_VERSION=3.4

ARG USER_ID=1000
ARG GROUP_ID=1000
ARG USER_NAME=node
FROM node:26-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c AS node-base
# Re-declared so they are in scope in this stage only; the ENV values below are what the later
# stages consume, so no other stage needs the user ARGs.
ARG PNPM_VERSION
ARG USER_ID
ARG GROUP_ID
ARG USER_NAME

ENV TMPDIR=/tmp
ENV CI=true
ENV SHELL=/bin/bash
ENV USER_NAME="${USER_NAME}"
ENV USER_HOME="/home/${USER_NAME}"

# Outside USER_HOME on purpose
ENV PNPM_HOME="/opt/pnpm"
ENV PATH="${PNPM_HOME}/bin:${PATH}"

RUN apt-get update \
  && apt-get install --yes --no-install-recommends \
    ca-certificates curl git jq libevent-core-2.1-7 libncursesw6 procps \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g corepack && \
  corepack enable && \
  corepack install -g "pnpm@${PNPM_VERSION}"

# Normalize the base image's node:node 1000:1000 identity to the requested name/uid/gid and give
# it a home. groupmod/usermod reuse the existing account, so no stray user is left behind.
RUN groupmod --gid "${GROUP_ID}" --new-name "${USER_NAME}" node \
  && usermod --uid "${USER_ID}" --gid "${GROUP_ID}" \
       --login "${USER_NAME}" --home "${USER_HOME}" --shell /bin/bash node \
  && passwd --delete "${USER_NAME}" \
  && mkdir -p "${PNPM_HOME}" /app \
  && chown -R "${USER_NAME}:${USER_NAME}" "${USER_HOME}" "${PNPM_HOME}" /app

# Docker derives HOME from the passwd entry, but state it here so `~` and os.homedir() stay
# correct for an overridden USER_NAME.
ENV HOME="${USER_HOME}"
WORKDIR /app

FROM node-base AS tmux-build-base
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential pkg-config bison libevent-dev libncurses-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /tmp/tmux

FROM tmux-build-base AS tmux-3.2
ADD --checksum=sha256:664d345338c11cbe429d7ff939b92a5191e231a7c1ef42f381cebacb1e08a399 \
  https://github.com/tmux/tmux/releases/download/3.2/tmux-3.2.tar.gz /tmp/tmux.tar.gz
RUN tar -xzf /tmp/tmux.tar.gz --strip-components=1 \
  && ./configure --disable-utf8proc --disable-systemd --silent && make -j"$(nproc)" --silent && make install --silent

FROM tmux-build-base AS tmux-3.4
ADD --checksum=sha256:551ab8dea0bf505c0ad6b7bb35ef567cdde0ccb84357df142c254f35a23e19aa \
  https://github.com/tmux/tmux/releases/download/3.4/tmux-3.4.tar.gz /tmp/tmux.tar.gz
RUN tar -xzf /tmp/tmux.tar.gz --strip-components=1 \
  && ./configure --disable-utf8proc --disable-systemd --silent && make -j"$(nproc)" --silent && make install --silent

FROM tmux-build-base AS tmux-3.8
ADD --checksum=sha256:e79c699c7e949dccd0a4a125e17b8d1261e311b16979dbc8eb34542f3966d82e \
  https://github.com/tmux/tmux/releases/download/3.8/tmux-3.8.tar.gz /tmp/tmux.tar.gz
RUN tar -xzf /tmp/tmux.tar.gz --strip-components=1 \
  && ./configure --disable-utf8proc --disable-systemd --silent && make -j"$(nproc)" --silent && make install --silent

FROM tmux-${TMUX_VERSION} AS tmux

FROM node-base AS deps
USER ${USER_NAME}:${USER_NAME}
COPY --chown=${USER_NAME}:${USER_NAME} package.json pnpm-workspace.yaml pnpm-lock.yaml /app/
COPY --chown=${USER_NAME}:${USER_NAME} --parents packages/*/package.json /app/
RUN pnpm install --frozen-lockfile
# Source last: an edit to any of these rebuilds only the layers after this point.
COPY --chown=${USER_NAME}:${USER_NAME} packages/ /app/packages/
COPY --chown=${USER_NAME}:${USER_NAME} skills/ /app/skills/
COPY --chown=${USER_NAME}:${USER_NAME} opencode-plugin/ /app/opencode-plugin/
COPY --chown=${USER_NAME}:${USER_NAME} tsdown.config.ts tsconfig.json tsconfig.base.json README.md LICENSE /app/

FROM deps AS test
COPY --from=tmux /usr/local/bin/tmux /usr/local/bin/tmux
COPY --chown=${USER_NAME}:${USER_NAME} vitest.config.ts vitest.load.config.ts /app/
CMD ["sh", "-c", "pnpm build && pnpm test"]

FROM deps AS pack
RUN pnpm pack --pack-destination /app/pack

FROM node-base AS verify
COPY --from=tmux /usr/local/bin/tmux /usr/local/bin/tmux
USER ${USER_NAME}:${USER_NAME}
# Harnesses are latest on purpose; verify.sh prints every version into the result.
RUN pnpm add -g --allow-build=@anthropic-ai/claude-code --allow-build=@opencode/cli \
    @anthropic-ai/claude-code \
    @openai/codex \
    @opencode/cli
# Cursor and Grok: kept for later ttt support.
RUN curl -fsSL https://cursor.com/install | bash
RUN curl -fsSL https://x.ai/cli/unified/install.sh | bash
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash

COPY --from=pack --chown=${USER_NAME}:${USER_NAME} /app/pack/ /app/pack/
COPY --chown=${USER_NAME}:${USER_NAME} docker/scripts/ /app/scripts/
COPY --chown=${USER_NAME}:${USER_NAME} docker/entrypoint.sh /entrypoint.sh
COPY --from=lab --chown=${USER_NAME}:${USER_NAME} home/ "${USER_HOME}/"
COPY --from=lab --chown=${USER_NAME}:${USER_NAME} lab/ /app/lab/
RUN mkdir -p /app/out
ENTRYPOINT ["/entrypoint.sh"]
CMD ["/app/scripts/verify.sh"]

FROM test AS app-dev
WORKDIR /workspace
