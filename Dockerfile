ARG PNPM_VERSION=12.15.0

ARG USER_ID=1000
ARG GROUP_ID=1000
ARG USER_NAME=node
FROM node:26.12.1-bookworm-slim AS node-base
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
    ca-certificates git procps libevent-core-2.1-7 libncursesw6 \
    curl git hyperfine openssh-client openssh-server procps jq \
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
  && mkdir -p "${PNPM_HOME}" \
  && chown -R "${USER_NAME}:${USER_NAME}" "${USER_HOME}" "${PNPM_HOME}"

# Docker derives HOME from the passwd entry, but state it here so `~` and os.homedir() stay
# correct for an overridden USER_NAME.
ENV HOME="${USER_HOME}"

# Everything from here runs as the configured user; /app belongs to them.
RUN mkdir -p /app
RUN touch /app/.gitignore && chown -R "${USER_NAME}:${USER_NAME}" /app

WORKDIR /app

FROM node-base AS manifests
COPY --chown=${USER_NAME}:${USER_NAME} package.json pnpm-workspace.yaml pnpm-lock.yaml /app/
COPY --chown=${USER_NAME}:${USER_NAME} --parents packages/**/package.json /app/
RUN pnpm install --frozen-lockfile

FROM node-base AS sources
# Source last: an edit to any of these rebuilds only the layers after this point.
COPY --chown=${USER_NAME}:${USER_NAME} --parents packages/**/tsdown.config.ts /app/
COPY --chown=${USER_NAME}:${USER_NAME} --parents packages/**/tsconfig.* /app/
COPY --chown=${USER_NAME}:${USER_NAME} --parents packages/**/src/** /app/
COPY --chown=${USER_NAME}:${USER_NAME} --parents packages/**/migrations/** /app/
COPY --chown=${USER_NAME}:${USER_NAME} skills/ /app/skills/
COPY --chown=${USER_NAME}:${USER_NAME} README.md LICENSE /app/

FROM node-base AS tests
COPY --chown=${USER_NAME}:${USER_NAME} --parents vitest.* /app/
COPY --chown=${USER_NAME}:${USER_NAME} --parents packages/tests/** /app/

FROM scratch AS full-source
COPY --from=manifests /app/ /
COPY --from=sources /app/ /

FROM node-base AS app-build
COPY --chown=${USER_NAME}:${USER_NAME} --from=full-source / /app/
RUN pnpm build && pnpm pack --pack-destination "/app/pack"

FROM node-base AS tmux-build
ARG TMUX_VERSION=3.4
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential pkg-config bison curl libevent-dev libncurses-dev \
    && rm -rf /var/lib/apt/lists/*
COPY docker/scripts/build-tmux.sh /app/scripts/
RUN /app/scripts/build-tmux.sh "${TMUX_VERSION}"

FROM node-base AS app-base
USER ${USER_NAME}:${USER_NAME}
# Install Harnesses to validate our workflows
RUN pnpm add -g --allow-build=@anthropic-ai/claude-code --allow-build=@opencode/cli \
    @anthropic-ai/claude-code \
    @openai/codex \
    @opencode/cli

# Cursor and Grok
RUN curl -fsSL https://x.ai/cli/unified/install.sh | bash
RUN curl -fsSL https://grok.com/product/build/install.sh | bash
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash

COPY --from=tmux-build --chown=${USER_NAME}:${USER_NAME} /usr/local/bin/tmux /usr/local/bin/tmux
COPY --chown=${USER_NAME}:${USER_NAME} docker/scripts/ /app/scripts/
COPY --chown=${USER_NAME}:${USER_NAME} docker/entrypoint.sh /entrypoint.sh

COPY --from=lab --chown=${USER_NAME}:${USER_NAME} home/ "${USER_HOME}/"
COPY --from=lab --chown=${USER_NAME}:${USER_NAME} lab/ /app/lab/

ENTRYPOINT ["/entrypoint.sh"]

FROM app-base AS verify
COPY --from=app-build --chown=${USER_NAME}:${USER_NAME} /app/ /app/
RUN /app/scripts/check-container.sh

FROM app-base AS app-dev
WORKDIR /workspace

