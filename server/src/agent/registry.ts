import type { AgentToolDefinition } from './types.js';
import { createDshTools } from './dsh-tools.js';
import { createWxTools, type WxToolDeps } from './wx-tools.js';

export const DEFAULT_AGENT_TOOL_NAMES: readonly string[] = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'web_fetch',
  'wx_send_message',
  'wx_social_capabilities',
  'wx_native_protocol',
  'wx_contacts',
  'wx_contact_labels',
  'wx_friend_requests',
  'wx_moments',
  'wx_groups',
  'wx_list_conversations',
  'wx_get_media',
  'wx_get_messages',
  'wx_get_user_profile',
  'wx_remember',
  'wx_update_profile',
  'wx_send_image',
  'wx_send_file',
  'wx_send_voice',
  'wx_send_video',
  'wx_list_stickers',
  'wx_send_sticker',
  'wx_reply_message',
  'wx_get_chat_info',
  'wx_set_chat_state',
  'wx_get_group_members',
  'wx_recall_message',
];

export const ALL_AGENT_TOOL_NAMES: readonly string[] = [...DEFAULT_AGENT_TOOL_NAMES, 'bash'];

export function buildAgentTools(workspace: string, deps: WxToolDeps): AgentToolDefinition[] {
  return [...createDshTools(workspace), ...createWxTools(deps)];
}

/** 配置为空时使用默认安全集合；`all`/`*` 启用全部（包括 bash）；也支持精确名称。 */
export function selectAgentTools(all: AgentToolDefinition[], configured: string[]): AgentToolDefinition[] {
  if (configured.length === 0) {
    const defaults = new Set(DEFAULT_AGENT_TOOL_NAMES);
    return all.filter((tool) => defaults.has(tool.name));
  }
  const lower = new Set(configured.map((name) => name.trim().toLowerCase()).filter(Boolean));
  if (lower.has('all') || lower.has('*')) return all;
  return all.filter((tool) => lower.has(tool.name));
}
