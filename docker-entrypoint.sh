#!/bin/sh
set -eu

DATA_DIR="${WX_BRIDGE_DATA_DIR:-/data}"
mkdir -p "$DATA_DIR/native-core" "$DATA_DIR/local-accounts" "$DATA_DIR/local-logins"
chmod 700 "$DATA_DIR" "$DATA_DIR/native-core" "$DATA_DIR/local-accounts" "$DATA_DIR/local-logins" 2>/dev/null || true
# 容器重启会创建新的 PID 命名空间；旧容器遗留的 pid=1 锁文件不能按宿主机进程判断。
rm -f "$DATA_DIR/wx-bridge.lock"

if [ ! -s "$DATA_DIR/native-agent.token" ]; then
  node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex')+'\n')" > "$DATA_DIR/native-agent.token"
fi
chmod 600 "$DATA_DIR/native-agent.token"

if [ ! -s "$DATA_DIR/local-native-api.key" ] && [ -s "$DATA_DIR/local-sidecar.key" ]; then
  mv "$DATA_DIR/local-sidecar.key" "$DATA_DIR/local-native-api.key"
fi
if [ ! -s "$DATA_DIR/local-native-api.key" ]; then
  node -e "process.stdout.write(require('node:crypto').randomBytes(24).toString('base64url')+'\n')" > "$DATA_DIR/local-native-api.key"
fi
chmod 600 "$DATA_DIR/local-native-api.key"
export WX_BRIDGE_LOCAL_NATIVE_API_KEY="$(cat "$DATA_DIR/local-native-api.key")"

native_pid=""
core_pid=""

stop_all() {
  if [ -n "$core_pid" ] && kill -0 "$core_pid" 2>/dev/null; then
    kill -TERM "$core_pid" 2>/dev/null || true
  fi
  if [ -n "$native_pid" ] && kill -0 "$native_pid" 2>/dev/null; then
    kill -TERM "$native_pid" 2>/dev/null || true
  fi
  if [ -n "$core_pid" ]; then
    wait "$core_pid" 2>/dev/null || true
  fi
  if [ -n "$native_pid" ]; then
    wait "$native_pid" 2>/dev/null || true
  fi
}

on_signal() {
  trap - TERM INT
  stop_all
  exit 0
}
trap on_signal TERM INT

/app/native-core/wx serve \
  --data-dir "$DATA_DIR/native-core" \
  --listen 127.0.0.1:18990 \
  --token-file "$DATA_DIR/native-agent.token" \
  >> "$DATA_DIR/native-core.log" 2>&1 &
native_pid=$!

ready=0
i=0
while [ "$i" -lt 150 ]; do
  kill -0 "$native_pid" 2>/dev/null || break
  if node -e "const net=require('node:net');const s=net.connect({host:'127.0.0.1',port:18990});s.once('connect',()=>{s.end();process.exit(0)});s.once('error',()=>process.exit(1));setTimeout(()=>process.exit(1),300);" 2>/dev/null; then
    ready=1
    break
  fi
  i=$((i + 1))
  sleep 0.1
done

if [ "$ready" -ne 1 ]; then
  echo "native-core daemon failed to start" >&2
  tail -n 50 "$DATA_DIR/native-core.log" >&2 || true
  stop_all
  exit 1
fi

node server/dist/index.js &
core_pid=$!

set +e
wait "$core_pid"
status=$?
set -e
core_pid=""
trap - TERM INT
stop_all
exit "$status"
