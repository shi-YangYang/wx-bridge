import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>wx-bridge 登录</title>
<style>
body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Noto Sans SC",sans-serif;background:#f2f7f4;color:#16352b;display:flex;justify-content:center;padding:28px 16px}
.card{background:#fff;border:1px solid #d8e7df;border-radius:20px;box-shadow:0 12px 40px rgba(15,70,52,.10);max-width:580px;width:100%;padding:26px 28px}
h1{font-size:21px;margin:0 0 4px}p.sub{margin:0 0 18px;color:#557067;font-size:13px;line-height:1.7}
.qrwrap{display:flex;justify-content:center;background:#f7fbf9;border:1px solid #e1eee7;border-radius:16px;padding:16px}
#qr{width:340px;height:340px;object-fit:contain;image-rendering:pixelated;display:block}
#status{margin-top:16px;font-size:15px;text-align:center;min-height:24px;color:#0b6e52;font-weight:600;line-height:1.6}
.hint{margin-top:12px;font-size:12px;color:#6c857c;text-align:center;line-height:1.7}
.done .qrwrap{display:none}
.badge{display:inline-block;font-size:11px;background:#e8f4ec;color:#0b6e52;border-radius:999px;padding:3px 9px;margin-left:6px;vertical-align:middle}
</style></head><body><div class="card" id="card">
<h1>wx-bridge 登录 <span class="badge">wx-bridge CLI · wx-bridge 原生内核 原生协议</span></h1>
<p class="sub">这是当前主机的一次性登录页，仅在本次扫码期间可访问；登录成功后会把设备信任保存到当前服务器，之后运行 npm run dev 即可恢复（复用已保存登录态），不必重复扫码。</p>
<div class="qrwrap"><img id="qr" alt="微信登录二维码"></div>
<div id="status">正在加载登录二维码…</div>
<p class="hint">页面仅监听当前主机的 127.0.0.1（服务器上请通过 SSH 端口转发访问）。二维码失效会自动刷新；二维码图片也会保存到 state 目录。请停留在本页直到出现“登录成功”。</p>
</div><script>
let last='';
async function tick(){
  try{
    const img=document.getElementById('qr');
    img.src='/qr.png?t='+Date.now();
    const s=await (await fetch('/state',{cache:'no-store'})).json();
    document.getElementById('status').textContent=s.message;
    document.getElementById('card').className='card'+(s.authenticated?' done':'');
    if(!s.authenticated) setTimeout(tick,1500);
  }catch(e){setTimeout(tick,2000);}
}
tick();
</script></body></html>`;

function latestQrFile(dir) {
  let files;
  try {
    files = fs.readdirSync(dir).filter((name) => /^qr.*\.png$/i.test(name));
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  const withTime = files.map((name) => {
    const file = path.join(dir, name);
    try {
      return { file, mtime: fs.statSync(file).mtimeMs };
    } catch {
      return { file, mtime: 0 };
    }
  });
  withTime.sort((a, b) => b.mtime - a.mtime);
  return withTime[0].file;
}

/**
 * 启动一次性本机登录页（仅绑定 127.0.0.1；登录结束关闭）。
 * getStatus 返回 { authenticated, message }。
 */
export async function startLoginPage({ host = '127.0.0.1', port = 18992, loginDir, getStatus }) {
  fs.mkdirSync(loginDir, { recursive: true, mode: 0o700 });
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url || '/', `http://${host}`);
    const send = (status, body, type) => {
      response.writeHead(status, {
        'content-type': type,
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
        connection: 'close',
      });
      response.end(body);
    };
    if (url.pathname === '/') {
      send(200, HTML, 'text/html; charset=utf-8');
      return;
    }
    if (url.pathname === '/qr.png') {
      const file = latestQrFile(loginDir);
      if (!file) {
        send(404, '', 'image/png');
        return;
      }
      try {
        const bytes = fs.readFileSync(file);
        response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': bytes.length });
        response.end(bytes);
      } catch {
        send(404, '', 'image/png');
      }
      return;
    }
    if (url.pathname === '/state') {
      let payload = { authenticated: false, message: '等待二维码…' };
      try {
        const status = await getStatus();
        const authenticated = Boolean(status && status.authenticated === true && status.connection === 'online');
        payload = {
          authenticated,
          connection: status?.connection || 'unknown',
          message: authenticated
            ? '登录成功！正在完成本地服务初始化…'
            : status?.authenticated
              ? '已确认登录，正在建立原生连接…'
              : latestQrFile(loginDir)
                ? '请用手机微信扫一扫并确认登录（页面自动跟随最新二维码）'
                : '正在等待二维码生成…',
        };
      } catch {
        payload = { authenticated: false, message: '正在等待登录状态…' };
      }
      const body = JSON.stringify(payload);
      send(200, body, 'application/json; charset=utf-8');
      return;
    }
    send(404, 'not found', 'text/plain; charset=utf-8');
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(new Error(`无法启动登录页 ${host}:${port}：${error.message}`));
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
  const actualPort = server.address().port;
  return {
    url: `http://${host}:${actualPort}/`,
    port: actualPort,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}
