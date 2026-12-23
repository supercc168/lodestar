#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCAL_BIN="$HOME/.local/bin"
CONFIG_DIR="$HOME/.config/blender-guard"
GUARD_BIN="$LOCAL_BIN/blender-guard"
APP_BUNDLE="/Applications/Blender.app"
APP_BLENDER="$APP_BUNDLE/Contents/MacOS/Blender"
UPSTREAM_BUNDLE="$HOME/.local/share/blender-guard/Blender.app"
REAL_BLENDER="$UPSTREAM_BUNDLE/Contents/MacOS/Blender"

usage() {
  echo "Usage: $0 [--check | --uninstall]"
}

check_install() {
  if [[ ! -x "$GUARD_BIN" ]]; then
    echo "ERROR: $GUARD_BIN is not installed or not executable." >&2
    exit 1
  fi
  "$GUARD_BIN" --guard-status
  if [[ ! -x "$REAL_BLENDER" ]]; then
    echo "ERROR: $REAL_BLENDER is missing." >&2
    exit 1
  fi
  echo "=== Upstream bundle verification ==="
  /usr/bin/codesign --verify --strict "$UPSTREAM_BUNDLE"
  /usr/bin/codesign -dvvv "$REAL_BLENDER" 2>&1 | grep -E "Authority=Developer ID|TeamIdentifier"
  echo "=== Wrapper bundle verification ==="
  /usr/bin/codesign --verify --deep --strict "$APP_BUNDLE"
  echo "=== Shim version passthrough ==="
  "$APP_BLENDER" -b --version | head -n 2
}

install_guard() {
  mkdir -p "$LOCAL_BIN" "$CONFIG_DIR"
  cp "$SRC_DIR/blender-guard" "$GUARD_BIN"
  chmod 755 "$GUARD_BIN"
  cp "$SRC_DIR/shim.c" "$CONFIG_DIR/shim.c"
  if [[ ! -f "$CONFIG_DIR/config.json" ]]; then
    cp "$SRC_DIR/config.json" "$CONFIG_DIR/config.json"
    echo "Created default config at $CONFIG_DIR/config.json"
  else
    echo "Keeping existing config at $CONFIG_DIR/config.json"
  fi
  "$GUARD_BIN" --guard-install
}

case "${1:-}" in
  "")
    install_guard
    ;;
  --check)
    check_install
    ;;
  --uninstall)
    if [[ ! -x "$GUARD_BIN" ]]; then
      echo "ERROR: $GUARD_BIN is missing; cannot run uninstall." >&2
      exit 1
    fi
    "$GUARD_BIN" --guard-uninstall
    ;;
  -h|--help)
    usage
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
