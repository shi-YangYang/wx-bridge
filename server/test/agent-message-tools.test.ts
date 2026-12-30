import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentToolContext, AgentToolDefinition, JsonObject } from '../src/agent/types.js';
import { createWxMessageTools } from '../src/agent/wx-message-tools.js';
import type { WxToolDeps } from '../src/agent/wx-tools.js';
import type { Account, Message, OutboxItem } from '../src/domain/types.js';
import type { EnqueueInput } from '../src/services/outbox.js';
import type { SocialDomain } from '../src/services/social.js';

const TOOL_NAMES = [
  'wx_send_link',
  'wx_send_music',
  'wx_send_contact_card',
  'wx_send_location',
  'wx_send_group_note',
  'wx_send_pat',
  'wx_forward_message',
  'wx_download_messages',
  'wx_manage_messages',
  'wx_download_miniprogram',
] as const;

const ACCOUNT_ID = 'acc_message';
const CURRENT_CONVERSATION = 'conv_current';
const APP_ID = 'wx0123456789abcdef';

interface SocialCall {
  accountId: string;
  domain: SocialDomain;
  action: string;
  payload: Record<string, unknown>;
}

function parseOutput(output: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(output);
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
  return parsed as Record<string, unknown>;
}

function makeMessage(overrides: Partial<Message> & { id: string }): Message {
  return {
    accountId: ACCOUNT_ID,
    conversationId: 'conv_src',
    conversationName: null,
    conversationType: 'private',
    senderId: 'wxid_peer',
    senderName: 'Peer',
    direction: 'in',
    kind: 'text',
    content: 'hello',
    mediaPath: null,
    externalId: `ext_${overrides.id}`,
    isSelf: false,
    role: 'user',
    meta: {},
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createHarness(options: { mediaMaxBytes?: number } = {}) {
  const workspace = mkdtempSync(path.join(tmpdir(), 'wxbridge-message-tools-'));
  const enqueued: EnqueueInput[] = [];
  const socialCalls: SocialCall[] = [];
  const messageStore = new Map<string, Message>();
  let socialResponder: (call: SocialCall) => unknown | Promise<unknown> = () => ({ ok: true });

  const outbox = {
    enqueue(input: EnqueueInput): Pick<OutboxItem, 'id' | 'kind'> {
      enqueued.push(input);
      return { id: `out_msg_${enqueued.length}`, kind: input.kind ?? 'text' };
    },
  };
  const messages = {
    findById(id: string): Message | null {
      return messageStore.get(id) ?? null;
    },
  };
  const social = {
    async perform(
      accountId: string,
      domain: SocialDomain,
      action: string,
      payload: Record<string, unknown> = {},
    ): Promise<Record<string, unknown>> {
      const call: SocialCall = { accountId, domain, action, payload };
      socialCalls.push(call);
      const result = await socialResponder(call);
      return (result ?? {}) as Record<string, unknown>;
    },
  };
  const account = { id: ACCOUNT_ID, wxid: 'wxid_self' } as unknown as Account;
  const context: AgentToolContext = {
    account,
    accountId: ACCOUNT_ID,
    conversationId: CURRENT_CONVERSATION,
    conversationType: 'private',
    senderId: 'wxid_peer',
    senderName: 'Peer',
    runId: 'run_message',
    sessionId: 'session_message',
  };
  const deps = {
    messages,
    users: {},
    social,
    outbox,
    config: { agentWorkspace: workspace, mediaMaxBytes: options.mediaMaxBytes ?? 1024 },
    adapters: {},
  } as unknown as WxToolDeps;
  const tools = new Map(
    createWxMessageTools(deps).map((tool) => [tool.name, tool]),
  );

  return {
    workspace,
    enqueued,
    socialCalls,
    messages: messageStore,
    context,
    tools,
    addMessage(overrides: Partial<Message> & { id: string }): Message {
      const created = makeMessage(overrides);
      messageStore.set(created.id, created);
      return created;
    },
    setSocialResponder(fn: (call: SocialCall) => unknown | Promise<unknown>): void {
      socialResponder = fn;
    },
    close(): void {
      rmSync(workspace, { recursive: true, force: true });
    },
  };
}

function tool(harness: ReturnType<typeof createHarness>, name: (typeof TOOL_NAMES)[number]): AgentToolDefinition {
  const found = harness.tools.get(name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

function assertCommonEnqueue(entry: EnqueueInput, toolName: (typeof TOOL_NAMES)[number]): void {
  assert.equal(entry.accountId, ACCOUNT_ID);
  assert.equal(entry.kind, 'text');
  assert.equal(entry.source, 'api');
  assert.equal(entry.priority, 5);
  assert.equal(entry.humanDelay, true);
  assert.deepEqual(entry.meta?.agent, {
    runId: 'run_message',
    sessionId: 'session_message',
    tool: toolName,
  });
}

test('Agent 消息工具：注册 10 个 wx-bridge 工具，schema 使用 snake_case 且禁止额外属性', () => {
  const harness = createHarness();
  try {
    assert.deepEqual([...harness.tools.keys()], [...TOOL_NAMES]);
    for (const [name, definition] of harness.tools) {
      assert.equal(definition.name, name);
      assert.equal(definition.source, 'wx-bridge');
      assert.ok(definition.description.length > 20, `${name} description too short`);
      const params = definition.parameters;
      assert.equal(params.type, 'object');
      assert.equal(params.additionalProperties, false);
      assert.ok(params.properties && typeof params.properties === 'object');
    }
    const linkProperties = harness.tools.get('wx_send_link')!.parameters.properties as Record<string, unknown>;
    assert.deepEqual(Object.keys(linkProperties).sort(), [
      'conversation_id',
      'description',
      'thumbnail_url',
      'title',
      'url',
    ]);
    const musicProperties = harness.tools.get('wx_send_music')!.parameters.properties as Record<string, unknown>;
    for (const key of [
      'url',
      'title',
      'singer',
      'album',
      'audio_url',
      'cover_url',
      'lyric',
      'app_id',
      'music_video',
      'video_object_id',
      'video_nonce_id',
      'conversation_id',
    ]) {
      assert.ok(key in musicProperties, `missing music property ${key}`);
    }
    assert.equal('audioUrl' in musicProperties, false);
    const locationSchema = harness.tools.get('wx_send_location')!.parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(locationSchema.coordinate_system.enum, ['wgs84', 'gcj02']);
    const manage = tool(harness, 'wx_manage_messages');
    const manageSchema = manage.parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(manageSchema.action.enum, [
      'sync',
      'sends-get',
      'sends-lookup',
      'sends-cancel',
      'red-packet-show',
      'red-packet-open',
      'transfer-accept',
      'transfer-refuse',
    ]);
    assert.match(manage.description, /real fund/i);
    assert.match(manage.description, /do NOT blindly retry/i);
    const downloadSchema = tool(harness, 'wx_download_messages').parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(downloadSchema.format.enum, ['zip', 'dir']);
    assert.equal(downloadSchema.wait.minimum, 0);
    assert.equal(downloadSchema.wait.maximum, 300);
    const miniprogramSchema = tool(harness, 'wx_download_miniprogram').parameters.properties as Record<string, Record<string, unknown>>;
    assert.equal(miniprogramSchema.app_id.pattern, '^wx[0-9a-f]{16}$');
    const forwardSchema = tool(harness, 'wx_forward_message').parameters.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(forwardSchema.mode.enum, ['separate', 'combine']);
  } finally {
    harness.close();
  }
});

test('Agent 消息工具：链接、名片、拍一拍入队参数与 nativeSend 映射', async () => {
  const harness = createHarness();
  try {
    const link = tool(harness, 'wx_send_link');
    const linkOutput = parseOutput(await link.execute({
      url: 'https://example.com/a?b=1',
      title: '示例标题',
      description: '链接说明',
      thumbnail_url: 'https://img.example/t.png',
      conversation_id: 'conv_target',
    }, harness.context));
    assert.deepEqual(linkOutput, {
      queued: true,
      outbox_id: 'out_msg_1',
      kind: 'text',
      conversation_id: 'conv_target',
      send_type: 'link',
    });
    assert.deepEqual(harness.enqueued[0], {
      accountId: ACCOUNT_ID,
      conversationId: 'conv_target',
      kind: 'text',
      content: '[链接] 示例标题 https://example.com/a?b=1',
      source: 'api',
      priority: 5,
      humanDelay: true,
      meta: {
        agent: { runId: 'run_message', sessionId: 'session_message', tool: 'wx_send_link' },
        nativeSend: {
          action: 'link',
          url: 'https://example.com/a?b=1',
          title: '示例标题',
          description: '链接说明',
          thumbnailUrl: 'https://img.example/t.png',
        },
      },
    });

    const minimalLink = parseOutput(await link.execute({
      url: 'http://example.com',
      title: 'T',
    }, harness.context));
    assert.equal(minimalLink.conversation_id, CURRENT_CONVERSATION);
    assert.equal(harness.enqueued[1]!.conversationId, CURRENT_CONVERSATION);
    assert.equal(harness.enqueued[1]!.content, '[链接] T http://example.com');
    assert.deepEqual(harness.enqueued[1]!.meta?.nativeSend, {
      action: 'link',
      url: 'http://example.com',
      title: 'T',
    });

    const beforeInvalid = harness.enqueued.length;
    await assert.rejects(() => link.execute({ url: 'ftp://example.com/x', title: 'T' }, harness.context), /http\/https/);
    await assert.rejects(() => link.execute({ url: 'javascript:alert(1)', title: 'T' }, harness.context), /http\/https/);
    await assert.rejects(() => link.execute({ url: 'not a url', title: 'T' }, harness.context), /http\/https/);
    await assert.rejects(() => link.execute({ url: 'https://example.com' }, harness.context), /缺少参数 title/);
    await assert.rejects(() => link.execute({ url: 'https://example.com', title: '   ' }, harness.context), /title 不能为空/);
    await assert.rejects(() => link.execute({ url: 'https://example.com', title: 123 }, harness.context), /title 必须是字符串/);
    await assert.rejects(() => link.execute({
      url: 'https://example.com',
      title: 'T',
      conversation_id: '  ',
    }, harness.context), /conversation_id 不能为空/);
    await assert.rejects(() => link.execute({
      url: 'https://example.com',
      title: 'T',
      description: 42,
    }, harness.context), /description 必须是字符串/);
    assert.equal(harness.enqueued.length, beforeInvalid);

    const emptyConversationContext = { ...harness.context, conversationId: '   ' };
    await assert.rejects(() => link.execute({ url: 'https://example.com', title: 'T' }, emptyConversationContext), /conversation_id 不能为空/);

    const contactCard = tool(harness, 'wx_send_contact_card');
    const cardOutput = parseOutput(await contactCard.execute({ contact_id: ' wxid_card ' }, harness.context));
    assert.equal(cardOutput.send_type, 'contact-card');
    assert.equal(cardOutput.conversation_id, CURRENT_CONVERSATION);
    assert.equal(cardOutput.kind, 'text');
    assertCommonEnqueue(harness.enqueued.at(-1)!, 'wx_send_contact_card');
    assert.equal(harness.enqueued.at(-1)!.content, '[名片] wxid_card');
    assert.deepEqual(harness.enqueued.at(-1)!.meta?.nativeSend, {
      action: 'contact-card',
      contactId: 'wxid_card',
    });
    await assert.rejects(() => contactCard.execute({}, harness.context), /缺少参数 contact_id/);
    await assert.rejects(() => contactCard.execute({ contact_id: '' }, harness.context), /contact_id 不能为空/);

    const pat = tool(harness, 'wx_send_pat');
    const patOutput = parseOutput(await pat.execute({
      user_id: 'wxid_pat',
      message_id: 'ext_pat_msg',
      conversation_id: 'conv_pat',
    }, harness.context));
    assert.equal(patOutput.send_type, 'pat');
    assert.equal(patOutput.conversation_id, 'conv_pat');
    assertCommonEnqueue(harness.enqueued.at(-1)!, 'wx_send_pat');
    assert.equal(harness.enqueued.at(-1)!.content, '[拍一拍] wxid_pat');
    assert.deepEqual(harness.enqueued.at(-1)!.meta?.nativeSend, {
      action: 'pat',
      userId: 'wxid_pat',
      messageId: 'ext_pat_msg',
    });
    await pat.execute({ user_id: 'wxid_pat' }, harness.context);
    assert.deepEqual(harness.enqueued.at(-1)!.meta?.nativeSend, { action: 'pat', userId: 'wxid_pat' });
    await assert.rejects(() => pat.execute({}, harness.context), /缺少参数 user_id/);
    await assert.rejects(() => pat.execute({ user_id: 'wxid_pat', message_id: 7 }, harness.context), /message_id 必须是字符串/);
  } finally {
    harness.close();
  }
});

test('Agent 消息工具：音乐卡片仅输出有值字段，music_video 与视频 ID 成对校验', async () => {
  const harness = createHarness();
  try {
    const music = tool(harness, 'wx_send_music');
    const full = parseOutput(await music.execute({
      url: 'https://music.example/song?id=1',
      title: '歌曲',
      singer: '歌手',
      album: '专辑',
      audio_url: 'https://audio.example/a.mp3',
      cover_url: 'https://img.example/c.jpg',
      lyric: '歌词',
      app_id: 'wxmusicapp',
      music_video: true,
      video_object_id: 'obj_1',
      video_nonce_id: 'nonce_1',
      conversation_id: 'conv_music',
    }, harness.context));
    assert.deepEqual(full, {
      queued: true,
      outbox_id: 'out_msg_1',
      kind: 'text',
      conversation_id: 'conv_music',
      send_type: 'music',
    });
    assert.equal(harness.enqueued[0]!.content, '[音乐] 歌曲 https://music.example/song?id=1');
    assert.deepEqual(harness.enqueued[0]!.meta?.nativeSend, {
      action: 'music',
      url: 'https://music.example/song?id=1',
      title: '歌曲',
      singer: '歌手',
      album: '专辑',
      audioUrl: 'https://audio.example/a.mp3',
      coverUrl: 'https://img.example/c.jpg',
      lyric: '歌词',
      appId: 'wxmusicapp',
      musicVideo: true,
      videoObjectId: 'obj_1',
      videoNonceId: 'nonce_1',
    });
    for (const entry of harness.enqueued) assertCommonEnqueue(entry, 'wx_send_music');
    assert.equal((harness.enqueued[0]!.meta?.agent as Record<string, unknown>).tool, 'wx_send_music');

    await music.execute({ url: 'https://music.example/2', title: '曲' }, harness.context);
    assert.deepEqual(harness.enqueued.at(-1)!.meta?.nativeSend, {
      action: 'music',
      url: 'https://music.example/2',
      title: '曲',
    });

    await music.execute({
      url: 'https://music.example/3',
      title: '视频曲',
      video_object_id: 'obj_2',
      video_nonce_id: 'nonce_2',
    }, harness.context);
    assert.deepEqual(harness.enqueued.at(-1)!.meta?.nativeSend, {
      action: 'music',
      url: 'https://music.example/3',
      title: '视频曲',
      musicVideo: true,
      videoObjectId: 'obj_2',
      videoNonceId: 'nonce_2',
    });

    const beforeInvalid = harness.enqueued.length;
    await assert.rejects(() => music.execute({
      url: 'https://music.example/x',
      title: 'x',
      music_video: true,
      video_object_id: 'obj_only',
    }, harness.context), /video_object_id 与 video_nonce_id/);
    await assert.rejects(() => music.execute({
      url: 'https://music.example/x',
      title: 'x',
      video_nonce_id: 'nonce_only',
    }, harness.context), /video_object_id 与 video_nonce_id/);
    await assert.rejects(() => music.execute({
      url: 'https://music.example/x',
      title: 'x',
      music_video: true,
    }, harness.context), /video_object_id 与 video_nonce_id/);
    await assert.rejects(() => music.execute({
      url: 'https://music.example/x',
      title: 'x',
      music_video: 'yes',
    }, harness.context), /布尔值/);
    await assert.rejects(() => music.execute({ url: 'https://music.example/x' }, harness.context), /缺少参数 title/);
    assert.equal(harness.enqueued.length, beforeInvalid);
  } finally {
    harness.close();
  }
});

test('Agent 消息工具：位置范围/坐标系校验与群笔记二选一规则', async () => {
  const harness = createHarness();
  try {
    const location = tool(harness, 'wx_send_location');
    const defaultLocation = parseOutput(await location.execute({
      latitude: 31.23,
      longitude: 121.47,
      title: '上海',
    }, harness.context));
    assert.equal(defaultLocation.send_type, 'location');
    assertCommonEnqueue(harness.enqueued.at(-1)!, 'wx_send_location');
    assert.equal(harness.enqueued.at(-1)!.content, '[位置] 上海 31.23,121.47');
    assert.deepEqual(harness.enqueued.at(-1)!.meta?.nativeSend, {
      action: 'location',
      latitude: 31.23,
      longitude: 121.47,
      title: '上海',
      coordinateSystem: 'wgs84',
    });
    await location.execute({
      latitude: -90,
      longitude: 180,
      title: '边界',
      address: '某地址',
      coordinate_system: 'gcj02',
      conversation_id: 'conv_location',
    }, harness.context);
    assert.deepEqual(harness.enqueued.at(-1)!.meta?.nativeSend, {
      action: 'location',
      latitude: -90,
      longitude: 180,
      title: '边界',
      address: '某地址',
      coordinateSystem: 'gcj02',
    });
    assertCommonEnqueue(harness.enqueued.at(-1)!, 'wx_send_location');
    const beforeInvalid = harness.enqueued.length;
    await assert.rejects(() => location.execute({ latitude: 90.1, longitude: 0, title: 'x' }, harness.context), /latitude/);
    await assert.rejects(() => location.execute({ latitude: 0, longitude: -180.1, title: 'x' }, harness.context), /longitude/);
    await assert.rejects(() => location.execute({ latitude: '31', longitude: 121, title: 'x' }, harness.context), /必须是数字/);
    await assert.rejects(() => location.execute({ latitude: true, longitude: 121, title: 'x' }, harness.context), /必须是数字/);
    await assert.rejects(() => location.execute({ latitude: 31, longitude: 121 }, harness.context), /缺少参数 title/);
    await assert.rejects(() => location.execute({
      latitude: 31,
      longitude: 121,
      title: 'x',
      coordinate_system: 'bd09',
    }, harness.context), /coordinate_system/);
    assert.equal(harness.enqueued.length, beforeInvalid);

    const groupNote = tool(harness, 'wx_send_group_note');
    const created = parseOutput(await groupNote.execute({
      text: '笔记正文',
      title: '笔记标题',
      format: 'markdown',
      extra: 'extra-data',
      conversation_id: 'conv_note',
    }, harness.context));
    assert.equal(created.send_type, 'group-note');
    assert.equal(created.conversation_id, 'conv_note');
    assertCommonEnqueue(harness.enqueued.at(-1)!, 'wx_send_group_note');
    assert.equal(harness.enqueued.at(-1)!.content, '[群笔记] 笔记标题');
    assert.deepEqual(harness.enqueued.at(-1)!.meta?.nativeSend, {
      action: 'group-note',
      text: '笔记正文',
      title: '笔记标题',
      format: 'markdown',
      extra: 'extra-data',
    });

    await groupNote.execute({ text: '加入笔记', join_message_id: 'msg_note_join' }, harness.context);
    assertCommonEnqueue(harness.enqueued.at(-1)!, 'wx_send_group_note');
    assert.equal(harness.enqueued.at(-1)!.content, '[群笔记] msg_note_join');
    assert.deepEqual(harness.enqueued.at(-1)!.meta?.nativeSend, {
      action: 'group-note',
      text: '加入笔记',
      joinMessageId: 'msg_note_join',
    });

    const beforeNoteInvalid = harness.enqueued.length;
    await assert.rejects(() => groupNote.execute({ text: 'x' }, harness.context), /必须且只能提供一个/);
    await assert.rejects(() => groupNote.execute({
      text: 'x',
      title: 'T',
      join_message_id: 'J',
    }, harness.context), /必须且只能提供一个/);
    await assert.rejects(() => groupNote.execute({
      text: 'x',
      join_message_id: 'J',
      format: 'markdown',
    }, harness.context), /不接受 format 或 extra/);
    await assert.rejects(() => groupNote.execute({
      text: 'x',
      join_message_id: 'J',
      extra: 'e',
    }, harness.context), /不接受 format 或 extra/);
    await assert.rejects(() => groupNote.execute({
      text: 'x',
      join_message_id: 'J',
      extra: '',
    }, harness.context), /不接受 format 或 extra/);
    await assert.rejects(() => groupNote.execute({ title: 'T' }, harness.context), /缺少参数 text/);
    await assert.rejects(() => groupNote.execute({ text: 'x', title: 'T', format: 5 }, harness.context), /format 必须是字符串/);
    assert.equal(harness.enqueued.length, beforeNoteInvalid);
  } finally {
    harness.close();
  }
});

test('Agent 消息工具：forward 本地解析、去重保序、单源会话限制与 outbox meta', async () => {
  const harness = createHarness();
  try {
    harness.addMessage({ id: 'msg_1', externalId: 'ext_1', conversationId: 'conv_src' });
    harness.addMessage({ id: 'msg_2', externalId: 'ext_2', conversationId: 'conv_src' });
    harness.addMessage({ id: 'msg_other_conv', externalId: 'ext_other', conversationId: 'conv_other' });
    harness.addMessage({ id: 'msg_foreign', externalId: 'ext_foreign', accountId: 'acc_other' });
    harness.addMessage({ id: 'msg_no_ext', externalId: null });
    harness.addMessage({ id: 'msg_blank_ext', externalId: '   ' });

    const forward = tool(harness, 'wx_forward_message');
    const combined = parseOutput(await forward.execute({
      message_ids: ['msg_1', 'msg_2', 'msg_1'],
      conversation_id: 'conv_target',
      mode: 'combine',
      title: '合并标题',
      note: '备注',
    }, harness.context));
    assert.deepEqual(combined, {
      queued: true,
      outbox_id: 'out_msg_1',
      conversation_id: 'conv_target',
      mode: 'combine',
      message_count: 2,
      from_chat: 'conv_src',
    });
    assert.deepEqual(harness.enqueued[0], {
      accountId: ACCOUNT_ID,
      conversationId: 'conv_target',
      kind: 'text',
      content: '[转发] 2 条消息：备注',
      source: 'api',
      priority: 5,
      humanDelay: true,
      meta: {
        agent: { runId: 'run_message', sessionId: 'session_message', tool: 'wx_forward_message' },
        nativeForward: {
          messageIds: ['ext_1', 'ext_2'],
          fromChat: 'conv_src',
          mode: 'combine',
          title: '合并标题',
          note: '备注',
        },
      },
    });

    const separate = parseOutput(await forward.execute({
      message_ids: ['msg_2'],
    }, harness.context));
    assert.deepEqual(separate, {
      queued: true,
      outbox_id: 'out_msg_2',
      conversation_id: CURRENT_CONVERSATION,
      mode: 'separate',
      message_count: 1,
      from_chat: 'conv_src',
    });
    assert.equal(harness.enqueued[1]!.content, '[转发] 1 条消息');
    assert.deepEqual(harness.enqueued[1]!.meta?.nativeForward, {
      messageIds: ['ext_2'],
      fromChat: 'conv_src',
      mode: 'separate',
    });
    assertCommonEnqueue(harness.enqueued[1]!, 'wx_forward_message');

    const beforeInvalid = harness.enqueued.length;
    await assert.rejects(() => forward.execute({
      message_ids: ['msg_1', 'msg_2'],
      mode: 'separate',
      title: '不允许',
    }, harness.context), /title 仅能与 mode=combine/);
    await assert.rejects(() => forward.execute({
      message_ids: ['msg_1'],
      title: '默认 separate 不允许标题',
    }, harness.context), /title 仅能与 mode=combine/);
    await assert.rejects(() => forward.execute({
      message_ids: ['msg_1', 'msg_other_conv'],
    }, harness.context), /同一会话/);
    await assert.rejects(() => forward.execute({ message_ids: ['missing'] }, harness.context), /消息不存在/);
    await assert.rejects(() => forward.execute({ message_ids: ['msg_foreign'] }, harness.context), /不属于当前账号/);
    await assert.rejects(() => forward.execute({ message_ids: ['msg_no_ext'] }, harness.context), /缺少外部消息 ID/);
    await assert.rejects(() => forward.execute({ message_ids: ['msg_blank_ext'] }, harness.context), /缺少外部消息 ID/);
    await assert.rejects(() => forward.execute({ message_ids: [] }, harness.context), /1–100/);
    await assert.rejects(() => forward.execute({
      message_ids: Array.from({ length: 101 }, (_, index) => `m${index}`),
    }, harness.context), /1–100/);
    await assert.rejects(() => forward.execute({ message_ids: 'msg_1' }, harness.context), /必须是字符串数组/);
    await assert.rejects(() => forward.execute({ message_ids: ['msg_1', 2] }, harness.context), /message_ids\[1\] 必须是字符串/);
    await assert.rejects(() => forward.execute({ message_ids: ['msg_1'], mode: 'merge' }, harness.context), /separate/);
    await assert.rejects(() => forward.execute({
      message_ids: ['msg_1'],
      conversation_id: '  ',
    }, harness.context), /conversation_id 不能为空/);
    assert.equal(harness.enqueued.length, beforeInvalid);
  } finally {
    harness.close();
  }
});

test('Agent 消息工具：download_messages dry_run 脱敏、不落盘，payload 与 from_chat 校验正确', async () => {
  const harness = createHarness();
  try {
    harness.addMessage({ id: 'msg_1', externalId: 'ext_1', conversationId: 'conv_src' });
    harness.addMessage({ id: 'msg_2', externalId: 'ext_2', conversationId: 'conv_src' });
    harness.addMessage({ id: 'msg_3', externalId: 'ext_3', conversationId: 'conv_other' });
    harness.addMessage({ id: 'msg_foreign', externalId: 'ext_foreign', accountId: 'acc_other' });
    harness.addMessage({ id: 'msg_no_ext', externalId: null, conversationId: 'conv_src' });

    const zipBytes = Buffer.from('zipbytes');
    const fileBytes = Buffer.from('hello');
    const rawResult = {
      items: [{ id: 'ext_1', state: 'ready' }],
      media: {
        contentBase64: zipBytes.toString('base64'),
        contentType: 'application/zip',
        filename: 'messages.zip',
      },
      files: [{ name: 'a.txt', contentBase64: fileBytes.toString('base64'), size: fileBytes.length }],
    };
    harness.setSocialResponder(() => rawResult);

    const download = tool(harness, 'wx_download_messages');
    const dry = parseOutput(await download.execute({
      message_ids: ['msg_1', 'msg_2'],
      format: 'zip',
      standard: true,
      cached_only: true,
      dry_run: true,
      wait: 30,
    }, harness.context));
    assert.deepEqual(harness.socialCalls[0], {
      accountId: ACCOUNT_ID,
      domain: 'native/messages',
      action: 'download',
      payload: {
        messageIds: ['ext_1', 'ext_2'],
        fromChat: 'conv_src',
        format: 'zip',
        standard: true,
        cachedOnly: true,
        dryRun: true,
        wait: 30,
      },
    });
    assert.equal(dry.dry_run, true);
    assert.deepEqual(dry.items, [{ id: 'ext_1', state: 'ready' }]);
    assert.equal('contentBase64' in (dry.media as Record<string, unknown>), false);
    assert.equal((dry.media as Record<string, unknown>).content_bytes, zipBytes.length);
    const dryFiles = dry.files as Array<Record<string, unknown>>;
    assert.equal('contentBase64' in dryFiles[0]!, false);
    assert.equal(dryFiles[0]!.content_bytes, fileBytes.length);
    const serialized = JSON.stringify(dry);
    assert.equal(serialized.includes('contentBase64'), false);
    assert.equal(serialized.includes(zipBytes.toString('base64')), false);
    assert.deepEqual(readdirSync(harness.workspace), []);

    harness.setSocialResponder(() => ({ ok: true }));
    const explicitFromChat = parseOutput(await download.execute({
      message_ids: ['msg_3'],
      from_chat: 'conv_other',
      dry_run: true,
    }, harness.context));
    assert.equal(explicitFromChat.dry_run, true);
    assert.deepEqual(harness.socialCalls.at(-1)!.payload, {
      messageIds: ['ext_3'],
      fromChat: 'conv_other',
      format: 'zip',
      dryRun: true,
    });

    const callsBeforeInvalid = harness.socialCalls.length;
    await assert.rejects(() => download.execute({
      message_ids: ['msg_1'],
      from_chat: 'conv_other',
    }, harness.context), /from_chat/);
    await assert.rejects(() => download.execute({
      message_ids: ['msg_1', 'msg_3'],
    }, harness.context), /不同会话/);
    await assert.rejects(() => download.execute({ message_ids: ['missing'] }, harness.context), /消息不存在/);
    await assert.rejects(() => download.execute({ message_ids: ['msg_foreign'] }, harness.context), /不属于当前账号/);
    await assert.rejects(() => download.execute({ message_ids: ['msg_no_ext'] }, harness.context), /缺少外部消息 ID/);
    await assert.rejects(() => download.execute({ message_ids: [], dry_run: true }, harness.context), /1–100/);
    await assert.rejects(() => download.execute({ message_ids: ['msg_1'], format: 'rar' }, harness.context), /format/);
    await assert.rejects(() => download.execute({ message_ids: ['msg_1'], wait: 301 }, harness.context), /0–300/);
    await assert.rejects(() => download.execute({ message_ids: ['msg_1'], wait: -1 }, harness.context), /0–300/);
    await assert.rejects(() => download.execute({ message_ids: ['msg_1'], wait: 1.5 }, harness.context), /整数/);
    await assert.rejects(() => download.execute({ message_ids: ['msg_1'], standard: 'yes' }, harness.context), /布尔值/);
    await assert.rejects(() => download.execute({ message_ids: ['msg_1'], cached_only: 1 }, harness.context), /布尔值/);
    await assert.rejects(() => download.execute({
      message_ids: ['msg_1'],
      from_chat: '   ',
    }, harness.context), /from_chat 不能为空/);
    assert.equal(harness.socialCalls.length, callsBeforeInvalid);
    assert.deepEqual(readdirSync(harness.workspace), []);
  } finally {
    harness.close();
  }
});

test('Agent 消息工具：download_messages zip/dir 落盘、路径清洗与大小/穿越校验', async () => {
  const harness = createHarness();
  try {
    harness.addMessage({ id: 'msg_1', externalId: 'ext_1', conversationId: 'conv_src' });
    harness.addMessage({ id: 'msg_2', externalId: 'ext_2', conversationId: 'conv_src' });
    const download = tool(harness, 'wx_download_messages');
    const zipBytes = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('messages-zip')]);

    harness.setSocialResponder(() => ({
      media: {
        contentBase64: zipBytes.toString('base64'),
        contentType: 'application/zip',
        filename: 'messages.zip',
      },
      result: { ok: true },
    }));
    const zip = parseOutput(await download.execute({
      message_ids: ['msg_1', 'msg_2'],
      from_chat: 'conv_src',
    }, harness.context));
    assert.match(String(zip.saved_path), /^inbox\/messages-\d+-[0-9a-f]{6}\.zip$/);
    assert.deepEqual(zip.saved_paths, [zip.saved_path]);
    assert.equal(zip.format, 'zip');
    assert.equal(zip.content_type, 'application/zip');
    assert.equal(zip.size, zipBytes.length);
    assert.equal(zip.total_size, zipBytes.length);
    assert.deepEqual(zip.files, [{
      name: 'messages.zip',
      saved_path: zip.saved_path,
      size: zipBytes.length,
    }]);
    assert.deepEqual(
      readFileSync(path.join(harness.workspace, String(zip.saved_path))),
      zipBytes,
    );
    assert.deepEqual(harness.socialCalls.at(-1)!.payload, {
      messageIds: ['ext_1', 'ext_2'],
      fromChat: 'conv_src',
      format: 'zip',
    });

    const fileA = Buffer.from('file-a');
    const fileB = Buffer.from('file-bb');
    harness.setSocialResponder(() => ({
      files: [
        { name: 'nested/one.png', contentBase64: fileA.toString('base64') },
        { name: 'two?.txt', contentBase64: fileB.toString('base64') },
      ],
    }));
    const dir = parseOutput(await download.execute({
      message_ids: ['msg_1'],
      format: 'dir',
      cached_only: false,
    }, harness.context));
    assert.match(String(dir.saved_path), /^inbox\/messages-\d+-[0-9a-f]{6}$/);
    assert.equal(dir.format, 'dir');
    const dirFiles = dir.files as Array<Record<string, unknown>>;
    assert.equal(dirFiles.length, 2);
    assert.equal(dirFiles[0]!.name, 'nested/one.png');
    assert.equal(dirFiles[0]!.saved_path, `${dir.saved_path}/nested/one.png`);
    assert.equal(dirFiles[0]!.size, fileA.length);
    assert.equal(dirFiles[1]!.name, 'two?.txt');
    assert.equal(dirFiles[1]!.saved_path, `${dir.saved_path}/two_.txt`);
    assert.equal(dirFiles[1]!.size, fileB.length);
    assert.deepEqual(dir.saved_paths, [dirFiles[0]!.saved_path, dirFiles[1]!.saved_path]);
    assert.equal(dir.total_size, fileA.length + fileB.length);
    assert.deepEqual(
      readFileSync(path.join(harness.workspace, String(dirFiles[0]!.saved_path))),
      fileA,
    );
    assert.deepEqual(
      readFileSync(path.join(harness.workspace, String(dirFiles[1]!.saved_path))),
      fileB,
    );
    assert.deepEqual(harness.socialCalls.at(-1)!.payload, {
      messageIds: ['ext_1'],
      fromChat: 'conv_src',
      format: 'dir',
      cachedOnly: false,
    });

    for (const badName of ['../escape.txt', '/tmp/escape.txt', 'nested/../../escape.txt', 'nested//empty.png', '.']) {
      harness.setSocialResponder(() => ({
        files: [{ name: badName, contentBase64: Buffer.from('x').toString('base64') }],
      }));
      await assert.rejects(
        () => download.execute({ message_ids: ['msg_1'], format: 'dir' }, harness.context),
        /不能是绝对路径|路径非法/,
      );
    }
    assert.equal(existsSync(path.join(harness.workspace, 'escape.txt')), false);
    assert.equal(existsSync(path.resolve(harness.workspace, '..', 'escape.txt')), false);

    harness.setSocialResponder(() => ({
      files: [
        { name: 'a b.txt', contentBase64: Buffer.from('1').toString('base64') },
        { name: 'a?b.txt', contentBase64: Buffer.from('2').toString('base64') },
      ],
    }));
    await assert.rejects(
      () => download.execute({ message_ids: ['msg_1'], format: 'dir' }, harness.context),
      /保存路径重复/,
    );

    harness.setSocialResponder(() => ({}));
    await assert.rejects(
      () => download.execute({ message_ids: ['msg_1'], format: 'zip' }, harness.context),
      /缺少 media/,
    );
    harness.setSocialResponder(() => ({ files: [] }));
    await assert.rejects(
      () => download.execute({ message_ids: ['msg_1'], format: 'dir' }, harness.context),
      /缺少可保存的文件/,
    );
  } finally {
    harness.close();
  }
});

test('Agent 消息工具：download_messages 严格执行 mediaMaxBytes 上限', async () => {
  const harness = createHarness({ mediaMaxBytes: 8 });
  try {
    harness.addMessage({ id: 'msg_1', externalId: 'ext_1', conversationId: 'conv_src' });
    const download = tool(harness, 'wx_download_messages');
    const oversized = Buffer.alloc(9, 0x61);
    harness.setSocialResponder(() => ({
      media: {
        contentBase64: oversized.toString('base64'),
        contentType: 'application/zip',
      },
    }));
    await assert.rejects(
      () => download.execute({ message_ids: ['msg_1'] }, harness.context),
      /超过上限 8 字节/,
    );
    assert.equal(readdirSync(harness.workspace).length, 0);

    harness.setSocialResponder(() => ({
      files: [{ name: 'big.bin', contentBase64: oversized.toString('base64') }],
    }));
    await assert.rejects(
      () => download.execute({ message_ids: ['msg_1'], format: 'dir' }, harness.context),
      /超过大小上限 8 字节/,
    );
  } finally {
    harness.close();
  }
});

test('Agent 消息工具：manage_messages 8 个 action 的 payload 映射与参数校验', async () => {
  const harness = createHarness();
  try {
    const manage = tool(harness, 'wx_manage_messages');
    let response: Record<string, unknown> = { ok: true, marker: 1 };
    harness.setSocialResponder(() => response);

    const cases: Array<{ args: JsonObject; payload: Record<string, unknown> }> = [
      { args: { action: 'sync' }, payload: {} },
      { args: { action: 'sends-get', send_id: 'send_1' }, payload: { id: 'send_1' } },
      {
        args: { action: 'sends-cancel', send_id: 'send_1', idempotency_key: 'idem_cancel' },
        payload: { id: 'send_1', idempotencyKey: 'idem_cancel' },
      },
      {
        args: { action: 'sends-lookup', idempotency_key: 'idem_lookup' },
        payload: { idempotencyKey: 'idem_lookup' },
      },
      {
        args: {
          action: 'red-packet-show',
          message_id: 'msg_rp',
          detail: true,
          offset: 20,
          before_timestamp: '1700000000000',
          limit: 50,
        },
        payload: {
          id: 'msg_rp',
          detail: true,
          offset: 20,
          beforeTimestamp: '1700000000000',
          limit: 50,
        },
      },
      { args: { action: 'red-packet-show', message_id: 'msg_rp' }, payload: { id: 'msg_rp' } },
      {
        args: { action: 'red-packet-open', message_id: 'msg_rp', idempotency_key: 'idem_open' },
        payload: { id: 'msg_rp', idempotencyKey: 'idem_open' },
      },
      { args: { action: 'red-packet-open', message_id: 'msg_rp' }, payload: { id: 'msg_rp' } },
      {
        args: { action: 'transfer-accept', message_id: 'msg_tr', idempotency_key: 'idem_accept' },
        payload: { id: 'msg_tr', idempotencyKey: 'idem_accept' },
      },
      { args: { action: 'transfer-refuse', message_id: 'msg_tr' }, payload: { id: 'msg_tr' } },
    ];
    for (const [index, entry] of cases.entries()) {
      response = { ok: true, index };
      const output = parseOutput(await manage.execute(entry.args, harness.context));
      assert.deepEqual(output, { ok: true, index }, `output for ${String(entry.args.action)}`);
      assert.deepEqual(harness.socialCalls.at(-1), {
        accountId: ACCOUNT_ID,
        domain: 'native/messages',
        action: entry.args.action,
        payload: entry.payload,
      });
    }

    const callsBeforeInvalid = harness.socialCalls.length;
    await assert.rejects(() => manage.execute({ action: 'sends-get' }, harness.context), /缺少参数 send_id/);
    await assert.rejects(() => manage.execute({ action: 'sends-cancel' }, harness.context), /缺少参数 send_id/);
    await assert.rejects(() => manage.execute({ action: 'sends-lookup' }, harness.context), /缺少参数 idempotency_key/);
    await assert.rejects(() => manage.execute({ action: 'red-packet-show' }, harness.context), /缺少参数 message_id/);
    await assert.rejects(() => manage.execute({ action: 'red-packet-open' }, harness.context), /缺少参数 message_id/);
    await assert.rejects(() => manage.execute({ action: 'transfer-accept' }, harness.context), /缺少参数 message_id/);
    await assert.rejects(() => manage.execute({ action: 'transfer-refuse' }, harness.context), /缺少参数 message_id/);
    await assert.rejects(() => manage.execute({ action: 'unknown' }, harness.context), /action 不受支持/);
    await assert.rejects(() => manage.execute({}, harness.context), /缺少参数 action/);
    await assert.rejects(() => manage.execute({ action: 'sync', limit: 0 }, harness.context), /1–50/);
    await assert.rejects(() => manage.execute({ action: 'sync', limit: 51 }, harness.context), /1–50/);
    await assert.rejects(() => manage.execute({ action: 'sync', limit: 1.5 }, harness.context), /整数/);
    await assert.rejects(() => manage.execute({ action: 'sync', offset: -1 }, harness.context), /0–1000000/);
    await assert.rejects(() => manage.execute({ action: 'sync', detail: 'yes' }, harness.context), /布尔值/);
    await assert.rejects(() => manage.execute({ action: 'sync', before_timestamp: 123 }, harness.context), /before_timestamp 必须是字符串/);
    await assert.rejects(() => manage.execute({
      action: 'red-packet-open',
      message_id: 'msg_rp',
      idempotency_key: '   ',
    }, harness.context), /idempotency_key 不能为空/);
    assert.equal(harness.socialCalls.length, callsBeforeInvalid);
  } finally {
    harness.close();
  }
});

test('Agent 消息工具：miniprogram appid 校验与未解包/解包两种落盘模式', async () => {
  const harness = createHarness();
  try {
    const download = tool(harness, 'wx_download_miniprogram');
    for (const badAppId of [
      '',
      'wx123',
      `wx${'0'.repeat(15)}`,
      `wx${'0'.repeat(17)}`,
      `WX${'0'.repeat(16)}`,
      `wx${'A'.repeat(16)}`,
      `wx${'g'.repeat(16)}`,
    ]) {
      await assert.rejects(
        () => download.execute(badAppId ? { app_id: badAppId } : {}, harness.context),
        /app_id/,
      );
    }
    assert.equal(harness.socialCalls.length, 0);

    const packageBytes = Buffer.from('fake-wxapkg-package');
    harness.setSocialResponder(() => ({
      media: {
        contentBase64: packageBytes.toString('base64'),
        contentType: 'application/octet-stream',
        filename: 'package.wxapkg',
      },
    }));
    const packed = parseOutput(await download.execute({ app_id: APP_ID }, harness.context));
    assert.deepEqual(harness.socialCalls[0], {
      accountId: ACCOUNT_ID,
      domain: 'native/miniprogram',
      action: 'fetch',
      payload: { appId: APP_ID, unpack: false },
    });
    assert.match(String(packed.saved_path), /^inbox\/miniprogram-\d+-[0-9a-f]{6}\.wxapkg$/);
    assert.equal(packed.content_type, 'application/octet-stream');
    assert.equal(packed.size, packageBytes.length);
    assert.equal('saved_paths' in packed, false);
    assert.deepEqual(
      readFileSync(path.join(harness.workspace, String(packed.saved_path))),
      packageBytes,
    );

    const appJson = Buffer.from('{"pages":["pages/index"]}');
    const indexJs = Buffer.from('Page({})');
    const oddName = Buffer.from('odd');
    harness.setSocialResponder(() => ({
      files: [
        { name: 'app.json', contentBase64: appJson.toString('base64') },
        { name: 'pages/index.js', contentBase64: indexJs.toString('base64') },
        { name: 'bad name?.json', contentBase64: oddName.toString('base64') },
      ],
    }));
    const unpacked = parseOutput(await download.execute({ app_id: APP_ID, unpack: true }, harness.context));
    assert.deepEqual(harness.socialCalls.at(-1)!.payload, { appId: APP_ID, unpack: true });
    assert.match(String(unpacked.saved_path), /^inbox\/miniprogram-wx0123456789abcdef-\d+-[0-9a-f]{6}$/);
    const unpackedFiles = unpacked.files as Array<Record<string, unknown>>;
    assert.equal(unpackedFiles.length, 3);
    assert.equal(unpackedFiles[0]!.name, 'app.json');
    assert.equal(unpackedFiles[0]!.saved_path, `${unpacked.saved_path}/app.json`);
    assert.equal(unpackedFiles[1]!.name, 'pages/index.js');
    assert.equal(unpackedFiles[1]!.saved_path, `${unpacked.saved_path}/pages/index.js`);
    assert.equal(unpackedFiles[2]!.name, 'bad name?.json');
    assert.equal(unpackedFiles[2]!.saved_path, `${unpacked.saved_path}/bad_name_.json`);
    assert.deepEqual(unpacked.saved_paths, unpackedFiles.map((file) => file.saved_path));
    assert.equal(unpacked.total_size, appJson.length + indexJs.length + oddName.length);
    assert.deepEqual(
      readFileSync(path.join(harness.workspace, String(unpackedFiles[0]!.saved_path))),
      appJson,
    );
    assert.deepEqual(
      readFileSync(path.join(harness.workspace, String(unpackedFiles[1]!.saved_path))),
      indexJs,
    );
    assert.deepEqual(
      readFileSync(path.join(harness.workspace, String(unpackedFiles[2]!.saved_path))),
      oddName,
    );

    harness.setSocialResponder(() => ({
      files: [{ name: '../escape.txt', contentBase64: Buffer.from('x').toString('base64') }],
    }));
    await assert.rejects(
      () => download.execute({ app_id: APP_ID, unpack: true }, harness.context),
      /路径非法/,
    );
    assert.equal(existsSync(path.join(harness.workspace, 'escape.txt')), false);
    assert.equal(existsSync(path.resolve(harness.workspace, '..', 'escape.txt')), false);

    const callsBeforeInvalid = harness.socialCalls.length;
    await assert.rejects(() => download.execute({ app_id: APP_ID, unpack: 'yes' }, harness.context), /布尔值/);
    assert.equal(harness.socialCalls.length, callsBeforeInvalid);
  } finally {
    harness.close();
  }
});

test('Agent 消息工具：miniprogram 单包超过 mediaMaxBytes 拒绝写入', async () => {
  const harness = createHarness({ mediaMaxBytes: 8 });
  try {
    const download = tool(harness, 'wx_download_miniprogram');
    harness.setSocialResponder(() => ({
      media: {
        contentBase64: Buffer.alloc(9, 0x62).toString('base64'),
        contentType: 'application/octet-stream',
      },
    }));
    await assert.rejects(
      () => download.execute({ app_id: APP_ID }, harness.context),
      /超过上限 8 字节/,
    );
    assert.equal(readdirSync(harness.workspace).length, 0);
  } finally {
    harness.close();
  }
});
