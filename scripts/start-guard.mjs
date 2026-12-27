#!/usr/bin/env node
console.error('wx-bridge 只能通过 npm run dev 启动。');
console.error('npm run dev 会自动构建核心、复用或完成微信登录，并启动原生 daemon、sidecar、核心（8789）与控制台（Vite 5173）。');
process.exit(1);
