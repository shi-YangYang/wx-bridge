import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { downloadRemoteMedia, isBlockedAddress } from '../src/services/remote-media.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x72, 0x65, 0x6d, 0x6f, 0x74, 0x65]);

test('远程媒体下载：SSRF 地址拦截、逐跳重定向、大小上限与成功下载', async () => {
  assert.equal(isBlockedAddress('127.0.0.1'), true);
  assert.equal(isBlockedAddress('10.0.0.1'), true);
  assert.equal(isBlockedAddress('169.254.169.254'), true);
  assert.equal(isBlockedAddress('::1'), true);
  assert.equal(isBlockedAddress('8.8.8.8'), false);
  assert.equal(isBlockedAddress('2606:4700:4700::1111'), false);

  const server = createServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/image.png' });
      response.end();
      return;
    }
    if (request.url === '/image.png') {
      response.writeHead(200, { 'content-type': 'image/png; charset=binary' });
      response.end(PNG);
      return;
    }
    if (request.url === '/large') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      response.end(Buffer.alloc(100));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const base = `http://127.0.0.1:${port}`;
    await assert.rejects(() => downloadRemoteMedia(`${base}/image.png`, { maxBytes: 1024 }), /禁止访问|下载失败/);
    await assert.rejects(() => downloadRemoteMedia('http://localhost/large', { maxBytes: 1024 }), /禁止访问|下载失败/);
    const downloaded = await downloadRemoteMedia(`${base}/redirect`, { maxBytes: 1024, allowPrivateForTests: true });
    assert.equal(downloaded.bytes.equals(PNG), true);
    assert.equal(downloaded.contentType, 'image/png');
    assert.equal(downloaded.finalUrl, `${base}/image.png`);
    assert.equal(createHash('sha256').update(downloaded.bytes).digest('hex').length, 64);
    await assert.rejects(
      () => downloadRemoteMedia(`${base}/large`, { maxBytes: 64, allowPrivateForTests: true }),
      /超过大小上限/,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
