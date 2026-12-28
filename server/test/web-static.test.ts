import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createTestApp } from './helpers.js';

test('Web 静态资源：运行中新增构建产物可直接访问，未知路由回退 index.html', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wxbridge-web-'));
  mkdirSync(path.join(dir, 'assets'));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>SPA</title><div id="root"></div>');
  writeFileSync(path.join(dir, 'assets', 'index-old.js'), 'console.log("old");');
  const ctx = await createTestApp({ overrides: { webDist: dir } });
  try {
    writeFileSync(path.join(dir, 'assets', 'index-new.js'), 'console.log("new");');
    const asset = await ctx.app.inject({ method: 'GET', url: '/assets/index-new.js' });
    assert.equal(asset.statusCode, 200);
    assert.match(String(asset.headers['content-type']), /javascript/);
    assert.equal(asset.body, 'console.log("new");');

    const page = await ctx.app.inject({ method: 'GET', url: '/messages' });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /<div id="root"><\/div>/);
  } finally {
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
