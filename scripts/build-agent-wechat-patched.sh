#!/usr/bin/env bash
# 构建带原生好友拒绝（verifyuser opcode 4）的 wx-bridge 协议增强版 Agent WeChat。
#
# 上游 v4.16.0 只实现 verifyuser opcode 2（发送好友申请）与 3（同意），没有 reject。
# 本脚本把 patches/agent-wechat/0001-contact-request-native-reject.patch 应用到
# 上游 MIT 源码并编译 `wx`，产物由调用方安装到 wx-bridge 的 wx 二进制路径。
# 不会读取/写入微信 token、账号数据库或聊天内容；不修改运行中的 daemon，安装替换后请
# 使用 `wx-bridge down && wx-bridge up` 重启（或按 cli/README.md 管理）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UPSTREAM_REPO="${AGENT_WECHAT_REPO:-https://github.com/thisnick/agent-wechat.git}"
UPSTREAM_TAG="${AGENT_WECHAT_TAG:-v4.16.0}"
PATCH_FILE="${AGENT_WECHAT_PATCH:-$ROOT/patches/agent-wechat/0001-contact-request-native-reject.patch}"
WORK_DIR="${AGENT_WECHAT_WORK_DIR:-$HOME/.cache/wx-bridge/agent-wechat-patched}"
DEST="${AGENT_WECHAT_DEST:-$HOME/.local/share/wx-bridge/agent-wechat/wx}"

if [[ -n "${AGENT_WECHAT_SOURCE_DIR:-}" ]]; then
  SOURCE_DIR="$AGENT_WECHAT_SOURCE_DIR"
elif [[ -d "$WORK_DIR/packages/native-client-rust" ]]; then
  SOURCE_DIR="$WORK_DIR/packages/native-client-rust"
else
  echo "[patched-wx] sparse clone $UPSTREAM_REPO @ $UPSTREAM_TAG -> $WORK_DIR" >&2
  rm -rf "$WORK_DIR"
  git clone --depth 1 --branch "$UPSTREAM_TAG" --filter=blob:none --sparse "$UPSTREAM_REPO" "$WORK_DIR" >&2
  git -C "$WORK_DIR" sparse-checkout set packages/native-client-rust >&2
  SOURCE_DIR="$WORK_DIR/packages/native-client-rust"
fi

REPO_ROOT="$(git -C "$SOURCE_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
if [[ -n "$REPO_ROOT" && -f "$PATCH_FILE" ]]; then
  if git -C "$REPO_ROOT" apply --reverse --check "$PATCH_FILE" >/dev/null 2>&1; then
    echo "[patched-wx] patch already applied" >&2
  else
    echo "[patched-wx] applying $(basename "$PATCH_FILE")" >&2
    git -C "$REPO_ROOT" apply "$PATCH_FILE"
  fi
fi

if ! command -v cmake >/dev/null 2>&1; then
  echo "[patched-wx] missing cmake (required by opusic-sys); install cmake first" >&2
  exit 1
fi

TOOLCHAIN="${RUSTUP_TOOLCHAIN:-1.99.0}"
if command -v rustup >/dev/null 2>&1; then
  if rustup toolchain list 2>/dev/null | grep -q "^${TOOLCHAIN}"; then
    export RUSTUP_TOOLCHAIN="$TOOLCHAIN"
  else
    echo "[patched-wx] Rust toolchain $TOOLCHAIN not installed; using default (requires rustc >= 1.93.1)" >&2
  fi
fi

echo "[patched-wx] cargo build --release -p wx-native" >&2
(cd "$SOURCE_DIR" && cargo build --release -p wx-native)
BUILT="$SOURCE_DIR/target/release/wx"
if ! "$BUILT" contacts requests reject --help 2>&1 | grep -q -- '--expected-version'; then
  echo "[patched-wx] build succeeded but reject subcommand is missing" >&2
  exit 1
fi

if [[ "${AGENT_WECHAT_BUILD_ONLY:-0}" != "1" ]]; then
  mkdir -p "$(dirname "$DEST")"
  if [[ -f "$DEST" ]] && ! "$DEST" contacts requests reject --help >/dev/null 2>&1; then
    BACKUP="$DEST.stock-backup"
    if [[ ! -f "$BACKUP" ]]; then cp -p "$DEST" "$BACKUP"; fi
    echo "[patched-wx] backed up stock binary -> $BACKUP" >&2
  fi
  TEMP="$DEST.patched-new.$$"
  cp "$BUILT" "$TEMP"
  chmod 755 "$TEMP"
  mv -f "$TEMP" "$DEST"
  echo "[patched-wx] installed $DEST ($("$DEST" version --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])'))" >&2
fi
