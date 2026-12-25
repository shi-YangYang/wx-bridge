import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatWechatMarkdown, splitWechatText } from '../src/agent/text-format.js';

test('微信文本格式化：去掉 Markdown 标记但保留内容、链接与代码', () => {
  const source = [
    '# 今日安排',
    '',
    '**重点**：查看 `invoice.pdf` 并回复 [订单页](https://example.com/order)。',
    '',
    '```ts',
    'const total = 42;',
    '```',
    '',
    '- 第一项',
    '- 第二项',
    '',
    '> 引用说明',
    '',
    '| 名称 | 数量 |',
    '| --- | --- |',
    '| 苹果 | 3 |',
  ].join('\n');
  const formatted = formatWechatMarkdown(source);
  assert.equal(formatted.includes('**'), false);
  assert.equal(formatted.includes('```'), false);
  assert.equal(formatted.includes('`'), false);
  assert.equal(formatted.startsWith('#'), false);
  assert.equal(formatted.includes('> 引用'), false);
  assert.match(formatted, /今日安排/);
  assert.match(formatted, /重点：查看 invoice\.pdf 并回复 订单页（https:\/\/example\.com\/order）。/);
  assert.match(formatted, /const total = 42;/);
  assert.match(formatted, /• 第一项/);
  assert.match(formatted, /引用说明/);
  assert.match(formatted, /苹果\s+3/);
  assert.equal(formatWechatMarkdown('   '), '');
});

test('微信文本分段：按段落/句末优先、保持码点完整、超过上限时截断', () => {
  const first = '第一段内容。'.repeat(40);
  const second = '第二段内容。'.repeat(40);
  const parts = splitWechatText(`${first}\n\n${second}`, 160, 4);
  assert.ok(parts.length >= 2);
  for (const part of parts) assert.ok([...part].length <= 160, `part too long: ${[...part].length}`);
  assert.equal(parts.join('').replace(/\s+/g, ''), `${first}${second}`.replace(/\s+/g, ''));

  const emoji = '😀'.repeat(120);
  const emojiParts = splitWechatText(emoji, 100, 2);
  assert.equal(emojiParts.length, 2);
  for (const part of emojiParts) {
    assert.equal([...part].every((char) => char === '😀'), true);
    assert.ok([...part].length <= 100);
  }

  const long = '很长内容。'.repeat(500);
  const limited = splitWechatText(long, 200, 2);
  assert.equal(limited.length, 2);
  assert.match(limited[1], /已截断/);
  assert.ok([...limited[1]].length <= 200);
  assert.deepEqual(splitWechatText('短文本', 100), ['短文本']);
  assert.deepEqual(splitWechatText('   ', 100), []);
});
