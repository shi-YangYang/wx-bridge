import type { AgentToolDefinition } from './types.js';
import { createDshTools } from './dsh-tools.js';
import { createWxTools, type WxToolDeps } from './wx-tools.js';
import { createWxAssetTools } from './wx-asset-tools.js';
import { createWxMessageTools } from './wx-message-tools.js';
import { createWxChatTools } from './wx-chat-tools.js';
import { createWxProfileTools } from './wx-profile-tools.js';
import { createWxMaintenanceTools } from './wx-maintenance-tools.js';
import { createWxBatchMediaTools } from './wx-batch-media-tools.js';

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
  'wx_get_avatar',
  'wx_get_sticker_preview',
  'wx_get_prepared_sticker_preview',
  'wx_get_moment_media',
  'wx_download_moments',
  'wx_get_group_qr',
  'wx_get_favorite_media',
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
  'wx_manage_chats',
  'wx_manage_stickers',
  'wx_download_sticker',
  'wx_download_sticker_pack',
  'wx_manage_calls',
  'wx_set_my_avatar',
  'wx_get_moments_cover',
  'wx_set_moments_cover',
  'wx_get_remark_image',
  'wx_download_favorites',
  'wx_manage_favorites',
  'wx_manage_message_downloads',
  'wx_manage_media_jobs',
  'wx_send_media_batch',
];

export const ALL_AGENT_TOOL_NAMES: readonly string[] = [...DEFAULT_AGENT_TOOL_NAMES, 'bash'];

export function buildAgentTools(workspace: string, deps: WxToolDeps): AgentToolDefinition[] {
  return [
    ...createDshTools(workspace),
    ...createWxTools(deps),
    ...createWxAssetTools(deps),
    ...createWxMessageTools(deps),
    ...createWxChatTools(deps),
    ...createWxProfileTools(deps),
    ...createWxMaintenanceTools(deps),
    ...createWxBatchMediaTools(deps),
  ];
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
