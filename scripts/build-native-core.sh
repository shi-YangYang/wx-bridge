#!/usr/bin/env bash
# 构建 wx-bridge 自有原生协议内核（native-core，Rust workspace，产物 wx）。
#
# 源码随仓库维护在 native-core/，不从网络下载二进制或补丁。构建产物由本脚本
# 安装到 wx-bridge 私有目录；不会读写微信 token、账号数据库或聊天内容。
# 已运行的 daemon 不会被自动替换，安装后请用 `wx-bridge down && wx-bridge up` 重启。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE_DIR="${WX_BRIDGE_NATIVE_SOURCE_DIR:-$ROOT/native-core}"
DEST="${WX_BRIDGE_NATIVE_DEST:-$HOME/.local/share/wx-bridge/native-core/wx}"

if [[ ! -f "$SOURCE_DIR/Cargo.toml" ]]; then
  echo "[native-core] missing workspace: $SOURCE_DIR/Cargo.toml" >&2
  exit 1
fi

if ! command -v cmake >/dev/null 2>&1; then
  echo "[native-core] missing cmake (required by opusic-sys); install cmake first" >&2
  exit 1
fi

TOOLCHAIN="${RUSTUP_TOOLCHAIN:-1.99.0}"
if command -v rustup >/dev/null 2>&1; then
  if rustup toolchain list 2>/dev/null | grep -q "^${TOOLCHAIN}"; then
    export RUSTUP_TOOLCHAIN="$TOOLCHAIN"
  else
    echo "[native-core] Rust toolchain $TOOLCHAIN not installed; using default (requires rustc >= 1.93.1)" >&2
  fi
fi

echo "[native-core] cargo build --release -p wx-native --manifest-path $SOURCE_DIR/Cargo.toml" >&2
cargo build --release -p wx-native --manifest-path "$SOURCE_DIR/Cargo.toml"
BUILT="$SOURCE_DIR/target/release/wx"
if ! "$BUILT" contacts requests reject --help 2>&1 | grep -q -- '--expected-version'; then
  echo "[native-core] build succeeded but native reject capability is missing" >&2
  exit 1
fi

if [[ "${WX_BRIDGE_NATIVE_BUILD_ONLY:-0}" != "1" ]]; then
  mkdir -p "$(dirname "$DEST")"
  if [[ -f "$DEST" ]] && [[ ! -x "$DEST" ]]; then
    chmod 755 "$DEST" 2>/dev/null || true
  fi
  if [[ -f "$DEST" ]]; then
    BACKUP="$DEST.previous"
    cp -p "$DEST" "$BACKUP"
    echo "[native-core] previous binary backed up -> $BACKUP" >&2
  fi
  TEMP="$DEST.new.$$"
  cp "$BUILT" "$TEMP"
  chmod 755 "$TEMP"
  mv -f "$TEMP" "$DEST"
  echo "[native-core] installed $DEST ($("$DEST" version --json | python3 -c 'import json,sys; d=json.load(sys.stdin); print(str(d.get("product"))+" "+str(d.get("version")))'))" >&2
fi
