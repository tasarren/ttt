#!/usr/bin/env bash
set -euo pipefail

source /app/scripts/env.sh

function check_versions() {
  node --version
  pnpm --version
  tmux -V
}

function install_ttt() {
  echo "-- pack and install"
  TTT_TARBALL="/app/pack/tasarren-ttt-${TTT_VERSION}.tgz"
  [ -f "${TTT_TARBALL}" ] || { echo "no ${TTT_TARBALL}"; exit 1; }
  echo "TTT_TARBALL sha256 $(sha256sum "${TTT_TARBALL}" | cut -d' ' -f1)"
  pnpm add -g "${TTT_TARBALL}"
  pnpm approve --all

  echo "--- ttt: $(ttt --version)"
  ttt setup
  ttt setup --project
}

function validate_install() {
  echo '@TODO: Check if ttt is installed globally and in project'
  echo '@TODO: Execute the tmux lab from here'
  echo '@TODO: Execute the harness lab from here'
}

function validate_uninstall() {
  echo '@TODO: Check if ttt is uninstalled globally and in project'
}

function uninstall_ttt() {
  ttt setup --remove
  ttt setup --remove --project
  pnpm remove -g @tasarren/ttt
}

function run_checks() {
  pnpm run check:load
}

check_versions
install_ttt
validate_install
uninstall_ttt
validate_uninstall
