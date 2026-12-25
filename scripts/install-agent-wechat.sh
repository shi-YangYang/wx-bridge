#!/usr/bin/env bash
# 下载固定版本的 Agent WeChat 原生协议 CLI（MIT，thisnick/agent-wechat）。
# 只从官方 GitHub Release 下载并校验 SHA-256；不写入 API token，也不需要 root。
set -euo pipefail

VERSION="4.15.0"
BASE_URL="https://github.com/thisnick/agent-wechat/releases/download/v${VERSION}"
DEST="${WX_BRIDGE_AGENT_WECHAT_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/wx-bridge/agent-wechat}"
BIN="${DEST}/wx"

usage() {
  cat <<EOF
用法: bash scripts/install-agent-wechat.sh [--dest DIR] [--force]

下载并校验 Agent WeChat wx v${VERSION}（MIT，原生协议客户端）。
支持的平台: macOS arm64、Linux x64/arm64（glibc >= 2.36）。
默认安装到: ${DEST}/wx
之后启动 daemon 与登录步骤见 sidecars/agent_wechat/README.md。
EOF
}

FORCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dest)
      [ $# -ge 2 ] || { echo "--dest 需要一个目录参数" >&2; exit 2; }
      DEST="$2"; BIN="${DEST}/wx"; shift 2 ;;
    --force) FORCE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [ "${FORCE}" != "1" ] && [ -x "${BIN}" ] && "${BIN}" --version 2>/dev/null | grep -q "wx ${VERSION}"; then
  echo "Agent WeChat wx ${VERSION} 已安装: ${BIN}"
  exit 0
fi

OS="$(uname -s)"
ARCH="$(uname -m)"
case "${OS}-${ARCH}" in
  Darwin-arm64)
    ASSET="wx-v${VERSION}-darwin-arm64"
    SHA256="2005f9ca7b412325185fd5526bc5fcd92522a3cfc08334e772d8929fb721de2a" ;;
  Linux-x86_64)
    ASSET="wx-v${VERSION}-linux-x64-gnu"
    SHA256="e92718a1ddcf00e82231107d2eb2b834cd5639192d6cf24b4bcf1a3203419d0b" ;;
  Linux-aarch64|Linux-arm64)
    ASSET="wx-v${VERSION}-linux-arm64-gnu"
    SHA256="9852ff7667d2f7c4b6dcc897d93dfd0ec4e75f403fe9aaad577e7187dba89b34" ;;
  *)
    echo "当前平台 ${OS}-${ARCH} 没有一键下载脚本；请从 ${BASE_URL} 选择对应 release 资产（Windows 参见 README）。" >&2
    exit 1 ;;
esac

for tool in curl; do
  command -v "${tool}" >/dev/null 2>&1 || { echo "缺少命令: ${tool}" >&2; exit 1; }
done
if command -v shasum >/dev/null 2>&1; then
  SHA_CMD="shasum -a 256"
elif command -v sha256sum >/dev/null 2>&1; then
  SHA_CMD="sha256sum"
else
  echo "缺少 sha256 校验工具（shasum 或 sha256sum）" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agent-wechat-install.XXXXXX")"
cleanup() { rm -rf "${TMP_DIR}"; }
trap cleanup EXIT

echo "下载 ${ASSET}（约 93-126 MB）…"
curl -fL --retry 3 --retry-delay 2 --connect-timeout 20 \
  "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/wx"

ACTUAL="$( ${SHA_CMD} "${TMP_DIR}/wx" | awk '{print $1}' )"
if [ "${ACTUAL}" != "${SHA256}" ]; then
  echo "SHA-256 校验失败：期望 ${SHA256}，实际 ${ACTUAL}" >&2
  exit 1
fi

mkdir -p "${DEST}"
chmod 755 "${TMP_DIR}/wx"
mv -f "${TMP_DIR}/wx" "${BIN}"
echo "已安装并校验: ${BIN}"
"${BIN}" --version || true
