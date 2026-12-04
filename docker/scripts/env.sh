#!/usr/bin/env bash
set -euo pipefail

# Exercise machine-readable tmux output without inheriting the developer's UTF-8 locale.
export LC_ALL=C
export TTT_VERSION=$(node -p 'require("/app/packages/cli/package.json").version')

export AI_ROUTER_BASE_URL="https://proxy.local"
export AI_ROUTER_KEY="${AI_ROUTER_KEY:-}"

# OpenCode
export NR_OPENCODE_URL="${AI_ROUTER_BASE_URL}/v1"

# Anthropic
export ANTHROPIC_BASE_URL="${AI_ROUTER_BASE_URL}"
export ANTHROPIC_AUTH_TOKEN="${AI_ROUTER_KEY}"
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1

# Codex
export OPENAI_BASE_URL="${AI_ROUTER_BASE_URL}"
export OPENAI_API_KEY="${AI_ROUTER_KEY}"
