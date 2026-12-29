import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildAgentTools, ALL_AGENT_TOOL_NAMES } from '../src/agent/registry.js';
import type { WxToolDeps } from '../src/agent/wx-tools.js';

// 工具描述是模型选择工具与理解发送规则的主要依据：统一保持简短、面向用途，不泄露内部实现术语。
test('Agent 工具描述：全部工具与参数说明非空、简洁、无内部术语，发送工具统一说明排队规则', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'wxbridge-tool-descriptions-'));
  try {
    const tools = buildAgentTools(workspace, {} as WxToolDeps);
    assert.equal(tools.length, ALL_AGENT_TOOL_NAMES.length);
    assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length);
    assert.deepEqual(new Set(tools.map((tool) => tool.name)), new Set(ALL_AGENT_TOOL_NAMES));

    const internalJargon = /SendGovernor|outbox|wx-bridge|nativeApi|opaque|opcode|remoteRejected|remoteApplied|localOnly|outcomeUnknown|action_id/i;
    const sendTools = ['wx_send_message', 'wx_send_image', 'wx_send_file', 'wx_send_voice', 'wx_send_video', 'wx_send_sticker', 'wx_reply_message'];

    for (const tool of tools) {
      assert.ok(tool.description.length > 0, `${tool.name} 缺少描述`);
      assert.ok(tool.description.length <= 500, `${tool.name} 描述过长：${tool.description.length}`);
      assert.doesNotMatch(tool.description, internalJargon, `${tool.name} 描述包含内部术语`);
      assert.doesNotMatch(tool.description, /5\s*(分钟|minutes?)\s*内?最多|最多[^\d]{0,6}\d+\s*条/i, `${tool.name} 不应在 description 中承载复杂配额规则`);
      if (sendTools.includes(tool.name)) {
        assert.match(tool.description, /^Queue\b/, `${tool.name} 应在描述开头说明只负责入队`);
      }

      assert.equal(tool.parameters.type, 'object');
      const properties = tool.parameters.properties as Record<string, Record<string, unknown>> | undefined;
      assert.ok(properties === undefined || typeof properties === 'object', `${tool.name} 参数字段格式错误`);
      const visit = (value: unknown, label: string, requireDescription = true): void => {
        if (!value || typeof value !== 'object') return;
        const record = value as Record<string, unknown>;
        if (typeof record.description === 'string') {
          assert.ok(record.description.trim().length > 0, `${label} 参数说明为空`);
          assert.ok(record.description.length <= 420, `${label} 参数说明过长`);
          assert.doesNotMatch(record.description, internalJargon, `${label} 参数说明包含内部术语`);
        } else if (requireDescription) {
          assert.ok(typeof record.description === 'string' && record.description.trim().length > 0, `${label} 缺少参数说明`);
        }
        for (const [key, child] of Object.entries(record)) {
          if (key === 'properties' && child && typeof child === 'object') {
            for (const [prop, schema] of Object.entries(child as Record<string, unknown>)) visit(schema, `${label}.${prop}`);
          } else if (key === 'items') visit(child, `${label}[]`, false);
        }
      };
      visit(tool.parameters, tool.name, false);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
