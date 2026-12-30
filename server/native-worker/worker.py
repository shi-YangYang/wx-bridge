#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wx-bridge Native Worker：按账号隔离的 stdio JSON 行协议适配器。

wx-bridge 原生内核 的 `wx` CLI/daemon 负责真实微信协议；本进程由 Node 核心按账号
spawn，只通过 stdin/stdout 的 JSON 行与核心通信（不再监听任何 HTTP 端口）：

    python3 server/native-worker/worker.py --stdio \\
      --wx-bin /path/to/wx --account wxbridge \\
      --server-url http://127.0.0.1:18990 --token-file /path/to/wx-bridge-native.token \\
      --cursor-file /path/to/cursor

stdin（每行一个 JSON 对象）：
    请求:
        {"id":"req-1","method":"GET"|"POST","path":"/health","body":{...}}
        - id 必须是非空字符串；body 可省略（等价 {}），必须为 JSON 对象。
        - 请求可并发执行，响应通过 id 与请求对应；GET 忽略 body。
        - 畸形 stdin JSON 行只写 stderr 并忽略；非法请求返回 400 JSON 响应，
          未知路径返回 404 {"ok":false,"error":{"code":"unsupported","message":"not found"}}。
    ack（确认带 cursor 的事件已被核心接收）:
        {"type":"ack","eventId":"evt-..."}          # 规范形式
        {"type":"ack","cursor":"123"}               # 兼容：按游标确认
        {"type":"event_ack","id":"evt-..."}         # 兼容别名

stdout（每行一个 JSON，全部 flush；日志只写 stderr，前缀 [wx-bridge-native-worker]）：
    就绪（固定为第一条 stdout 消息）:
        {"type":"ready"}
    请求响应:
        {"type":"response","id":"req-1","status":200,"body":{...}}
    事件:
        {"type":"event","eventId":"evt-...","event":"message"|"social"|"risk"|"status",
         "data":{...},"cursor":"123"}
        - eventId 每条事件都有；cursor 仅 watcher 源事件带游标时出现。
        - data 与改造前事件流的 data 完全一致：
          message=convert_message 事件对象；social={"kind":..., "data":...}；
          status={"online":bool, ...}；risk 保留事件名（当前驱动无生产者）。

游标提交与 ack 语义（at-least-once）：
    - watcher 事件带 cursor 时：写 event 行后，该 watch 线程阻塞等待 ack（默认超时
      30 秒，可用 --event-ack-timeout 配置）。收到 ack 后才原子写 cursor 文件并推进
      内存 committed cursor；随后才继续消费下一条事件。
    - 未收到 ack、等待超时、stdin EOF、SIGTERM 或 stdout 写失败：不推进游标；终止
      当前 wx messages watch 子进程并用旧 committed cursor 重连重放（超时/失败时）；
      EOF/SIGTERM/写失败时取消待确认事件并退出，下次启动从旧游标重放。
    - 无 cursor 的事件（如 status）直接写出，不等待 ack，保持旧行为。
    - 非协议 watcher 事件（不转发给核心）与首次启动的游标初始化保持旧行为。

路由（与旧接口路径/状态码/错误体一致；无 HTTP 鉴权，由 stdio 进程隔离）：
    GET  /health             健康检查 + 账号信息（200 / 503）
    GET  /stickers           已保存表情列表（稳定 ID）
    POST /messages           发送文本/表情/图片/文件/语音/视频（支持引用、@成员）
    POST /media              按需下载消息附件（含 47 表情包原文件）
    POST /avatar             读取头像
    POST /stickers/preview   已保存表情的 PNG 预览
    POST /chats              会话信息与状态（get/read/unread/mute/unmute/pin/unpin）
    POST /group-members      群成员列表
    POST /messages/recall    撤回自己发送的消息
    POST /contacts           联系人/好友/标签动作
    POST /friend-requests    好友申请动作（拒绝/取消为本地清理并明确 remoteApplied=false）
    POST /moments            朋友圈读/互动/发帖/媒体/通知动作
    POST /groups             群组读取/管理/成员/公告/置顶/二维码动作
    POST /native/*           原生扩展协议域（me/favorites/transfers/miniprogram/messages/account-operations）
    旧事件流改为 stdout event 消息；GET /events 不再提供（返回 404）。

退出：stdin EOF 或 SIGTERM/SIGINT 停止 driver/watch 子进程并退出 0。stdout 写失败仅
记录一次 stderr 警告并停止，不刷屏；未确认事件不提交游标。

只依赖 Python 标准库；不保存、不打印 wx API token 或消息内容到文件。
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import queue
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime

from social import SocialActionError, execute_social
from native_protocol import capabilities as native_protocol_capabilities, execute_native

PROTOCOL_VERSION = "1.1"
DRIVER_NAME = "wx-bridge-native"
EVENT_NAMES = ("message", "social", "risk", "status")
POST_PATHS = ("/messages", "/media", "/avatar", "/stickers/preview", "/chats", "/group-members", "/messages/recall")
DEFAULT_EVENT_ACK_TIMEOUT = 30.0
SOCIAL_CAPABILITIES = {
    "contacts": True,
    "contactLabels": True,
    "friendRequests": True,
    "moments": True,
    "groups": True,
    "events": [
        "friend_request.updated", "contact.updated", "contacts.labels.updated",
        "group.updated", "moment_feed.updated", "moment_notice.committed",
        "moment_notice.removed", "moment_notice.read",
    ],
}
SOCIAL_EVENT_KINDS = set(SOCIAL_CAPABILITIES["events"])
SOCIAL_PATHS = ("/contacts", "/contact-labels", "/friend-requests", "/moments", "/groups")
NATIVE_PATHS = (
    "/native/me", "/native/favorites", "/native/transfers", "/native/miniprogram",
    "/native/messages", "/native/chats", "/native/stickers", "/native/calls", "/native/media-jobs",
    "/native/account-operations",
)

# wx-bridge 原生内核 message.type -> Native API message.kind
MESSAGE_TYPE_KIND = {
    1: "text",
    3: "image",
    34: "voice",
    43: "video",
    47: "sticker",
    49: "file",
    10000: "system",
    10002: "system",
}


def stderr_log(*parts) -> None:
    print("[wx-bridge-native-worker]", *parts, file=sys.stderr, flush=True)


class NativeWorkerError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class CliFailure(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class EventDeliveryError(Exception):
    """事件未确认（超时/取消/断开/写失败），调用方不得推进游标。"""


class EventAckTimeout(EventDeliveryError):
    """带 cursor 的事件等待核心 ack 超时。"""


class EventHub:
    """驱动线程到 stdio 事件发布器的桥接。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._publisher = None

    def set_publisher(self, publisher) -> None:
        with self._lock:
            self._publisher = publisher

    def publish(self, event: str, data: dict, cursor=None) -> None:
        if event not in EVENT_NAMES:
            raise ValueError("unsupported event: {}".format(event))
        with self._lock:
            publisher = self._publisher
        if publisher is None:
            if cursor:
                raise EventDeliveryError("event publisher is not configured")
            return
        publisher(event, data, cursor)


def parse_json_output(text: str) -> dict:
    """解析 wx --json 的输出；忽略 JSON 后面的回执提示行。"""
    stripped = (text or "").lstrip("\ufeff \t\r\n")
    if not stripped:
        raise ValueError("empty CLI output")
    value, _ = json.JSONDecoder().raw_decode(stripped)
    if not isinstance(value, dict):
        raise ValueError("CLI output is not a JSON object")
    return value


def _extract_cli_error(text: str):
    """从 stdout/stderr 中提取 wx --json 错误对象；失败回执可能只写到 stderr。

    仅返回 dict 类型的 error；允许日志前缀（从第一个可解析的 `{` 开始）。"""
    raw = (text or "").strip()
    if not raw:
        return None
    starts = [index for index, char in enumerate(raw) if char == "{"][:4]
    for start in starts:
        try:
            value, _ = json.JSONDecoder().raw_decode(raw[start:])
        except Exception:
            continue
        if isinstance(value, dict) and isinstance(value.get("error"), dict):
            return value["error"]
    return None


def _normalize_cli_error(code: str, message: str) -> tuple[str, str]:
    """去掉嵌套 JSON 包装与 daemon 回执前缀，保留稳定的业务错误码。"""
    clean_code = str(code or "unknown").strip() or "unknown"
    clean_message = str(message or "").strip()
    for _ in range(4):
        clean_message = clean_message.strip()
        match = re.match(r"^daemon request failed \([^)]*\):\s*(.+)$", clean_message, flags=re.S)
        if match and match.group(1).strip():
            clean_message = match.group(1).strip()
            continue
        if not clean_message.startswith("{"):
            break
        try:
            inner = json.loads(clean_message)
        except Exception:
            break
        inner_error = inner.get("error") if isinstance(inner, dict) else None
        if not isinstance(inner_error, dict):
            break
        if clean_code in ("unknown", "invalid", "error") and inner_error.get("code"):
            clean_code = str(inner_error.get("code")).strip() or clean_code
        inner_message = str(inner_error.get("message") or "").strip()
        if not inner_message or inner_message == clean_message:
            clean_message = str(inner_error.get("code") or clean_code or "").strip()
            break
        clean_message = inner_message
    return clean_code, (clean_message or "wx 命令失败")[:800]


def classify_error(code: str, message: str) -> str:
    """把 wx 错误码/文案映射到 Native API Protocol v1 的错误分类。"""
    raw = "{} {}".format(code or "", message or "")
    lower = raw.lower()
    if any(
        marker in lower
        for marker in (
            "rate_limit",
            "rate limit",
            "ratelimit",
            "risk",
            "verification",
            "captcha",
            "风控",
            "频繁",
            "验证",
            "限制",
            "异常",
        )
    ):
        return "risk"
    if any(
        marker in lower
        for marker in (
            "not_authenticated",
            "authentication_required",
            "login_required",
            "login_expired",
            "session_expired",
            "not_connected",
            "disconnected",
            "offline",
            "account_not_online",
            "connection_refused",
            "daemon_unavailable",
            "未登录",
            "离线",
            "登录",
        )
    ):
        return "offline"
    if any(
        marker in lower
        for marker in (
            "unsupported",
            "not_supported",
            "not supported",
            "不支持",
        )
    ):
        return "unsupported"
    if any(
        marker in lower
        for marker in (
            "invalid",
            "bad_request",
            "not_found",
            "unknown_thread",
            "unknown_chat",
            "recipient",
            "参数",
            "不存在",
            "找不到",
            "无效",
        )
    ):
        return "invalid"
    return "transient"


def parse_timestamp(value) -> int:
    """把 wx-bridge 原生内核 的 ISO-8601 时间转为 Unix 毫秒。"""
    if isinstance(value, (int, float)):
        # 兼容秒或毫秒时间戳
        return int(value * 1000) if value < 10_000_000_000 else int(value)
    if isinstance(value, str) and value:
        text = value.replace("Z", "+00:00")
        try:
            return int(datetime.fromisoformat(text).timestamp() * 1000)
        except Exception:
            pass
    return int(time.time() * 1000)


def _clip_text(value, limit: int = 500) -> str:
    if not isinstance(value, str):
        return ""
    text = value.strip()
    return text if len(text) <= limit else text[:limit] + "…"


def normalize_quote(message: dict):
    """把 wx 引用回复的引用块归一为展示/存档用的最小结构。"""
    quote = message.get("quote")
    if not isinstance(quote, dict):
        return None
    text = quote.get("embeddedText") or quote.get("embeddedSummary") or quote.get("text") or quote.get("summary")
    if not isinstance(text, str) or not text.strip():
        if quote.get("embeddedImage") is True:
            text = "[图片]"
        elif quote.get("embeddedSticker") is True:
            text = "[表情]"
        elif quote.get("embeddedVideo") is True:
            text = "[视频]"
        elif quote.get("embeddedVoice") is True:
            text = "[语音]"
        elif quote.get("embeddedLink"):
            text = "[链接]"
        elif quote.get("embeddedFile"):
            text = "[文件]"
        else:
            text = "[引用消息]"
    result = {
        "senderName": _clip_text(str(quote.get("senderName") or ""), 120),
        "text": _clip_text(str(text), 500),
        "state": _clip_text(str(quote.get("state") or ""), 40),
    }
    if isinstance(quote.get("type"), int):
        result["type"] = quote["type"]
    if isinstance(quote.get("appMessageType"), int):
        result["appMessageType"] = quote["appMessageType"]
    return result


def extract_chat_history(message: dict):
    """读取合并转发聊天记录（appMessageType=19）；字段缺失时保留可展示的标题与正文。"""
    raw = message.get("chatHistory")
    if raw is None:
        raw = message.get("chat_history")
    if raw is None:
        raw = message.get("chatHistoryContent")
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
            raw = parsed if isinstance(parsed, dict) else None
        except Exception:
            raw = None
    if not isinstance(raw, dict):
        raw = {}
    title = _clip_text(str(raw.get("title") or message.get("title") or "聊天记录"), 200) or "聊天记录"
    items = raw.get("items") or raw.get("messages") or []
    normalized = []
    if isinstance(items, list):
        for item in items[:80]:
            if not isinstance(item, dict):
                continue
            kind = _clip_text(str(item.get("kind") or item.get("type") or "text"), 30) or "text"
            sender = _clip_text(str(item.get("senderName") or item.get("sender") or ""), 120)
            sent_at = _clip_text(str(item.get("sentAtText") or item.get("sentAt") or ""), 80)
            body = item.get("text")
            if not isinstance(body, str) or not body.strip():
                body = item.get("title")
            if not isinstance(body, str) or not body.strip():
                body = item.get("summary")
            if not isinstance(body, str) or not body.strip():
                fallback = {
                    "image": "[图片]",
                    "voice": "[语音]",
                    "video": "[视频]",
                    "file": "[文件]",
                    "link": "[链接]",
                    "sticker": "[表情]",
                }.get(kind)
                body = fallback or ""
            entry = {
                "kind": kind,
                "senderName": sender,
                "text": _clip_text(str(body or ""), 400),
            }
            if sent_at:
                entry["sentAt"] = sent_at
            if isinstance(item.get("fileExtension"), str) and item.get("fileExtension"):
                entry["fileExtension"] = _clip_text(item["fileExtension"], 20)
            if isinstance(item.get("durationSeconds"), (int, float)):
                entry["durationSeconds"] = item["durationSeconds"]
            normalized.append(entry)
    result = {
        "title": title,
        "items": normalized,
        "truncated": bool(raw.get("truncated")) or len(items) > len(normalized) if isinstance(items, list) else False,
    }
    if isinstance(raw.get("count"), int):
        result["count"] = raw["count"]
    elif isinstance(raw.get("itemCount"), int):
        result["count"] = raw["itemCount"]
    return result



def extract_link(message: dict):
    """提取公众号/网页分享卡片（appMessageType=5）的标题、URL、来源与摘要。"""
    raw = message.get("link")
    title = ""
    url = ""
    description = ""
    source = ""
    if isinstance(raw, dict):
        title = str(raw.get("title") or "").strip()
        url = str(raw.get("url") or "").strip()
        description = str(raw.get("description") or "").strip()
        source = str(raw.get("sourceName") or raw.get("source") or "").strip()
    if not url or not title:
        body = message.get("body") if isinstance(message.get("body"), str) else ""
        url_match = re.search(r"https?://[^\s<>\"']+", body)
        if url_match and not url:
            url = url_match.group(0)
        if not title:
            first = body.strip().splitlines()[0] if body.strip() else ""
            first = re.sub(r"^\[(?:Link|链接)\]\s*", "", first, flags=re.I).strip()
            if first and first != url:
                title = first
    if not title and not url:
        return None
    result = {}
    if title:
        result["title"] = _clip_text(title, 320)
    if url:
        result["url"] = _clip_text(url, 2048)
    if description:
        result["description"] = _clip_text(description, 1200)
    if source:
        result["sourceName"] = _clip_text(source, 120)
    return result

def convert_message(
    message: dict,
    account_nickname: str = "",
    conversation_name: str = "",
    sender_name: str = "",
    own_wxid: str = "",
) -> dict:
    """把 wx-bridge Native Core 的 stored message 转为 Native API message 事件。"""
    thread_id = str(message.get("threadId") or message.get("peerId") or "").strip()
    conversation_type = "group" if thread_id.endswith("@chatroom") else "private"
    sender_id = str(message.get("senderId") or thread_id)
    direction = str(message.get("direction") or "").lower()
    content = message.get("body") or ""
    if not isinstance(content, str):
        content = str(content)
    kind = MESSAGE_TYPE_KIND.get(message.get("type"), "other")
    meta = {}
    external_id = str(message.get("id") or message.get("serverId") or "")
    if kind == "sticker" and not content.strip():
        content = "[表情]"
    if kind == "system" and not content.strip():
        recall = message.get("recall")
        if isinstance(recall, dict):
            replacement = recall.get("replacementText") or recall.get("text") or recall.get("content")
            if isinstance(replacement, str) and replacement.strip():
                content = replacement.strip()
        if not content.strip():
            content = "系统消息"
    if message.get("type") == 49:
        try:
            app_type = int(message.get("appMessageType")) if message.get("appMessageType") is not None else None
        except (TypeError, ValueError):
            app_type = None
        if app_type == 57:
            kind = "text"
            quote = normalize_quote(message)
            if quote:
                meta["quote"] = quote
            if not content.strip():
                content = "[引用消息]"
        elif app_type == 6:
            kind = "file"
            if not content.strip():
                content = "[文件]"
            link = message.get("link")
            if isinstance(link, dict) and isinstance(link.get("title"), str) and link.get("title").strip():
                meta["file"] = {"name": _clip_text(link.get("title"), 200)}
        elif app_type == 19:
            kind = "chat_history"
            history = extract_chat_history(message)
            meta["chatHistory"] = history
            content = "[聊天记录] " + history.get("title", "聊天记录")
        elif app_type == 5:
            kind = "link"
            link = extract_link(message)
            if link:
                meta["link"] = link
                content = "[链接] " + str(link.get("title") or link.get("url") or "")
            elif not content.strip():
                content = "[链接]"
        else:
            kind = "other"
            if not content.strip():
                content = _clip_text(str(message.get("title") or message.get("body") or ""), 300)
    recall_raw = message.get("recall") if isinstance(message.get("recall"), dict) else None
    if recall_raw is not None:
        # 撤回后的 wx messages get 只返回 type=10000 的通知壳；保留 target 与提示文案供核心归档原消息。
        kind = "system"
        replacement = recall_raw.get("replacementText") or recall_raw.get("text") or recall_raw.get("content")
        if isinstance(replacement, str) and replacement.strip():
            content = _clip_text(replacement.strip(), 300)
        elif not content.strip() or content.strip() == "[Message recalled]":
            content = "消息已撤回"
        recall_meta = {"targetExternalId": external_id, "source": "wx"}
        observed_at = recall_raw.get("observedAt")
        if isinstance(observed_at, str) and observed_at.strip():
            recall_meta["observedAt"] = _clip_text(observed_at, 80)
        if isinstance(replacement, str) and replacement.strip():
            recall_meta["replacementText"] = _clip_text(replacement.strip(), 300)
        meta["recall"] = recall_meta
    mentions = message.get("mentions")
    mentions = mentions if isinstance(mentions, dict) else {}
    # wx-bridge 原生内核 用 mentions.self 表示是否 @ 了账号本人。Native API Protocol v1
    # 约定群聊正文保留 @昵称；若正文没有展开 @ 文本，则补上，保证核心的群聊
    # @ 提及判定与规则引擎能工作。只对 mentions.self=true 的消息这样做。
    if (
        conversation_type == "group"
        and mentions.get("self") is True
        and account_nickname
        and ("@" + account_nickname) not in content
    ):
        content = "@" + account_nickname + " " + content
    event = {
        "externalId": external_id or None,
        "conversationId": thread_id,
        "conversationName": conversation_name or thread_id,
        "conversationType": conversation_type,
        "senderId": sender_id,
        "senderName": sender_name or (conversation_name or sender_id),
        "kind": kind,
        "content": content,
        # 发出方向以发送者身份为准：当前账号 wxid 发出的消息（包括手机端/其他设备）都算自己发出。
        "isSelf": direction == "outgoing" or (bool(str(own_wxid).strip()) and sender_id == str(own_wxid).strip()),
        "timestamp": parse_timestamp(message.get("createdAt")),
    }
    if meta:
        event["meta"] = meta
    return event


class NativeCoreDriver:
    """通过 `wx --json` CLI 驱动 wx-bridge 原生内核 daemon。"""

    name = DRIVER_NAME

    def __init__(
        self,
        hub: EventHub,
        wx_bin: str = "wx",
        server_url: str = "http://127.0.0.1:18990",
        token_file: str = "",
        account: str = "wxbridge",
        cursor_file: str = "",
        poll_interval: float = 4.0,
        command_timeout: float = 15.0,
    ) -> None:
        self.hub = hub
        self.wx_bin = wx_bin
        self.server_url = server_url
        self.token_file = token_file
        self.account = account
        self.cursor_file = cursor_file
        self.poll_interval = poll_interval
        self.command_timeout = command_timeout

        self._stop_event = threading.Event()
        self._threads = []
        self._watch_proc = None
        self._cli_lock = threading.Lock()

        self._online = False
        self._status_key = None
        self._me_cache = None  # (wxid, nickname, fetched_at)
        self._chats = {}
        self._chats_at = 0.0
        self._contact_names = {}
        self._names_lock = threading.Lock()
        self._friend_reject_cap = None

    # ---- CLI 调用 ---------------------------------------------------------
    def _command(self, args, use_account=True):
        cmd = [self.wx_bin, "--json"] + list(args)
        if use_account and self.account:
            cmd += ["--account", self.account]
        if self.server_url:
            cmd += ["--server", self.server_url]
        if self.token_file:
            cmd += ["--token-file", self.token_file]
        return cmd

    def _run_json(self, args, use_account=True, timeout=None):
        """执行 wx CLI 并解析 JSON。返回 (payload, returncode)。"""
        timeout = timeout or self.command_timeout
        cmd = self._command(args, use_account)
        try:
            proc = subprocess.run(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
            )
        except subprocess.TimeoutExpired:
            raise CliFailure("transient", "wx 命令超时（{} 秒）".format(timeout))
        except Exception as exc:
            raise CliFailure("offline", "无法执行 wx：{}".format(exc))
        payload = None
        try:
            payload = parse_json_output(proc.stdout)
        except Exception:
            payload = None
        err = payload.get("error") if isinstance(payload, dict) else None
        if not isinstance(err, dict):
            # 原生 CLI 的非零退出回执常把 JSON 写在 stderr；stdout 可能为空或夹杂日志。
            err = _extract_cli_error(proc.stderr) or _extract_cli_error(proc.stdout)
        if proc.returncode != 0 or err:
            outcome = ""
            if isinstance(payload, dict):
                outcome = str(payload.get("outcome") or "").strip().lower()
                favorite = payload.get("favorite")
                if not outcome and isinstance(favorite, dict):
                    outcome = str(favorite.get("outcome") or "").strip().lower()
            if proc.returncode == 8 or outcome in ("unknown", "unconfirmed"):
                op_id = ""
                if isinstance(payload, dict):
                    op_id = str(payload.get("id") or payload.get("operationId") or payload.get("messageId") or "").strip()
                message = "wx 操作结果未知，请先核对原生内核状态"
                if op_id:
                    message += "（operationId: {}）".format(op_id[:120])
                raise CliFailure("outcome_unknown", message)
            if proc.returncode == 9 or outcome == "refused":
                message = ""
                if isinstance(payload, dict):
                    message = str(
                        payload.get("errorMessage")
                        or payload.get("refusal")
                        or payload.get("statusMessage")
                        or ""
                    ).strip()
                raise CliFailure("refused", (message or "wx 操作被拒绝（outcome=refused）")[:800])
            if isinstance(err, dict):
                code = str(err.get("code") or "unknown")
                message_value = err.get("message")
                if isinstance(message_value, dict):
                    message_value = message_value.get("message") or message_value.get("code")
                # 回执只有 code、没有 message 时用 code 作为消息，不能把 dict repr 传到上层。
                message = str(message_value or err.get("code") or "wx 命令失败")
                code, message = _normalize_cli_error(code, message)
            else:
                state = str(payload.get("state") or "") if isinstance(payload, dict) else ""
                result = payload.get("result") if isinstance(payload, dict) and isinstance(payload.get("result"), dict) else {}
                remote = str(result.get("remoteOutcome") or "")
                uncertain = proc.returncode in (7, 8) or state in ("needs_review", "unknown") or remote == "unknown"
                if uncertain:
                    code = "outcome_unknown"
                    op_id = ""
                    if isinstance(payload, dict):
                        op_id = str(payload.get("id") or payload.get("operationId") or "").strip()
                    message = "wx 操作结果未知，请先核对原生内核状态"
                    if op_id:
                        message += "（operationId: {}）".format(op_id[:120])
                else:
                    code = "unknown"
                    message = (proc.stderr or proc.stdout or "wx 命令失败（exit {}）".format(proc.returncode)).strip()
            raise CliFailure(code, message[:800])
        if payload is None:
            message = (proc.stderr or proc.stdout or "wx 返回了非 JSON 内容").strip()
            raise CliFailure("transient", message[:800])
        return payload, proc.returncode

    def supports_friend_reject(self) -> bool:
        """真实探测当前 wx 二进制是否带有 contacts requests reject（本地补丁）。

        旧版内核没有该子命令；带扩展的二进制会输出带 --expected-version 的
        reject 帮助。仅探测本地 CLI help，不触网、不需要账号 token；缓存结果。
        """
        if self._friend_reject_cap is not None:
            return self._friend_reject_cap
        supported = False
        try:
            proc = subprocess.run(
                [self.wx_bin, "contacts", "requests", "reject", "--help"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=min(6.0, self.command_timeout),
            )
            output = (proc.stdout or "") + "\n" + (proc.stderr or "")
            supported = proc.returncode == 0 and "reject" in output.lower() and "--expected-version" in output
        except Exception:
            supported = False
        self._friend_reject_cap = supported
        return supported

    # ---- 账号信息与名称缓存 ------------------------------------------------
    def _auth_status(self):
        try:
            payload, _ = self._run_json(["auth", "status"], timeout=min(6.0, self.command_timeout))
            return payload
        except CliFailure:
            return None

    def _nickname(self, wxid: str = "") -> str:
        now = time.time()
        if self._me_cache and now - self._me_cache[2] < 600 and (not wxid or self._me_cache[0] == wxid):
            return self._me_cache[1] or ""
        try:
            payload, _ = self._run_json(["me", "get"], timeout=min(8.0, self.command_timeout))
            own = str(payload.get("username") or wxid or "")
            nickname = str(payload.get("nickname") or "")
            self._me_cache = (own, nickname, now)
            return nickname
        except CliFailure:
            return self._me_cache[1] if self._me_cache else ""

    def _live_info(self):
        status = self._auth_status()
        if not status or status.get("authenticated") is not True or status.get("connection") != "online":
            return None
        wxid = str(status.get("ownUsername") or "")
        info = {"wxid": wxid} if wxid else {}
        nickname = self._nickname(wxid)
        if nickname:
            info["nickname"] = nickname
        return info

    def health(self):
        info = self._live_info()
        if info is None:
            return False, {}
        return True, info

    def info(self) -> dict:
        info = self._live_info()
        return info or {}

    def _refresh_chats(self):
        now = time.time()
        if now - self._chats_at < 30:
            return
        try:
            payload, _ = self._run_json(["chats", "list", "--limit", "300"], timeout=min(10.0, self.command_timeout))
            chats = {}
            for item in payload.get("items") or []:
                cid = str(item.get("id") or "")
                name = item.get("displayName") or item.get("name")
                if cid and name:
                    chats[cid] = str(name)
            with self._names_lock:
                # 保留先前已知的名称，增量更新本次结果
                self._chats.update(chats)
                self._chats_at = now
        except CliFailure:
            pass

    def _display_name(self, ident: str) -> str:
        """显示名解析：联系人/群备注优先，其次微信昵称，最后会话列表回退。"""
        if not ident:
            return ""
        if ident == "filehelper":
            return "文件传输助手"
        with self._names_lock:
            if ident in self._contact_names:
                return self._contact_names[ident]
        if ident.endswith("@chatroom"):
            with self._names_lock:
                if ident in self._chats:
                    return self._chats[ident]
            self._refresh_chats()
            with self._names_lock:
                if ident in self._chats:
                    return self._chats[ident]
            # 群聊在 chats list 偶尔尚未刷新时，直接查 groups get；群备注优先。
            try:
                payload, _ = self._run_json(["groups", "get", ident], timeout=min(8.0, self.command_timeout))
                name = str(payload.get("remark") or payload.get("displayName") or payload.get("name") or "").strip()
                if name:
                    with self._names_lock:
                        self._contact_names[ident] = name
                    return name
            except CliFailure:
                pass
            return ident
        # 私聊优先查联系人详情：remark 是用户设置的备注名，必须压过真实昵称。
        try:
            payload, _ = self._run_json(["contacts", "get", ident], timeout=min(8.0, self.command_timeout))
            name = str(payload.get("remark") or payload.get("displayName") or payload.get("nickname") or "").strip()
            if name:
                with self._names_lock:
                    self._contact_names[ident] = name
                return name
        except CliFailure:
            pass
        self._refresh_chats()
        with self._names_lock:
            if ident in self._chats:
                return self._chats[ident]
        return ident

    # ---- 入站消息 ----------------------------------------------------------
    def _fetch_message(self, message_id: str):
        for attempt in range(4):
            try:
                payload, _ = self._run_json(["messages", "get", message_id], timeout=min(10.0, self.command_timeout))
                if payload.get("id"):
                    return payload
            except CliFailure:
                pass
            if self._stop_event.wait(0.3 * (attempt + 1)):
                break
        return None

    def _publish_message(self, message: dict, cursor=None) -> None:
        thread_id = str(message.get("threadId") or message.get("peerId") or "").strip()
        sender_id = str(message.get("senderId") or thread_id)
        conversation_type = "group" if thread_id.endswith("@chatroom") else "private"
        own_nickname = self._nickname()
        own_wxid = str(self._me_cache[0] or "") if self._me_cache else ""
        is_self = (
            str(message.get("direction") or "").lower() == "outgoing"
            or (bool(own_wxid.strip()) and sender_id == own_wxid.strip())
        )
        nickname = own_nickname if conversation_type == "group" else ""
        conversation_name = self._display_name(thread_id)
        if is_self:
            # 本账号发出的回声/手机端消息：senderName 应是账号昵称，不是聊天对象名称。
            sender_name = own_nickname or sender_id
        elif conversation_type == "group" and sender_id != thread_id:
            sender_name = self._display_name(sender_id)
            if sender_name == sender_id:
                sender_name = sender_id
        else:
            sender_name = conversation_name
        event = convert_message(message, nickname, conversation_name, sender_name, own_wxid=own_wxid)
        if not event.get("conversationId"):
            return
        self.hub.publish("message", event, cursor=cursor)

    @staticmethod
    def _cursor_digits(value):
        if isinstance(value, bool) or value is None:
            return None
        text = str(value).strip()
        return text if text.isdigit() else None

    def _native_account_id(self):
        cached = getattr(self, "_native_account_id_cache", None)
        if cached:
            return cached
        try:
            payload, _ = self._run_json(["auth", "status"], timeout=min(6.0, self.command_timeout))
        except Exception:
            return None
        value = payload.get("id") if isinstance(payload, dict) else None
        if isinstance(value, str) and value.strip():
            self._native_account_id_cache = value.strip()
            return self._native_account_id_cache
        return None

    def _load_committed_cursor(self):
        if not self.cursor_file:
            return None
        try:
            with open(self.cursor_file, "r", encoding="utf-8") as fh:
                raw = fh.read(16384).strip()
        except FileNotFoundError:
            return None
        except Exception:
            return None
        direct = self._cursor_digits(raw)
        if direct:
            return direct
        try:
            payload = json.loads(raw)
        except Exception:
            return None
        if isinstance(payload, dict):
            cursor = self._cursor_digits(payload.get("cursor"))
            stored_account = str(payload.get("accountId") or "").strip()
            if cursor and stored_account:
                current = self._native_account_id()
                if current and current != stored_account:
                    stderr_log("warn: 忽略属于旧 Native 账号的游标，重放当前账号保留事件")
                    return "0"
            return cursor
        return None

    def _save_committed_cursor(self, cursor: str) -> None:
        if not self.cursor_file or not self._cursor_digits(cursor):
            return
        directory = os.path.dirname(os.path.abspath(self.cursor_file))
        os.makedirs(directory, exist_ok=True)
        temp = self.cursor_file + ".tmp"
        payload = {"cursor": cursor}
        account_id = self._native_account_id()
        if account_id:
            payload["accountId"] = account_id
        with open(temp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.chmod(temp, 0o600)
        except Exception:
            pass
        os.replace(temp, self.cursor_file)

    def _newest_event_cursor(self):
        """首次启动时以当前最新事件为起点，之后只由本 Worker 在 ack 后提交已消费游标。"""
        try:
            payload, _ = self._run_json(["events", "list", "--limit", "1"], timeout=min(10.0, self.command_timeout))
        except Exception:
            return None
        if not isinstance(payload, dict):
            return None
        cursor = self._cursor_digits(payload.get("nextCursor"))
        if cursor:
            return cursor
        items = payload.get("items")
        if isinstance(items, list) and items and isinstance(items[-1], dict):
            return self._cursor_digits(items[-1].get("cursor"))
        return None

    def _watch_loop(self) -> None:
        failures = 0
        # 启动前缓存一次原生账号身份，游标校验与后续 ack 提交不再重复调用 CLI。
        self._native_account_id()
        committed = self._load_committed_cursor()
        if not committed and self.cursor_file:
            committed = self._newest_event_cursor()
            if committed:
                try:
                    self._save_committed_cursor(committed)
                except Exception as exc:
                    stderr_log("warn: 无法保存消息消费起点：{}".format(exc))
        while not self._stop_event.is_set():
            args = ["messages", "watch"]
            if committed:
                args += ["--after", committed]
            cmd = self._command(args)
            proc = None
            cursor_expired = False
            try:
                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    bufsize=1,
                )
                self._watch_proc = proc
                assert proc.stdout is not None
                for line in proc.stdout:
                    if self._stop_event.is_set():
                        break
                    line = line.strip()
                    if not line.startswith("{"):
                        continue
                    try:
                        event = json.loads(line)
                    except Exception:
                        continue
                    event_kind = event.get("kind")
                    event_cursor = self._cursor_digits(event.get("cursor"))
                    if event_kind in SOCIAL_EVENT_KINDS:
                        data = event.get("data") if isinstance(event.get("data"), dict) else {}
                        try:
                            self.hub.publish("social", {"kind": event_kind, "data": data}, cursor=event_cursor)
                        except Exception as exc:
                            stderr_log("warn: 社交事件发送未确认，保留旧游标重连：{}".format(exc))
                            break
                        if event_cursor:
                            try:
                                self._save_committed_cursor(event_cursor)
                                committed = event_cursor
                            except Exception as exc:
                                stderr_log("warn: 无法保存消息消费游标：{}".format(exc))
                                break
                        continue
                    if event_kind not in ("message.committed", "message.recalled"):
                        if event_cursor:
                            try:
                                self._save_committed_cursor(event_cursor)
                                committed = event_cursor
                            except Exception as exc:
                                stderr_log("warn: 无法保存消息消费游标：{}".format(exc))
                                break
                        continue
                    data = event.get("data") or {}
                    message_id = str(data.get("messageId") or "").strip()
                    thread_id = str(data.get("threadId") or "").strip()
                    observed_at = str(
                        data.get("observedAt") or data.get("recalledAt") or datetime.now().astimezone().isoformat()
                    )
                    if not message_id and event_kind != "message.recalled":
                        stderr_log("warn: 消息事件缺少 messageId，保留旧游标重试")
                        break
                    message = self._fetch_message(message_id) if message_id else None
                    if not message_id and event_kind == "message.recalled":
                        # 原生内核的 message.recalled 只保证有 serverId；目标消息未落库时允许没有 messageId。
                        server_id = str(data.get("serverId") or "").strip()
                        if server_id:
                            message_id = server_id
                        elif event_cursor:
                            stderr_log("warn: 撤回事件缺少 messageId/serverId，跳过并推进游标")
                            try:
                                self._save_committed_cursor(event_cursor)
                                committed = event_cursor
                            except Exception as exc:
                                stderr_log("warn: 无法保存消息消费游标：{}".format(exc))
                                break
                            continue
                        else:
                            stderr_log("warn: 撤回事件缺少 messageId/serverId，保留旧游标重试")
                            break
                    if message is None and event_kind == "message.recalled":
                        message = {
                            "id": str(message_id),
                            "threadId": thread_id,
                            "peerId": thread_id,
                            "senderId": thread_id,
                            "direction": "incoming",
                            "type": 10000,
                            "body": "",
                            "createdAt": observed_at,
                            "recall": {"observedAt": observed_at, "replacementText": "消息已撤回"},
                        }
                    if message is None:
                        stderr_log("warn: 无法读取事件对应消息", str(message_id)[:24])
                        break
                    if event_kind == "message.recalled" and not isinstance(message.get("recall"), dict):
                        # daemon 尚未把 stored message 切换为撤回壳时，仍按撤回事件补充元数据，避免漏记。
                        message = dict(message)
                        message["recall"] = {"observedAt": observed_at, "replacementText": "消息已撤回"}
                    try:
                        self._publish_message(message, cursor=event_cursor)
                    except EventDeliveryError as exc:
                        stderr_log("warn: 事件发送未确认，保留旧游标重连：{}".format(exc))
                        break
                    except Exception as exc:
                        stderr_log("warn: 转换消息失败：{}".format(exc))
                        break
                    if event_cursor:
                        try:
                            self._save_committed_cursor(event_cursor)
                            committed = event_cursor
                        except Exception as exc:
                            stderr_log("warn: 无法保存消息消费游标：{}".format(exc))
                            break
                    failures = 0
            except Exception as exc:
                if not self._stop_event.is_set():
                    stderr_log("warn: 消息监听进程异常：{}".format(exc))
            finally:
                if proc is not None:
                    if proc.poll() is None:
                        proc.terminate()
                        try:
                            proc.wait(timeout=3)
                        except Exception:
                            proc.kill()
                            try:
                                proc.wait(timeout=1)
                            except Exception:
                                pass
                    try:
                        if proc.stderr is not None:
                            tail = proc.stderr.read().strip()
                            if tail and not self._stop_event.is_set():
                                stderr_log("warn: 消息监听已退出：", tail.splitlines()[-1][:240])
                                if "event_cursor_expired" in tail:
                                    cursor_expired = True
                    except Exception:
                        pass
                    for stream in (proc.stdout, proc.stderr):
                        try:
                            if stream is not None:
                                stream.close()
                        except Exception:
                            pass
                self._watch_proc = None
            if self._stop_event.is_set():
                break
            if cursor_expired:
                newest = self._newest_event_cursor()
                if newest:
                    committed = newest
                    failures = 0
                    try:
                        self._save_committed_cursor(committed)
                    except Exception as exc:
                        stderr_log("warn: 无法保存重建后的消息游标：{}".format(exc))
                    continue
            failures += 1
            delay = min(1.0 * (2 ** min(failures - 1, 4)), 10.0)
            if self._stop_event.wait(delay):
                break

    def _status_loop(self) -> None:
        failures = 0
        while not self._stop_event.is_set():
            info = self._live_info()
            if info is not None:
                failures = 0
                online = True
            else:
                failures += 1
                online = self._online and failures < 2
                if not online:
                    info = {}
            key = (online, (info or {}).get("wxid"), (info or {}).get("nickname"))
            if key != self._status_key:
                self._status_key = key
                payload = {"online": online}
                payload.update(info or {})
                try:
                    self.hub.publish("status", payload)
                except EventDeliveryError:
                    break
            self._online = online
            if self._stop_event.wait(self.poll_interval):
                break

    # ---- 生命周期 ----------------------------------------------------------
    def start(self) -> None:
        self._stop_event.clear()
        self._threads = []
        for target, name in ((self._watch_loop, "wx-bridge-native-watch"), (self._status_loop, "wx-bridge-native-status")):
            thread = threading.Thread(target=target, name=name, daemon=True)
            thread.start()
            self._threads.append(thread)

    def stop(self) -> None:
        self._stop_event.set()
        proc = self._watch_proc
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass

    # ---- 发送 --------------------------------------------------------------
    @staticmethod
    def _raise_for_failed_payload(payload: dict, action: str) -> None:
        state = str(payload.get("state") or "").lower()
        outcome = str(payload.get("outcome") or "").lower()
        if payload.get("errorCode") or state in ("failed", "rejected", "cancelled", "canceled"):
            message = str(payload.get("errorCode") or payload.get("error") or "wx {}失败（state={}）".format(action, state or "未知"))
            raise NativeWorkerError(classify_error(str(payload.get("errorCode") or ""), message), message)
        if state in ("needs_review", "unknown", "partial") or outcome in ("unknown", "unconfirmed", "partial"):
            op_id = str(payload.get("id") or payload.get("operationId") or "").strip()
            message = "wx {}结果未知，请先核对原生内核状态".format(action)
            if op_id:
                message += "（operationId: {}）".format(op_id[:120])
            raise NativeWorkerError("outcome_unknown", message)
        if state == "refused" or outcome == "refused":
            message = str(payload.get("refusal") or payload.get("errorMessage") or "wx {}被拒绝".format(action))
            raise NativeWorkerError("refused", message)

    def send(
        self,
        conversation_id: str,
        content: str = "",
        request_id: str = "",
        kind: str = "text",
        media_path: str = "",
        sticker_id: str = "",
        sticker_pack: str = "",
        options: dict = None,
    ) -> dict:
        kind = str(kind or "text")
        options = options if isinstance(options, dict) else {}
        if kind == "sticker":
            if not sticker_id:
                raise NativeWorkerError("invalid", "stickerId 不能为空")
            args = ["stickers", "send", "--to", conversation_id, str(sticker_id)]
            if sticker_pack:
                args += ["--pack", str(sticker_pack)]
            args += ["--wait", "30"]
        elif kind == "text":
            if not content:
                raise NativeWorkerError("invalid", "content 不能为空")
            args = ["messages", "send", conversation_id, "--text", content]
            quote_message_id = options.get("quoteMessageId")
            quote_server_id = options.get("quoteServerId")
            quote_text = options.get("quoteText")
            quote_occurrence = options.get("quoteOccurrence")
            if isinstance(quote_message_id, str) and quote_message_id.strip():
                args += ["--quote-message-id", quote_message_id.strip()]
            if isinstance(quote_server_id, str) and quote_server_id.strip():
                args += ["--quote-server-id", quote_server_id.strip()]
            if isinstance(quote_text, str) and quote_text:
                args += ["--quote-text", quote_text]
            if isinstance(quote_occurrence, int) and quote_occurrence >= 1:
                args += ["--quote-occurrence", str(quote_occurrence)]
            mentions = options.get("mentions")
            if isinstance(mentions, list):
                for mention in mentions[:20]:
                    if isinstance(mention, str) and mention.strip():
                        args += ["--mention", mention.strip()]
            if options.get("mentionAll") is True:
                args += ["--mention-all"]
        elif kind in ("image", "file", "voice", "video"):
            if not media_path:
                raise NativeWorkerError("invalid", "mediaPath 不能为空")
            if not os.path.isfile(media_path):
                raise NativeWorkerError("invalid", "媒体文件不存在")
            flag = {"image": "--image", "file": "--file", "voice": "--voice", "video": "--video"}[kind]
            args = ["messages", "send", conversation_id, flag, media_path]
        else:
            raise NativeWorkerError("unsupported", "仅支持发送 text / sticker / image / file / voice / video 消息")
        if request_id:
            args += ["--idempotency-key", str(request_id)[:200]]
        try:
            timeout = min(45.0, max(self.command_timeout, 30.0)) if kind in ("sticker", "image", "file", "voice", "video") else min(12.0, self.command_timeout)
            payload, _ = self._run_json(args, timeout=timeout)
        except CliFailure as exc:
            raise NativeWorkerError(classify_error(exc.code, exc.message), exc.message)
        self._raise_for_failed_payload(payload, "发送")
        message_id = payload.get("serverId") or payload.get("id") or payload.get("localMessageId") or payload.get("messageId")
        if not message_id:
            raise NativeWorkerError("transient", "wx 已返回但缺少可用的消息 ID")
        return {"messageId": str(message_id)}

    @staticmethod
    def _native_text(value, label: str, *, required: bool = False, max_len: int = 8192) -> str:
        if value is None:
            if required:
                raise NativeWorkerError("invalid", "{} 不能为空".format(label))
            return ""
        if not isinstance(value, str):
            raise NativeWorkerError("invalid", "{} 必须是字符串".format(label))
        if required and not value.strip():
            raise NativeWorkerError("invalid", "{} 不能为空".format(label))
        if "\x00" in value or len(value) > max_len:
            raise NativeWorkerError("invalid", "{} 格式或长度不合法".format(label))
        return value

    def send_native(self, conversation_id: str, native: dict, request_id: str = "") -> dict:
        """发送链接、音乐、名片、位置、群笔记或拍一拍；参数逐项映射到显式 CLI flag。"""
        conversation_id = str(conversation_id or "").strip()
        if not conversation_id:
            raise NativeWorkerError("invalid", "conversationId 不能为空")
        if not isinstance(native, dict):
            raise NativeWorkerError("invalid", "nativeSend 必须是对象")
        action = str(native.get("action") or "").strip()
        args = ["messages", "send", conversation_id]
        text = self._native_text

        def add(flag: str, key: str, *, required: bool = False, max_len: int = 8192, allow_hyphen: bool = True) -> None:
            value = text(native.get(key), key, required=required, max_len=max_len)
            if value == "":
                return
            if not allow_hyphen and value.startswith("-"):
                raise NativeWorkerError("invalid", "{} 格式不合法".format(key))
            args.extend([flag, value])

        if action == "link":
            add("--share", "url", required=True, max_len=4096)
            add("--title", "title", required=True, max_len=512)
            add("--description", "description", max_len=4096)
            add("--thumbnail-url", "thumbnailUrl", max_len=4096)
        elif action == "music":
            add("--music", "url", required=True, max_len=4096)
            add("--title", "title", required=True, max_len=512)
            for key, flag in (
                ("singer", "--singer"), ("album", "--album"), ("audioUrl", "--audio-url"),
                ("coverUrl", "--cover-url"), ("lyric", "--lyric"), ("appId", "--app-id"),
            ):
                add(flag, key, max_len=8192)
            music_video = native.get("musicVideo") is True
            if music_video or native.get("videoObjectId") is not None or native.get("videoNonceId") is not None:
                add("--video-object-id", "videoObjectId", required=True, max_len=512, allow_hyphen=False)
                add("--video-nonce-id", "videoNonceId", required=True, max_len=512, allow_hyphen=False)
                args.append("--music-video")
        elif action == "contact-card":
            add("--contact-card", "contactId", required=True, max_len=512, allow_hyphen=False)
        elif action == "location":
            location = native.get("location")
            if location is None:
                latitude = native.get("latitude")
                longitude = native.get("longitude")
                if isinstance(latitude, bool) or not isinstance(latitude, (int, float)):
                    raise NativeWorkerError("invalid", "latitude 必须是数字")
                if isinstance(longitude, bool) or not isinstance(longitude, (int, float)):
                    raise NativeWorkerError("invalid", "longitude 必须是数字")
                if not -90 <= float(latitude) <= 90 or not -180 <= float(longitude) <= 180:
                    raise NativeWorkerError("invalid", "经纬度超出合法范围")
                location = "{},{}".format(float(latitude), float(longitude))
            location = text(location, "location", required=True, max_len=128)
            if location.startswith("-"):
                raise NativeWorkerError("invalid", "location 格式不合法")
            args += ["--location", location]
            add("--title", "title", required=True, max_len=512)
            add("--address", "address", max_len=1024)
            coordinate_system = text(native.get("coordinateSystem"), "coordinateSystem", max_len=16)
            if coordinate_system:
                if coordinate_system not in ("wgs84", "gcj02"):
                    raise NativeWorkerError("invalid", "coordinateSystem 只能是 wgs84 或 gcj02")
                args += ["--coordinate-system", coordinate_system]
        elif action == "media-batch":
            raw_paths = native.get("paths")
            if not isinstance(raw_paths, list) or not (1 <= len(raw_paths) <= 20):
                raise NativeWorkerError("invalid", "paths 必须包含 1 到 20 个本地媒体文件")
            media_count = 0
            image_count = 0
            video_count = 0
            for item in raw_paths:
                if not isinstance(item, str) or not item.strip():
                    raise NativeWorkerError("invalid", "paths 每项必须是非空字符串")
                value = item
                if "\x00" in value or "\n" in value or "\r" in value:
                    raise NativeWorkerError("invalid", "paths 含有非法字符")
                if not os.path.isabs(value) or not os.path.isfile(value):
                    raise NativeWorkerError("invalid", "媒体文件不存在或不是绝对路径")
                lower = value.lower()
                if lower.endswith((".jpg", ".jpeg", ".png", ".gif", ".webp")):
                    args += ["--image", value]
                    image_count += 1
                elif lower.endswith(".mp4"):
                    args += ["--video", value]
                    video_count += 1
                else:
                    raise NativeWorkerError("invalid", "批量媒体仅支持 jpg/jpeg/png/gif/webp 图片和 mp4 视频")
                media_count += 1
            if native.get("asSet") is True:
                if media_count < 3:
                    raise NativeWorkerError("invalid", "asSet 至少需要 3 个媒体文件")
                args.append("--as-set")
            for key, flag, allowed in (
                ("imageQuality", "--image-quality", ("standard", "original")),
                ("videoQuality", "--video-quality", ("normal", "original")),
            ):
                value = text(native.get(key), key, max_len=16)
                if value and value not in allowed:
                    raise NativeWorkerError("invalid", "{} 取值不合法".format(key))
                if value and ((key == "imageQuality" and image_count == 0) or (key == "videoQuality" and video_count == 0)):
                    raise NativeWorkerError("invalid", "{} 没有对应的媒体类型".format(key))
                if value:
                    args += [flag, value]
            quote_message_id = text(native.get("quoteMessageId"), "quoteMessageId", max_len=200)
            if quote_message_id:
                args += ["--quote-message-id", quote_message_id]
            if native.get("quoteServerId") is not None:
                add("--quote-server-id", "quoteServerId", max_len=200, allow_hyphen=False)
            if native.get("quoteText") is not None:
                add("--quote-text", "quoteText", max_len=4096)
            if native.get("quoteOccurrence") is not None:
                occurrence = native.get("quoteOccurrence")
                if isinstance(occurrence, bool) or not isinstance(occurrence, int) or occurrence < 1:
                    raise NativeWorkerError("invalid", "quoteOccurrence 必须是正整数")
                args += ["--quote-occurrence", str(occurrence)]
        elif action == "group-note":
            entry = text(native.get("text"), "text", required=True, max_len=8192)
            join_message = text(native.get("joinMessageId"), "joinMessageId", max_len=200)
            title = text(native.get("title"), "title", max_len=512)
            if join_message and title:
                raise NativeWorkerError("invalid", "joinMessageId 与 title 不能同时使用")
            if join_message:
                args += ["--group-note-join", join_message, "--text", entry]
            else:
                if not title.strip():
                    raise NativeWorkerError("invalid", "新建群笔记必须提供 title")
                args += ["--group-note-title", title, "--text", entry]
                add("--group-note-format", "format", max_len=1024)
                add("--group-note-extra", "extra", max_len=4096)
        elif action == "pat":
            add("--pat", "userId", required=True, max_len=512, allow_hyphen=False)
            add("--pat-message", "messageId", max_len=200, allow_hyphen=False)
        else:
            raise NativeWorkerError("unsupported", "不支持的高级发送类型：{}".format(action or "空"))

        if request_id:
            args += ["--idempotency-key", str(request_id)[:200], "--wait", "30"]
        try:
            payload, _ = self._run_json(args, timeout=min(60.0, max(self.command_timeout, 35.0)))
        except CliFailure as exc:
            raise NativeWorkerError(classify_error(exc.code, exc.message), exc.message)
        self._raise_for_failed_payload(payload, "发送")
        message_id = payload.get("serverId") or payload.get("id") or payload.get("localMessageId") or payload.get("messageId")
        return {"messageId": str(message_id)} if message_id else {}

    def forward_messages(self, conversation_id: str, forward: dict, request_id: str = "") -> dict:
        """把本地消息转发到一个会话；支持单条、多条与合并聊天记录。"""
        conversation_id = str(conversation_id or "").strip()
        if not conversation_id:
            raise NativeWorkerError("invalid", "conversationId 不能为空")
        if not isinstance(forward, dict):
            raise NativeWorkerError("invalid", "nativeForward 必须是对象")
        raw_ids = forward.get("messageIds")
        if not isinstance(raw_ids, list) or not (1 <= len(raw_ids) <= 100):
            raise NativeWorkerError("invalid", "messageIds 必须包含 1 到 100 条消息 ID")
        message_ids = []
        for item in raw_ids:
            if not isinstance(item, str) or not item.strip() or item.strip().startswith("-") or any(ch.isspace() for ch in item.strip()):
                raise NativeWorkerError("invalid", "messageIds 格式不合法")
            message_ids.append(item.strip())
        mode = str(forward.get("mode") or "separate").strip()
        if mode not in ("separate", "combine"):
            raise NativeWorkerError("invalid", "mode 只能是 separate 或 combine")
        args = ["messages", "forward", conversation_id] + message_ids
        from_chat = self._native_text(forward.get("fromChat"), "fromChat", max_len=200)
        if from_chat:
            args += ["--from", from_chat]
        args += ["--mode", mode]
        title = self._native_text(forward.get("title"), "title", max_len=512)
        if title:
            if mode != "combine":
                raise NativeWorkerError("invalid", "title 仅能与 mode=combine 一起使用")
            args += ["--title", title]
        note = self._native_text(forward.get("note"), "note", max_len=4096)
        if note:
            args += ["--note", note]
        if request_id:
            args += ["--idempotency-key", str(request_id)[:200], "--wait", "30"]
        try:
            payload, _ = self._run_json(args, timeout=min(120.0, max(self.command_timeout, 60.0)))
        except CliFailure as exc:
            raise NativeWorkerError(classify_error(exc.code, exc.message), exc.message)
        self._raise_for_failed_payload(payload, "消息转发")
        operation_id = payload.get("operationId") or payload.get("id")
        return {"operationId": str(operation_id)} if operation_id else {}

    def list_stickers(self) -> dict:
        """列出已保存表情包的稳定 ID 与说明（不返回本地路径/账号信息）。"""
        try:
            payload, _ = self._run_json(["stickers", "list"], timeout=min(20.0, max(self.command_timeout, 15.0)))
        except CliFailure as exc:
            raise NativeWorkerError(classify_error(exc.code, exc.message), exc.message)
        items = []
        for item in payload.get("items") or []:
            if not isinstance(item, dict):
                continue
            sticker_id = str(item.get("id") or "").strip()
            if not sticker_id:
                continue
            entry = {"id": sticker_id}
            if item.get("caption"):
                entry["caption"] = str(item["caption"])[:200]
            if item.get("pack"):
                entry["pack"] = str(item["pack"])[:200]
            items.append(entry)
        return {"items": items}

    def preview_sticker(self, sticker_id: str = "", prepared_id: str = "", contact_sheet: bool = False) -> dict:
        """把已保存表情或已准备表情转为展示用 PNG，可选帧拼图；不保存新表情、不发送。"""
        sticker_id = str(sticker_id or "").strip()
        prepared_id = str(prepared_id or "").strip()
        if bool(sticker_id) == bool(prepared_id):
            raise NativeWorkerError("invalid", "stickerId 或 preparedId 必须且只能提供一个")
        args = ["stickers", "preview"]
        if prepared_id:
            args += ["--prepared", prepared_id]
        else:
            args.append(sticker_id)
        if contact_sheet is True:
            args.append("--contact-sheet")
        with tempfile.TemporaryDirectory(prefix="wxbridge-sticker-preview-") as tmp_dir:
            output = os.path.join(tmp_dir, "preview.png")
            args += ["--output", output]
            payload = None
            for attempt in range(5):
                try:
                    payload, _ = self._run_json(args, timeout=min(35.0, max(self.command_timeout, 20.0)))
                    break
                except CliFailure as exc:
                    message = str(exc.message or "")
                    lowered = message.lower()
                    # 新保存/尚未生成视觉预览的表情：首次调用会触发后台准备，短暂重试即可拿到 PNG。
                    if attempt < 4 and ("preview unavailable" in lowered or "download it first" in lowered):
                        time.sleep(0.8 + attempt * 0.8)
                        continue
                    raise NativeWorkerError(classify_error(exc.code, message), message)
            if payload is None:
                raise NativeWorkerError("transient", "wx 表情预览未返回结果")
            self._raise_for_failed_payload(payload, "表情预览")
            saved = str(payload.get("output") or output)
            if not os.path.isfile(saved):
                raise NativeWorkerError("transient", "wx 表情预览未产生输出文件")
            size = os.path.getsize(saved)
            if size <= 0 or size > 10 * 1024 * 1024:
                raise NativeWorkerError("invalid", "表情预览文件大小异常")
            with open(saved, "rb") as fh:
                data = fh.read()
            return {
                "contentBase64": base64.b64encode(data).decode("ascii"),
                "contentType": "image/png",
                "size": len(data),
            }

    @staticmethod
    def _public_chat(payload: dict) -> dict:
        result = {}
        for key in ("id", "displayName", "kind", "peerId", "unreadCount", "muted", "pinned", "folded", "markedUnread"):
            value = payload.get(key)
            if value is not None and isinstance(value, (str, int, bool)):
                result[key] = value
        return result

    def chat_action(self, conversation_id: str, action: str) -> dict:
        """读取或变更单个微信会话状态：get/read/unread/mute/unmute/pin/unpin。"""
        action = str(action or "").strip().lower()
        conversation_id = str(conversation_id or "").strip()
        if not conversation_id:
            raise NativeWorkerError("invalid", "conversationId 不能为空")
        if action not in ("get", "read", "unread", "mute", "unmute", "pin", "unpin"):
            raise NativeWorkerError("invalid", "不支持的会话操作")
        try:
            if action == "get":
                payload, _ = self._run_json(["chats", "get", conversation_id], timeout=min(20.0, max(self.command_timeout, 15.0)))
                return {"action": action, "chat": self._public_chat(payload)}
            args = ["chats", action, conversation_id]
            if action == "read":
                chat, _ = self._run_json(["chats", "get", conversation_id], timeout=min(20.0, max(self.command_timeout, 15.0)))
                version = str(chat.get("readStateVersion") or "").strip()
                if not version:
                    raise NativeWorkerError("transient", "wx 未返回会话 readStateVersion")
                args += ["--expected-version", version]
            elif action in ("mute", "unmute", "pin", "unpin"):
                args += ["--wait", "15"]
            payload, _ = self._run_json(args, timeout=min(35.0, max(self.command_timeout, 20.0)))
            self._raise_for_failed_payload(payload, "会话状态变更")
            return {"action": action, "result": payload}
        except CliFailure as exc:
            raise NativeWorkerError(classify_error(exc.code, exc.message), exc.message)

    def group_members(self, conversation_id: str, limit: int = 100) -> dict:
        conversation_id = str(conversation_id or "").strip()
        if not conversation_id:
            raise NativeWorkerError("invalid", "conversationId 不能为空")
        try:
            limit = max(1, min(200, int(limit)))
        except (TypeError, ValueError):
            raise NativeWorkerError("invalid", "limit 必须是整数")
        try:
            payload, _ = self._run_json(["groups", "members", "list", conversation_id, "--limit", str(limit)], timeout=min(25.0, max(self.command_timeout, 15.0)))
        except CliFailure as exc:
            raise NativeWorkerError(classify_error(exc.code, exc.message), exc.message)
        items = []
        for item in (payload.get("items") or [])[:limit]:
            if not isinstance(item, dict):
                continue
            member = {}
            for key in ("id", "displayName", "nickname", "roomDisplayName", "mentionName", "alias"):
                value = item.get(key)
                if isinstance(value, str) and value:
                    member[key] = value
            if member.get("id"):
                items.append(member)
        return {"items": items}

    def recall_message(self, conversation_id: str, message_id: str) -> dict:
        conversation_id = str(conversation_id or "").strip()
        message_id = str(message_id or "").strip()
        if not conversation_id or not message_id:
            raise NativeWorkerError("invalid", "conversationId 与 messageId 不能为空")
        try:
            message, _ = self._run_json(["messages", "get", conversation_id, message_id], timeout=min(20.0, max(self.command_timeout, 15.0)))
            server_id = str(message.get("serverId") or "").strip()
            if not server_id:
                raise NativeWorkerError("invalid", "wx 消息缺少 serverId，无法撤回")
            payload, _ = self._run_json(["messages", "recall", message_id, "--server-id", server_id, "--wait", "15"], timeout=min(35.0, max(self.command_timeout, 20.0)))
        except CliFailure as exc:
            raise NativeWorkerError(classify_error(exc.code, exc.message), exc.message)
        self._raise_for_failed_payload(payload, "撤回")
        return {"recalled": True, "messageId": message_id, "state": str(payload.get("state") or "completed")}

    def fetch_media(self, conversation_id: str, message_id: str, max_bytes: int = 25 * 1024 * 1024) -> dict:
        """下载一条消息的附件并返回 Base64；临时文件在返回前删除，不保留原聊天附件。"""
        if not conversation_id or not message_id:
            raise NativeWorkerError("invalid", "conversationId 与 messageId 不能为空")
        try:
            max_bytes = int(max_bytes)
        except (TypeError, ValueError):
            raise NativeWorkerError("invalid", "maxBytes 必须是整数")
        if max_bytes <= 0:
            raise NativeWorkerError("invalid", "maxBytes 必须大于 0")
        with tempfile.TemporaryDirectory(prefix="wxbridge-media-") as tmp_dir:
            target = os.path.join(tmp_dir, "attachment")
            args = ["messages", "media", conversation_id, message_id, "--output", target, "--wait", "20"]
            try:
                payload, _ = self._run_json(args, timeout=min(45.0, max(self.command_timeout, 30.0)))
            except CliFailure as exc:
                raise NativeWorkerError(classify_error(exc.code, exc.message), exc.message)
            state = str(payload.get("state") or "").lower()
            if payload.get("errorCode") or state in ("failed", "rejected", "cancelled", "canceled"):
                message = str(payload.get("errorCode") or payload.get("error") or "wx 媒体下载失败（state={}）".format(state or "未知"))
                raise NativeWorkerError(classify_error(str(payload.get("errorCode") or ""), message), message)
            saved = str(payload.get("output") or target)
            if not os.path.isfile(saved):
                raise NativeWorkerError("transient", "wx 媒体下载未产生输出文件")
            size = os.path.getsize(saved)
            if size > max_bytes:
                raise NativeWorkerError("invalid", "媒体文件超过上限 {} 字节".format(max_bytes))
            with open(saved, "rb") as fh:
                data = fh.read()
            return {
                "contentBase64": base64.b64encode(data).decode("ascii"),
                "contentType": str(payload.get("contentType") or "application/octet-stream"),
                "size": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
                "filename": str(payload.get("filename") or ""),
            }

    def fetch_avatar(self, kind: str = "contact", target: str = "") -> dict:
        """读取本账号/联系人的已保存头像并返回 Base64；本地未缓存时触发一次刷新再读取。"""
        kind = str(kind or "contact")
        target = str(target or "").strip()
        if kind not in ("self", "contact", "group"):
            raise NativeWorkerError("invalid", "kind 仅支持 self / contact / group")
        if kind != "self" and not target:
            raise NativeWorkerError("invalid", "target 不能为空")
        with tempfile.TemporaryDirectory(prefix="wxbridge-avatar-") as tmp_dir:
            output = os.path.join(tmp_dir, "avatar")
            if kind == "self":
                base_args = ["me", "avatar", "get", "--output", output]
            else:
                # 微信 daemon 要求群与联系人头像统一走 contacts avatar
                base_args = ["contacts", "avatar", target, "--output", output, "--wait", "15"]
            payload = None
            used_refresh = False
            try:
                payload, _ = self._run_json(base_args, timeout=min(35.0, max(self.command_timeout, 20.0)))
            except CliFailure as exc:
                if kind == "self":
                    raise NativeWorkerError(classify_error(exc.code, exc.message), exc.message)
                # 本地头像未缓存时 wx CLI 可能返回 media_not_cached（部分版本归为 unknown）；
                # 对联系人/群统一尝试一次刷新，再由下方轮询重试读取。
                refresh_args = ["contacts", "avatar", target, "--output", output, "--refresh", "--wait", "20"]
                try:
                    self._run_json(refresh_args, timeout=min(40.0, max(self.command_timeout, 25.0)))
                except CliFailure as refresh_exc:
                    raise NativeWorkerError(classify_error(exc.code, exc.message), exc.message)
                used_refresh = True
                if not os.path.isfile(output):
                    # 刷新任务返回成功后，daemon 写入本地缓存可能滞后；短暂轮询重试。
                    for attempt in range(4):
                        time.sleep(0.6 + attempt * 0.4)
                        try:
                            payload, _ = self._run_json(base_args, timeout=min(35.0, max(self.command_timeout, 20.0)))
                            break
                        except CliFailure as retry_exc:
                            if attempt < 3:
                                continue
                            raise NativeWorkerError(classify_error(retry_exc.code, retry_exc.message), retry_exc.message)
            if payload is not None:
                state = str(payload.get("state") or "").lower()
                if payload.get("errorCode") or state in ("failed", "rejected", "cancelled", "canceled"):
                    message = str(payload.get("errorCode") or payload.get("error") or "wx 头像获取失败（state={}）".format(state or "未知"))
                    raise NativeWorkerError(classify_error(str(payload.get("errorCode") or ""), message), message)
                saved = str(payload.get("output") or output)
            else:
                saved = output
            if not os.path.isfile(saved):
                if used_refresh and os.path.isfile(output):
                    saved = output
                else:
                    raise NativeWorkerError("transient", "wx 头像获取未产生输出文件")
            size = os.path.getsize(saved)
            if size <= 0 or size > 10 * 1024 * 1024:
                raise NativeWorkerError("invalid", "头像文件大小异常")
            with open(saved, "rb") as fh:
                data = fh.read()
            if data.startswith(b"\x89PNG\r\n\x1a\n"):
                content_type = "image/png"
            elif data.startswith(b"\xff\xd8\xff"):
                content_type = "image/jpeg"
            elif data.startswith((b"GIF87a", b"GIF89a")):
                content_type = "image/gif"
            elif data[:4] == b"RIFF" and data[8:12] == b"WEBP":
                content_type = "image/webp"
            else:
                content_type = "application/octet-stream"
            return {
                "contentBase64": base64.b64encode(data).decode("ascii"),
                "contentType": content_type,
                "size": len(data),
            }

# --------------------------------------------------------------------------- #
# 纯路由分发（stdio 请求与测试共用；不依赖 HTTP / 鉴权）
# --------------------------------------------------------------------------- #


def _error_body(code: str, message: str) -> dict:
    return {"ok": False, "error": {"code": code, "message": message}}


def _dispatch_get(driver, path: str):
    if path == "/health":
        try:
            healthy, account = driver.health()
        except Exception as exc:
            healthy, account = False, {}
            stderr_log("warn: health 检查失败：{}".format(exc))
        if not healthy:
            return 503, {
                "ok": False,
                "version": PROTOCOL_VERSION,
                "driver": driver.name,
                "error": {"code": "offline", "message": "wx-bridge 原生内核 账号未在线或 daemon 不可用"},
            }
        return 200, {
            "ok": True,
            "version": PROTOCOL_VERSION,
            "driver": driver.name,
            "account": account or {},
            "capabilities": {
                **SOCIAL_CAPABILITIES,
                "friendRequestRemoteReject": bool(
                    getattr(driver, "supports_friend_reject", lambda: False)()
                ),
                "friendRequestRemoteCancel": False,
                "nativeExtensions": native_protocol_capabilities(),
            },
        }
    if path == "/stickers":
        try:
            result = driver.list_stickers()
            return 200, {"ok": True, **(result or {})}
        except NativeWorkerError as exc:
            return 200, _error_body(exc.code, exc.message)
        except Exception as exc:
            return 200, _error_body("transient", str(exc))
    return 404, _error_body("unsupported", "not found")


def _dispatch_post(driver, path: str, body: dict):
    if path in SOCIAL_PATHS or path in NATIVE_PATHS:
        domain = path.rsplit("/", 1)[-1]
        action = str(body.get("action") or "").strip()
        payload = body.get("payload")
        if not isinstance(payload, dict):
            payload = {k: v for k, v in body.items() if k != "action"}
        try:
            if path in NATIVE_PATHS:
                result = execute_native(driver, domain, action, payload)
            else:
                result = execute_social(driver, domain, action, payload)
            return 200, {"ok": True, "action": action, "result": result}
        except (SocialActionError, NativeWorkerError, CliFailure) as exc:
            return 200, _error_body(exc.code, exc.message)
        except Exception as exc:
            return 200, _error_body("transient", str(exc))
    if path == "/stickers/preview":
        sticker_id = str(body.get("id") or "").strip()
        prepared_id = str(body.get("preparedId") or "").strip()
        contact_sheet = body.get("contactSheet") is True
        if bool(sticker_id) == bool(prepared_id):
            return 200, _error_body("invalid", "id 与 preparedId 必须且只能提供一个")
        if not hasattr(driver, "preview_sticker"):
            return 200, _error_body("unsupported", "当前驱动不支持表情预览")
        try:
            preview = driver.preview_sticker(sticker_id, prepared_id, contact_sheet)
            return 200, {"ok": True, "preview": preview}
        except NativeWorkerError as exc:
            return 200, _error_body(exc.code, exc.message)
        except Exception as exc:
            return 200, _error_body("transient", str(exc))
    if path == "/chats":
        if not hasattr(driver, "chat_action"):
            return 200, _error_body("unsupported", "当前驱动不支持会话状态操作")
        try:
            result = driver.chat_action(str(body.get("conversationId") or ""), str(body.get("action") or "get"))
            return 200, {"ok": True, **(result or {})}
        except NativeWorkerError as exc:
            return 200, _error_body(exc.code, exc.message)
        except Exception as exc:
            return 200, _error_body("transient", str(exc))
    if path == "/group-members":
        if not hasattr(driver, "group_members"):
            return 200, _error_body("unsupported", "当前驱动不支持群成员读取")
        try:
            result = driver.group_members(str(body.get("conversationId") or ""), body.get("limit", 100))
            return 200, {"ok": True, **(result or {})}
        except NativeWorkerError as exc:
            return 200, _error_body(exc.code, exc.message)
        except Exception as exc:
            return 200, _error_body("transient", str(exc))
    if path == "/messages/recall":
        if not hasattr(driver, "recall_message"):
            return 200, _error_body("unsupported", "当前驱动不支持消息撤回")
        try:
            result = driver.recall_message(str(body.get("conversationId") or ""), str(body.get("messageId") or ""))
            return 200, {"ok": True, **(result or {})}
        except NativeWorkerError as exc:
            return 200, _error_body(exc.code, exc.message)
        except Exception as exc:
            return 200, _error_body("transient", str(exc))
    if path == "/media":
        conversation_id = str(body.get("conversationId") or "").strip()
        message_id = str(body.get("messageId") or "").strip()
        if not conversation_id or not message_id:
            return 200, _error_body("invalid", "conversationId 与 messageId 不能为空")
        if not hasattr(driver, "fetch_media"):
            return 200, _error_body("unsupported", "当前驱动不支持媒体下载")
        try:
            media = driver.fetch_media(conversation_id, message_id, body.get("maxBytes", 25 * 1024 * 1024))
            return 200, {"ok": True, "media": media}
        except NativeWorkerError as exc:
            return 200, _error_body(exc.code, exc.message)
        except Exception as exc:
            return 200, _error_body("transient", str(exc))
    if path == "/avatar":
        kind = str(body.get("kind") or "contact")
        target = str(body.get("target") or "").strip()
        if not hasattr(driver, "fetch_avatar"):
            return 200, _error_body("unsupported", "当前驱动不支持头像获取")
        try:
            avatar = driver.fetch_avatar(kind=kind, target=target)
            return 200, {"ok": True, "avatar": avatar}
        except NativeWorkerError as exc:
            return 200, _error_body(exc.code, exc.message)
        except Exception as exc:
            return 200, _error_body("transient", str(exc))
    conversation_id = str(body.get("conversationId") or "").strip()
    native_send = body.get("nativeSend")
    native_forward = body.get("nativeForward")
    if native_send is not None or native_forward is not None:
        if not conversation_id:
            return 200, _error_body("invalid", "conversationId 不能为空")
        if native_send is not None and native_forward is not None:
            return 200, _error_body("invalid", "nativeSend 与 nativeForward 不能同时提供")
        try:
            if native_send is not None:
                if not hasattr(driver, "send_native"):
                    return 200, _error_body("unsupported", "当前驱动不支持高级发送")
                result = driver.send_native(conversation_id, native_send, str(body.get("requestId") or ""))
            else:
                if not hasattr(driver, "forward_messages"):
                    return 200, _error_body("unsupported", "当前驱动不支持消息转发")
                result = driver.forward_messages(conversation_id, native_forward, str(body.get("requestId") or ""))
            return 200, {"ok": True, **(result or {})}
        except NativeWorkerError as exc:
            return 200, _error_body(exc.code, exc.message)
        except Exception as exc:
            return 200, _error_body("transient", str(exc))
    content = body.get("content")
    content = content if isinstance(content, str) else ""
    kind = str(body.get("kind") or "text")
    media_path = body.get("mediaPath")
    media_path = media_path if isinstance(media_path, str) else ""
    if not conversation_id:
        return 200, _error_body("invalid", "conversationId 不能为空")
    if kind == "text" and not content:
        return 200, _error_body("invalid", "文本消息内容不能为空")
    if kind not in ("text", "sticker", "image", "file", "voice", "video"):
        return 200, _error_body("unsupported", "仅支持发送 text / sticker / image / file / voice / video 消息")
    sticker_id = body.get("stickerId")
    sticker_id = sticker_id if isinstance(sticker_id, str) else ""
    sticker_pack = body.get("stickerPack")
    sticker_pack = sticker_pack if isinstance(sticker_pack, str) else ""
    if kind == "sticker" and not sticker_id.strip():
        return 200, _error_body("invalid", "表情消息必须提供 stickerId")
    if kind in ("image", "file", "voice", "video") and (not media_path or not os.path.isfile(media_path)):
        return 200, _error_body("invalid", "媒体文件不存在或未提供 mediaPath")
    send_options = {}
    for key in ("quoteMessageId", "quoteServerId", "quoteText", "quoteOccurrence", "mentions", "mentionAll"):
        if key in body:
            send_options[key] = body.get(key)
    try:
        result = driver.send(
            conversation_id,
            content,
            str(body.get("requestId") or ""),
            kind=kind,
            media_path=media_path,
            sticker_id=sticker_id,
            sticker_pack=sticker_pack,
            options=send_options,
        )
        return 200, {"ok": True, **(result or {})}
    except NativeWorkerError as exc:
        return 200, _error_body(exc.code, exc.message)
    except Exception as exc:
        return 200, _error_body("transient", str(exc))


def dispatch_request(driver, method: str, path: str, body=None):
    """纯路由分发：返回 (status, body)，路径/返回体与旧接口保持一致。"""
    normalized = str(method or "").strip().upper()
    if not isinstance(path, str) or not path.strip():
        return 400, _error_body("invalid", "path must be a non-empty string")
    route = path.split("?", 1)[0]
    if normalized == "GET":
        return _dispatch_get(driver, route)
    if normalized == "POST":
        if route not in POST_PATHS + SOCIAL_PATHS + NATIVE_PATHS:
            return 404, _error_body("unsupported", "not found")
        if body is None:
            body = {}
        if not isinstance(body, dict):
            return 400, _error_body("invalid", "invalid JSON body")
        return _dispatch_post(driver, route, body)
    return 400, _error_body("invalid", "method must be GET or POST")


class NativeWorkerApp:
    """与传输无关的路由分发器；stdio 请求与测试共用。"""

    def __init__(self, driver) -> None:
        self.driver = driver
        self.hub = driver.hub

    def dispatch(self, method: str, path: str, body=None):
        return dispatch_request(self.driver, method, path, body)


# --------------------------------------------------------------------------- #
# stdio 输出、ack 等待与 Worker 运行时
# --------------------------------------------------------------------------- #


class _PendingAck:
    __slots__ = ("event_id", "cursor", "waiter", "acked", "error")

    def __init__(self, event_id: str, cursor: str) -> None:
        self.event_id = event_id
        self.cursor = cursor
        self.waiter = threading.Event()
        self.acked = False
        self.error = None


class AckTracker:
    """线程安全的待 ack 事件表；ack 只唤醒等待者，由等待线程决定是否提交游标。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pending = {}

    def register(self, event_id: str, cursor: str) -> _PendingAck:
        pending = _PendingAck(event_id, cursor)
        with self._lock:
            self._pending[event_id] = pending
        return pending

    def wait(self, event_id: str, timeout: float) -> None:
        with self._lock:
            pending = self._pending.get(event_id)
        if pending is None:
            raise EventDeliveryError("ack state missing")
        signaled = pending.waiter.wait(timeout)
        with self._lock:
            self._pending.pop(event_id, None)
        if pending.acked:
            return
        if signaled:
            raise EventDeliveryError(pending.error or "event delivery cancelled")
        raise EventAckTimeout("event ack timeout after {:.3f}s".format(timeout))

    def ack(self, event_id=None, cursor=None) -> int:
        if event_id is None and cursor is None:
            return 0
        targets = []
        with self._lock:
            for pending in self._pending.values():
                if event_id is not None and pending.event_id != event_id:
                    continue
                if cursor is not None and pending.cursor != cursor:
                    continue
                targets.append(pending)
            for pending in targets:
                pending.acked = True
                pending.waiter.set()
        return len(targets)

    def cancel_pending(self, event_id: str, reason: str) -> None:
        with self._lock:
            pending = self._pending.pop(event_id, None)
        if pending is not None and not pending.acked:
            pending.error = reason
            pending.waiter.set()

    def cancel_all(self, reason: str) -> None:
        with self._lock:
            pending_list = list(self._pending.values())
            self._pending.clear()
        for pending in pending_list:
            if not pending.acked:
                pending.error = reason
                pending.waiter.set()

    def pending_count(self) -> int:
        with self._lock:
            return len(self._pending)


class StdioTransport:
    """stdout JSON 行写出与带游标事件的 ack 等待。"""

    def __init__(self, output_stream, ack_timeout=DEFAULT_EVENT_ACK_TIMEOUT, on_output_failure=None) -> None:
        self._output = output_stream
        self._ack_timeout = float(ack_timeout)
        self._on_output_failure = on_output_failure
        self._write_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._acks = AckTracker()
        self._failed = False
        self._closed = False
        self._failure_logged = False

    @property
    def acks(self) -> AckTracker:
        return self._acks

    @property
    def output_failed(self) -> bool:
        with self._state_lock:
            return self._failed

    @property
    def closed(self) -> bool:
        with self._state_lock:
            return self._closed

    def close(self, reason: str = "closed") -> None:
        with self._state_lock:
            self._closed = True
        self._acks.cancel_all(reason)

    def acknowledge(self, event_id=None, cursor=None) -> int:
        if event_id is not None:
            event_id = str(event_id).strip() or None
        if cursor is not None:
            cursor = str(cursor).strip() or None
        if event_id is None and cursor is None:
            return 0
        return self._acks.ack(event_id=event_id, cursor=cursor)

    def write_message(self, obj: dict) -> bool:
        """线程安全写一行 JSON 并 flush；失败只记录一次日志并回调，不重试刷屏。"""
        failure = None
        with self._write_lock:
            if self._failed or self._closed:
                return False
            try:
                raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
                self._output.write(raw + "\n")
                self._output.flush()
                return True
            except Exception as exc:
                with self._state_lock:
                    if self._closed:
                        return False
                    self._failed = True
                    log_needed = not self._failure_logged
                    self._failure_logged = True
                    handler = self._on_output_failure
                failure = (exc, log_needed, handler)
        if failure is not None:
            exc, log_needed, handler = failure
            if log_needed:
                try:
                    stderr_log("warn: stdout 写入失败，停止 worker：{}".format(exc))
                except Exception:
                    pass
            if handler is not None:
                try:
                    handler(exc)
                except Exception:
                    pass
        return False

    def emit_event(self, event: str, data: dict, cursor=None) -> None:
        if event not in EVENT_NAMES:
            raise ValueError("unsupported event: {}".format(event))
        if self.closed or self.output_failed:
            raise EventDeliveryError("event transport unavailable")
        event_id = "evt-" + uuid.uuid4().hex
        envelope = {"type": "event", "eventId": event_id, "event": event, "data": data}
        cursor_text = None
        if cursor is not None:
            cursor_text = str(cursor).strip() or None
        if cursor_text is not None:
            envelope["cursor"] = cursor_text
            self._acks.register(event_id, cursor_text)
        if not self.write_message(envelope):
            if cursor_text is not None:
                self._acks.cancel_pending(event_id, "stdout write failed")
            raise EventDeliveryError("stdout write failed")
        if cursor_text is None:
            return
        # 在调用线程（watcher 线程）内阻塞等待 ack；超时/取消/断开抛错，调用方不得保存游标。
        self._acks.wait(event_id, self._ack_timeout)


class StdioWorkerRuntime:
    """单账号 Worker 的 stdin/stdout JSON 行运行时。"""

    def __init__(
        self,
        driver,
        input_stream=None,
        output_stream=None,
        ack_timeout=DEFAULT_EVENT_ACK_TIMEOUT,
    ) -> None:
        self.driver = driver
        self.hub = driver.hub
        self.input_stream = input_stream if input_stream is not None else sys.stdin
        self.output_stream = output_stream if output_stream is not None else sys.stdout
        self.app = NativeWorkerApp(driver)
        self.transport = StdioTransport(
            self.output_stream,
            ack_timeout=ack_timeout,
            on_output_failure=self._on_output_failure,
        )
        self.hub.set_publisher(self.transport.emit_event)
        self._input_queue = queue.Queue()
        self._stop_event = threading.Event()
        self._shutdown_lock = threading.Lock()
        self._shutdown_reason = None
        self._shutdown_done = False
        self._active_cond = threading.Condition()
        self._active_requests = 0
        self._signal_handlers = {}
        self._reader_thread = None

    @property
    def stop_event(self) -> threading.Event:
        return self._stop_event

    def request_stop(self, reason: str = "stop") -> None:
        with self._shutdown_lock:
            if self._shutdown_reason is None:
                self._shutdown_reason = reason
        self._stop_event.set()

    def _on_output_failure(self, exc) -> None:
        self.request_stop("stdout_write_failed")

    def _install_signal_handlers(self) -> None:
        if threading.current_thread() is not threading.main_thread():
            return

        def handle(signum, _frame):
            self.request_stop("sigterm" if signum == signal.SIGTERM else "signal")

        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                previous = signal.getsignal(sig)
                signal.signal(sig, handle)
                self._signal_handlers[sig] = previous
            except Exception:
                pass

    def _restore_signal_handlers(self) -> None:
        if not self._signal_handlers:
            return
        for sig, previous in list(self._signal_handlers.items()):
            try:
                signal.signal(sig, previous)
            except Exception:
                pass
        self._signal_handlers.clear()

    def _read_input(self) -> None:
        try:
            while True:
                line = self.input_stream.readline()
                if line == "":
                    self._input_queue.put(("eof", None))
                    return
                self._input_queue.put(("line", line))
        except Exception as exc:
            self._input_queue.put(("error", str(exc)))

    def _handle_input_line(self, line: str) -> None:
        text = (line or "").strip()
        if not text:
            return
        try:
            message = json.loads(text)
        except Exception:
            stderr_log("warn: 忽略无法解析的 stdin JSON 行")
            return
        if not isinstance(message, dict):
            stderr_log("warn: 忽略非对象 stdin JSON 行")
            return
        self._handle_input_object(message)

    def _handle_input_object(self, message: dict) -> None:
        msg_type = message.get("type")
        if msg_type in ("ack", "event_ack"):
            self._handle_ack(message)
            return
        if msg_type not in (None, "request"):
            stderr_log("warn: 忽略未知 type 的 stdin 消息：{}".format(str(msg_type)[:40]))
            return
        request_id = message.get("id")
        if not isinstance(request_id, str) or not request_id.strip():
            stderr_log("warn: 忽略缺少有效 id 的请求")
            return
        method = message.get("method")
        if not isinstance(method, str) or method.strip().upper() not in ("GET", "POST"):
            self._write_response(request_id, 400, _error_body("invalid", "method must be GET or POST"))
            return
        path = message.get("path")
        if not isinstance(path, str) or not path.strip():
            self._write_response(request_id, 400, _error_body("invalid", "path must be a non-empty string"))
            return
        self._start_request(request_id, method.strip().upper(), path, message.get("body"))

    def _handle_ack(self, message: dict) -> None:
        event_id = message.get("eventId")
        if event_id is None:
            event_id = message.get("id")
        cursor = message.get("cursor")
        if event_id is not None and not isinstance(event_id, (str, int)):
            event_id = None
        if cursor is not None and not isinstance(cursor, (str, int)):
            cursor = None
        if event_id is None and cursor is None:
            stderr_log("warn: 忽略缺少 eventId/cursor 的 ack")
            return
        self.transport.acknowledge(event_id=event_id, cursor=cursor)

    def _write_response(self, request_id: str, status: int, body: dict) -> None:
        self.transport.write_message({
            "type": "response",
            "id": request_id,
            "status": int(status),
            "body": body,
        })

    def handle_request(self, request_id: str, method: str, path: str, body=None) -> None:
        try:
            status, response_body = self.app.dispatch(method, path, body)
        except Exception as exc:
            stderr_log("warn: 请求处理异常：{}".format(exc))
            status, response_body = 500, _error_body("transient", str(exc))
        self._write_response(request_id, status, response_body)

    def _run_request(self, request_id: str, method: str, path: str, body) -> None:
        try:
            self.handle_request(request_id, method, path, body)
        finally:
            with self._active_cond:
                self._active_requests -= 1
                self._active_cond.notify_all()

    def _start_request(self, request_id: str, method: str, path: str, body) -> None:
        with self._active_cond:
            self._active_requests += 1
        thread = threading.Thread(
            target=self._run_request,
            args=(request_id, method, path, body),
            name="wx-bridge-native-worker-request",
            daemon=True,
        )
        try:
            thread.start()
        except Exception as exc:
            stderr_log("warn: 无法启动请求线程：{}".format(exc))
            with self._active_cond:
                self._active_requests -= 1
                self._active_cond.notify_all()

    def _wait_for_requests(self, timeout: float) -> bool:
        deadline = time.monotonic() + max(0.0, timeout)
        with self._active_cond:
            while self._active_requests > 0:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._active_cond.wait(remaining)
            return True

    def shutdown(self) -> None:
        with self._shutdown_lock:
            if self._shutdown_done:
                return
            self._shutdown_done = True
        self._stop_event.set()
        self.transport.close("worker stopping")
        try:
            self.driver.stop()
        except Exception:
            pass
        threads = list(getattr(self.driver, "_threads", []) or [])
        deadline = time.monotonic() + 3.0
        for thread in threads:
            if thread is threading.current_thread():
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                thread.join(timeout=remaining)
            except Exception:
                pass

    def run(self) -> int:
        self._install_signal_handlers()
        try:
            if not self.transport.write_message({"type": "ready"}):
                return 0
            self.driver.start()
            self._reader_thread = threading.Thread(
                target=self._read_input,
                name="wx-bridge-native-worker-stdin",
                daemon=True,
            )
            self._reader_thread.start()
            while not self._stop_event.is_set():
                try:
                    kind, payload = self._input_queue.get(timeout=0.1)
                except queue.Empty:
                    continue
                if kind == "eof":
                    self.request_stop("stdin_eof")
                    break
                if kind == "error":
                    stderr_log("warn: 读取 stdin 失败：{}".format(payload))
                    self.request_stop("stdin_error")
                    break
                self._handle_input_line(payload)
            if self._shutdown_reason == "stdin_eof" and not self.transport.output_failed:
                self._wait_for_requests(2.0)
            return 0
        except KeyboardInterrupt:
            self.request_stop("sigint")
            return 0
        finally:
            self.shutdown()
            self._restore_signal_handlers()


def _configure_stdio() -> None:
    try:
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="strict", newline="\n")
    except Exception:
        pass


def default_cursor_file() -> str:
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "wx-bridge-native", "cursor")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="wx-bridge Native Worker：按账号隔离的 stdio JSON 行适配器（wx 原生内核 CLI 协议 / MIT Rust）"
    )
    parser.add_argument("--wx-bin", default=os.environ.get("WX_BRIDGE_NATIVE_BIN", "wx"), help="wx-bridge 原生内核 `wx` 可执行文件路径")
    parser.add_argument("--server-url", default=os.environ.get("WX_BRIDGE_NATIVE_URL", "http://127.0.0.1:18990"), help="wx-bridge 原生内核 daemon URL")
    parser.add_argument("--token-file", default=os.environ.get("WX_BRIDGE_NATIVE_TOKEN_FILE", ""), help="wx daemon API token 文件（也给 wx CLI 用；也可用 WX_BRIDGE_NATIVE_TOKEN 环境变量）")
    parser.add_argument("--account", default=os.environ.get("WX_BRIDGE_NATIVE_ACCOUNT", "wxbridge"), help="wx-bridge 原生内核 账号 ID 或 alias")
    parser.add_argument("--cursor-file", default=os.environ.get("WX_BRIDGE_NATIVE_CURSOR_FILE", default_cursor_file()), help="消息事件游标文件，用于重连后续读")
    parser.add_argument("--stdio", action="store_true", default=True, help="使用 stdio JSON 行协议（默认且唯一模式）")
    parser.add_argument("--poll-interval", type=float, default=4.0, help="账号在线状态轮询间隔（秒）")
    parser.add_argument("--command-timeout", type=float, default=15.0, help="单次 wx CLI 命令超时（秒）")
    parser.add_argument("--event-ack-timeout", type=float, default=DEFAULT_EVENT_ACK_TIMEOUT, help="带 cursor 的事件等待核心 ack 的超时（秒）")
    args = parser.parse_args(argv)
    if args.event_ack_timeout <= 0:
        parser.error("--event-ack-timeout 必须大于 0")
    return args


def main(argv=None) -> int:
    args = parse_args(argv)
    _configure_stdio()
    cursor = args.cursor_file
    if cursor:
        directory = os.path.dirname(os.path.abspath(cursor))
        try:
            os.makedirs(directory, exist_ok=True)
        except Exception as exc:
            stderr_log("warn: 无法创建游标目录：{}".format(exc))
    hub = EventHub()
    driver = NativeCoreDriver(
        hub,
        wx_bin=args.wx_bin,
        server_url=args.server_url,
        token_file=args.token_file,
        account=args.account,
        cursor_file=cursor,
        poll_interval=args.poll_interval,
        command_timeout=args.command_timeout,
    )
    runtime = StdioWorkerRuntime(driver, ack_timeout=args.event_ack_timeout)
    try:
        return runtime.run()
    except KeyboardInterrupt:
        runtime.request_stop("sigint")
        return 0
    finally:
        runtime.shutdown()


if __name__ == "__main__":
    sys.exit(main())
