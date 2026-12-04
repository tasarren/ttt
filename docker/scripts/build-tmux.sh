#!/usr/bin/env bash
set -euo pipefail

function download() {
  curl --fail --location --retry 3 --output "${TMUX_WORKDIR}/tmux-${TMUX_VERSION}.tar.gz" "https://github.com/tmux/tmux/releases/download/${TMUX_VERSION}/tmux-${TMUX_VERSION}.tar.gz"
  tar -xzf "${TMUX_WORKDIR}/tmux-${TMUX_VERSION}.tar.gz" -C ${TMUX_WORKDIR} --strip-components=1
}

function build() {
  cd "${TMUX_WORKDIR}"
  echo "--- Building tmux ${TMUX_VERSION}"
  ./configure --disable-utf8proc --disable-systemd --silent
  make -j2 --silent
  make install --silent
  tmux -V
  echo "--- Built tmux ${TMUX_VERSION}"
}

TMUX_VERSION=${1:?tmux TMUX_VERSION required}
case "${TMUX_VERSION}" in *[!0-9.a-z]*|'') exit 2 ;; esac

TMUX_WORKDIR=$(mktemp -d "/tmp/tmux-build-XXXXXX")
download
build
