#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wx-bridge Native API Protocol v1 适配器：wx-bridge 原生内核 原生协议（MIT，Rust）。

wx-bridge 原生内核 的 `wx` CLI/daemon 负责真实微信协议；本进程只把它的 CLI JSON 流
翻译成 wx-bridge Native API Protocol v1：

    python3 native_api.py \\
      --wx-bin /path/to/wx --account wxbridge \\
      --server-url http://127.0.0.1:18990 --token-file /path/to/wx-bridge-native.token \\
      --port 8791 --api-key "<SIDE CAR KEY>"

端点（由 wx-bridge 核心主动连接）：
    GET  /health             健康检查 + 账号信息
    GET  /events             SSE：message / status
    POST /messages           发送文本/表情/图片/文件/语音/视频（支持引用、@成员）
    POST /media              按需下载消息附件（含 47 表情包原文件）
    POST /avatar             读取头像
    GET  /stickers           已保存表情列表（稳定 ID）
    POST /stickers/preview   已保存表情的 PNG 预览
    POST /chats              会话信息与状态（get/read/unread/mute/unmute/pin/unpin）
    POST /group-members      群成员列表
    POST /messages/recall    撤回自己发送的消息
    POST /contacts           联系人/好友/标签动作
    POST /friend-requests    好友申请动作（拒绝/取消为本地清理并明确 remoteApplied=false）
    POST /moments            朋友圈读/互动/发帖/媒体/通知动作
    POST /groups             群组读取/管理/成员/公告/置顶/二维码动作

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
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from social import SocialActionError, execute_social
from native_protocol import capabilities as native_protocol_capabilities, execute_native

PROTOCOL_VERSION = "1.1"
DRIVER_NAME = "wx-bridge-native"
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
NATIVE_PATHS = ("/native/me", "/native/favorites", "/native/transfers", "/native/miniprogram", "/native/messages", "/native/account-operations")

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
    print("[wx-bridge-native-api]", *parts, file=sys.stderr, flush=True)


def format_sse(event: str, data: dict) -> str:
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    return "event: {}\ndata: {}\n\n".format(event, payload)


class EventHub:
    """把 watcher 线程的事件广播给所有 SSE 客户端。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._subscribers = []

    def subscribe(self):
        q = queue.Queue(maxsize=1000)
        with self._lock:
            self._subscribers.append(q)
        return q

    def unsubscribe(self, q) -> None:
        with self._lock:
            if q in self._subscribers:
                self._subscribers.remove(q)

    def publish(self, event: str, data: dict) -> None:
        frame = format_sse(event, data)
        with self._lock:
            subscribers = list(self._subscribers)
        for q in subscribers:
            try:
                q.put_nowait(frame)
            except queue.Full:
                # 慢消费者：丢弃最旧一帧，避免 watcher 阻塞。
                try:
                    q.get_nowait()
                    q.put_nowait(frame)
                except Exception:
                    pass


class NativeApiSendError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class CliFailure(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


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

    def _publish_message(self, message: dict) -> None:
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
        self.hub.publish("message", event)

    @staticmethod
    def _cursor_digits(value):
        if isinstance(value, bool) or value is None:
            return None
        text = str(value).strip()
        return text if text.isdigit() else None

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
            return self._cursor_digits(payload.get("cursor"))
        return None

    def _save_committed_cursor(self, cursor: str) -> None:
        if not self.cursor_file or not self._cursor_digits(cursor):
            return
        directory = os.path.dirname(os.path.abspath(self.cursor_file))
        os.makedirs(directory, exist_ok=True)
        temp = self.cursor_file + ".tmp"
        with open(temp, "w", encoding="utf-8") as fh:
            json.dump({"cursor": cursor}, fh)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.chmod(temp, 0o600)
        except Exception:
            pass
        os.replace(temp, self.cursor_file)

    def _newest_event_cursor(self):
        """首次启动时以当前最新事件为起点，之后只由本 Native API 提交已消费游标。"""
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
                        self.hub.publish("social", {"kind": event_kind, "data": data})
                        if event_cursor:
                            self._save_committed_cursor(event_cursor)
                            committed = event_cursor
                        continue
                    if event_kind not in ("message.committed", "message.recalled"):
                        if event_cursor:
                            self._save_committed_cursor(event_cursor)
                            committed = event_cursor
                        continue
                    data = event.get("data") or {}
                    message_id = data.get("messageId")
                    if not message_id:
                        stderr_log("warn: 消息事件缺少 messageId，保留旧游标重试")
                        break
                    message = self._fetch_message(str(message_id))
                    if message is None and event_kind == "message.recalled":
                        observed_at = str(data.get("observedAt") or datetime.now().astimezone().isoformat())
                        message = {
                            "id": str(message_id),
                            "threadId": str(data.get("threadId") or ""),
                            "peerId": str(data.get("threadId") or ""),
                            "senderId": str(data.get("threadId") or ""),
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
                        observed_at = str(data.get("observedAt") or datetime.now().astimezone().isoformat())
                        message["recall"] = {"observedAt": observed_at, "replacementText": "消息已撤回"}
                    try:
                        self._publish_message(message)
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
                        if proc.stderr is not None:
                            tail = proc.stderr.read().strip()
                            if tail and not self._stop_event.is_set():
                                stderr_log("warn: 消息监听已退出：", tail.splitlines()[-1][:240])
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
                self.hub.publish("status", payload)
            self._online = online
            if self._stop_event.wait(self.poll_interval):
                break

    # ---- 生命周期 ----------------------------------------------------------
    def start(self) -> None:
        self._stop_event.clear()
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
        if payload.get("errorCode") or state in ("failed", "rejected", "cancelled", "canceled"):
            message = str(payload.get("errorCode") or payload.get("error") or "wx {}失败（state={}）".format(action, state or "未知"))
            raise NativeApiSendError(classify_error(str(payload.get("errorCode") or ""), message), message)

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
                raise NativeApiSendError("invalid", "stickerId 不能为空")
            args = ["stickers", "send", "--to", conversation_id, str(sticker_id)]
            if sticker_pack:
                args += ["--pack", str(sticker_pack)]
            args += ["--wait", "30"]
        elif kind == "text":
            if not content:
                raise NativeApiSendError("invalid", "content 不能为空")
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
                raise NativeApiSendError("invalid", "mediaPath 不能为空")
            if not os.path.isfile(media_path):
                raise NativeApiSendError("invalid", "媒体文件不存在")
            flag = {"image": "--image", "file": "--file", "voice": "--voice", "video": "--video"}[kind]
            args = ["messages", "send", conversation_id, flag, media_path]
        else:
            raise NativeApiSendError("unsupported", "仅支持发送 text / sticker / image / file / voice / video 消息")
        if request_id:
            args += ["--idempotency-key", str(request_id)[:200]]
        try:
            timeout = min(45.0, max(self.command_timeout, 30.0)) if kind in ("sticker", "image", "file", "voice", "video") else min(12.0, self.command_timeout)
            payload, _ = self._run_json(args, timeout=timeout)
        except CliFailure as exc:
            raise NativeApiSendError(classify_error(exc.code, exc.message), exc.message)
        self._raise_for_failed_payload(payload, "发送")
        message_id = payload.get("serverId") or payload.get("id") or payload.get("localMessageId") or payload.get("messageId")
        if not message_id:
            raise NativeApiSendError("transient", "wx 已返回但缺少可用的消息 ID")
        return {"messageId": str(message_id)}

    def list_stickers(self) -> dict:
        """列出已保存表情包的稳定 ID 与说明（不返回本地路径/账号信息）。"""
        try:
            payload, _ = self._run_json(["stickers", "list"], timeout=min(20.0, max(self.command_timeout, 15.0)))
        except CliFailure as exc:
            raise NativeApiSendError(classify_error(exc.code, exc.message), exc.message)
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

    def preview_sticker(self, sticker_id: str) -> dict:
        """把已保存表情转为展示用 PNG（不保存新表情、不发送）。"""
        sticker_id = str(sticker_id or "").strip()
        if not sticker_id:
            raise NativeApiSendError("invalid", "stickerId 不能为空")
        with tempfile.TemporaryDirectory(prefix="wxbridge-sticker-preview-") as tmp_dir:
            output = os.path.join(tmp_dir, "preview.png")
            payload = None
            for attempt in range(5):
                try:
                    payload, _ = self._run_json(["stickers", "preview", sticker_id, "--output", output], timeout=min(35.0, max(self.command_timeout, 20.0)))
                    break
                except CliFailure as exc:
                    message = str(exc.message or "")
                    lowered = message.lower()
                    # 新保存/尚未生成视觉预览的表情：首次调用会触发后台准备，短暂重试即可拿到 PNG。
                    if attempt < 4 and ("preview unavailable" in lowered or "download it first" in lowered):
                        time.sleep(0.8 + attempt * 0.8)
                        continue
                    raise NativeApiSendError(classify_error(exc.code, message), message)
            if payload is None:
                raise NativeApiSendError("transient", "wx 表情预览未返回结果")
            self._raise_for_failed_payload(payload, "表情预览")
            saved = str(payload.get("output") or output)
            if not os.path.isfile(saved):
                raise NativeApiSendError("transient", "wx 表情预览未产生输出文件")
            size = os.path.getsize(saved)
            if size <= 0 or size > 10 * 1024 * 1024:
                raise NativeApiSendError("invalid", "表情预览文件大小异常")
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
            raise NativeApiSendError("invalid", "conversationId 不能为空")
        if action not in ("get", "read", "unread", "mute", "unmute", "pin", "unpin"):
            raise NativeApiSendError("invalid", "不支持的会话操作")
        try:
            if action == "get":
                payload, _ = self._run_json(["chats", "get", conversation_id], timeout=min(20.0, max(self.command_timeout, 15.0)))
                return {"action": action, "chat": self._public_chat(payload)}
            args = ["chats", action, conversation_id]
            if action == "read":
                chat, _ = self._run_json(["chats", "get", conversation_id], timeout=min(20.0, max(self.command_timeout, 15.0)))
                version = str(chat.get("readStateVersion") or "").strip()
                if not version:
                    raise NativeApiSendError("transient", "wx 未返回会话 readStateVersion")
                args += ["--expected-version", version]
            elif action in ("mute", "unmute", "pin", "unpin"):
                args += ["--wait", "15"]
            payload, _ = self._run_json(args, timeout=min(35.0, max(self.command_timeout, 20.0)))
            self._raise_for_failed_payload(payload, "会话状态变更")
            return {"action": action, "result": payload}
        except CliFailure as exc:
            raise NativeApiSendError(classify_error(exc.code, exc.message), exc.message)

    def group_members(self, conversation_id: str, limit: int = 100) -> dict:
        conversation_id = str(conversation_id or "").strip()
        if not conversation_id:
            raise NativeApiSendError("invalid", "conversationId 不能为空")
        try:
            limit = max(1, min(200, int(limit)))
        except (TypeError, ValueError):
            raise NativeApiSendError("invalid", "limit 必须是整数")
        try:
            payload, _ = self._run_json(["groups", "members", "list", conversation_id, "--limit", str(limit)], timeout=min(25.0, max(self.command_timeout, 15.0)))
        except CliFailure as exc:
            raise NativeApiSendError(classify_error(exc.code, exc.message), exc.message)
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
            raise NativeApiSendError("invalid", "conversationId 与 messageId 不能为空")
        try:
            message, _ = self._run_json(["messages", "get", conversation_id, message_id], timeout=min(20.0, max(self.command_timeout, 15.0)))
            server_id = str(message.get("serverId") or "").strip()
            if not server_id:
                raise NativeApiSendError("invalid", "wx 消息缺少 serverId，无法撤回")
            payload, _ = self._run_json(["messages", "recall", message_id, "--server-id", server_id, "--wait", "15"], timeout=min(35.0, max(self.command_timeout, 20.0)))
        except CliFailure as exc:
            raise NativeApiSendError(classify_error(exc.code, exc.message), exc.message)
        self._raise_for_failed_payload(payload, "撤回")
        return {"recalled": True, "messageId": message_id, "state": str(payload.get("state") or "completed")}

    def fetch_media(self, conversation_id: str, message_id: str, max_bytes: int = 25 * 1024 * 1024) -> dict:
        """下载一条消息的附件并返回 Base64；临时文件在返回前删除，不保留原聊天附件。"""
        if not conversation_id or not message_id:
            raise NativeApiSendError("invalid", "conversationId 与 messageId 不能为空")
        try:
            max_bytes = int(max_bytes)
        except (TypeError, ValueError):
            raise NativeApiSendError("invalid", "maxBytes 必须是整数")
        if max_bytes <= 0:
            raise NativeApiSendError("invalid", "maxBytes 必须大于 0")
        with tempfile.TemporaryDirectory(prefix="wxbridge-media-") as tmp_dir:
            target = os.path.join(tmp_dir, "attachment")
            args = ["messages", "media", conversation_id, message_id, "--output", target, "--wait", "20"]
            try:
                payload, _ = self._run_json(args, timeout=min(45.0, max(self.command_timeout, 30.0)))
            except CliFailure as exc:
                raise NativeApiSendError(classify_error(exc.code, exc.message), exc.message)
            state = str(payload.get("state") or "").lower()
            if payload.get("errorCode") or state in ("failed", "rejected", "cancelled", "canceled"):
                message = str(payload.get("errorCode") or payload.get("error") or "wx 媒体下载失败（state={}）".format(state or "未知"))
                raise NativeApiSendError(classify_error(str(payload.get("errorCode") or ""), message), message)
            saved = str(payload.get("output") or target)
            if not os.path.isfile(saved):
                raise NativeApiSendError("transient", "wx 媒体下载未产生输出文件")
            size = os.path.getsize(saved)
            if size > max_bytes:
                raise NativeApiSendError("invalid", "媒体文件超过上限 {} 字节".format(max_bytes))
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
            raise NativeApiSendError("invalid", "kind 仅支持 self / contact / group")
        if kind != "self" and not target:
            raise NativeApiSendError("invalid", "target 不能为空")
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
                    raise NativeApiSendError(classify_error(exc.code, exc.message), exc.message)
                # 本地头像未缓存时 wx CLI 可能返回 media_not_cached（部分版本归为 unknown）；
                # 对联系人/群统一尝试一次刷新，再由下方轮询重试读取。
                refresh_args = ["contacts", "avatar", target, "--output", output, "--refresh", "--wait", "20"]
                try:
                    self._run_json(refresh_args, timeout=min(40.0, max(self.command_timeout, 25.0)))
                except CliFailure as refresh_exc:
                    raise NativeApiSendError(classify_error(exc.code, exc.message), exc.message)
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
                            raise NativeApiSendError(classify_error(retry_exc.code, retry_exc.message), retry_exc.message)
            if payload is not None:
                state = str(payload.get("state") or "").lower()
                if payload.get("errorCode") or state in ("failed", "rejected", "cancelled", "canceled"):
                    message = str(payload.get("errorCode") or payload.get("error") or "wx 头像获取失败（state={}）".format(state or "未知"))
                    raise NativeApiSendError(classify_error(str(payload.get("errorCode") or ""), message), message)
                saved = str(payload.get("output") or output)
            else:
                saved = output
            if not os.path.isfile(saved):
                if used_refresh and os.path.isfile(output):
                    saved = output
                else:
                    raise NativeApiSendError("transient", "wx 头像获取未产生输出文件")
            size = os.path.getsize(saved)
            if size <= 0 or size > 10 * 1024 * 1024:
                raise NativeApiSendError("invalid", "头像文件大小异常")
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
# HTTP 服务
# --------------------------------------------------------------------------- #


class NativeApiApp:
    def __init__(self, driver, api_key: str = "", host: str = "127.0.0.1", port: int = 8791) -> None:
        self.driver = driver
        self.hub = driver.hub
        self.api_key = api_key
        self.host = host
        self.port = port
        self.httpd = None
        self._thread = None
        self._stop_event = threading.Event()

    def _authorized(self, header_value) -> bool:
        if not self.api_key:
            return True
        if not header_value:
            return False
        # 常量时间比较，避免简单计时旁路
        import hmac
        return hmac.compare_digest(header_value.strip(), "Bearer {}".format(self.api_key))

    def make_handler(self):
        app = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):
                return

            def _send_json(self, status: int, body: dict) -> None:
                raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(raw)
                self.close_connection = True

            def _check_auth(self) -> bool:
                if app._authorized(self.headers.get("Authorization")):
                    return True
                self._send_json(401, {"ok": False, "error": {"code": "invalid", "message": "unauthorized"}})
                return False

            def do_GET(self):
                path = self.path.split("?", 1)[0]
                if path == "/health":
                    if not self._check_auth():
                        return
                    try:
                        healthy, account = app.driver.health()
                    except Exception as exc:
                        healthy, account = False, {}
                        stderr_log("warn: health 检查失败：{}".format(exc))
                    if not healthy:
                        self._send_json(503, {
                            "ok": False,
                            "version": PROTOCOL_VERSION,
                            "driver": app.driver.name,
                            "error": {"code": "offline", "message": "wx-bridge 原生内核 账号未在线或 daemon 不可用"},
                        })
                        return
                    self._send_json(200, {
                        "ok": True,
                        "version": PROTOCOL_VERSION,
                        "driver": app.driver.name,
                        "account": account or {},
                        "capabilities": {
                            **SOCIAL_CAPABILITIES,
                            "friendRequestRemoteReject": bool(
                                getattr(app.driver, "supports_friend_reject", lambda: False)()
                            ),
                            "friendRequestRemoteCancel": False,
                            "nativeExtensions": native_protocol_capabilities(),
                        },
                    })
                    return
                if path == "/events":
                    if not self._check_auth():
                        return
                    self._serve_events()
                    return
                if path == "/stickers":
                    if not self._check_auth():
                        return
                    try:
                        result = app.driver.list_stickers()
                        self._send_json(200, {"ok": True, **(result or {})})
                    except NativeApiSendError as exc:
                        self._send_json(200, {"ok": False, "error": {"code": exc.code, "message": exc.message}})
                    except Exception as exc:
                        self._send_json(200, {"ok": False, "error": {"code": "transient", "message": str(exc)}})
                    return
                self._send_json(404, {"ok": False, "error": {"code": "unsupported", "message": "not found"}})

            def _serve_events(self):
                q = app.hub.subscribe()
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                try:
                    self.wfile.write(b": connected\n\n")
                    self.wfile.flush()
                    while not app._stop_event.is_set():
                        try:
                            frame = q.get(timeout=15)
                        except queue.Empty:
                            self.wfile.write(b": ping\n\n")
                            self.wfile.flush()
                            continue
                        self.wfile.write(frame.encode("utf-8"))
                        self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    pass
                finally:
                    app.hub.unsubscribe(q)

            def do_POST(self):
                path = self.path.split("?", 1)[0]
                if path not in ("/messages", "/media", "/avatar", "/stickers/preview", "/chats", "/group-members", "/messages/recall") + SOCIAL_PATHS + NATIVE_PATHS:
                    self._send_json(404, {"ok": False, "error": {"code": "unsupported", "message": "not found"}})
                    return
                if not self._check_auth():
                    return
                try:
                    length = int(self.headers.get("Content-Length") or 0)
                    raw = self.rfile.read(length) if length > 0 else b"{}"
                    body = json.loads(raw.decode("utf-8") or "{}")
                except Exception:
                    self._send_json(400, {"ok": False, "error": {"code": "invalid", "message": "invalid JSON body"}})
                    return
                if path in SOCIAL_PATHS or path in NATIVE_PATHS:
                    domain = path.rsplit("/", 1)[-1]
                    action = str(body.get("action") or "").strip()
                    payload = body.get("payload")
                    if not isinstance(payload, dict):
                        payload = {k: v for k, v in body.items() if k != "action"}
                    try:
                        if path in NATIVE_PATHS:
                            result = execute_native(app.driver, domain, action, payload)
                        else:
                            result = execute_social(app.driver, domain, action, payload)
                        self._send_json(200, {"ok": True, "action": action, "result": result})
                    except (SocialActionError, NativeApiSendError, CliFailure) as exc:
                        self._send_json(200, {"ok": False, "error": {"code": exc.code, "message": exc.message}})
                    except Exception as exc:
                        self._send_json(200, {"ok": False, "error": {"code": "transient", "message": str(exc)}})
                    return
                if path == "/stickers/preview":
                    sticker_id = str(body.get("id") or "").strip()
                    if not hasattr(app.driver, "preview_sticker"):
                        self._send_json(200, {"ok": False, "error": {"code": "unsupported", "message": "当前驱动不支持表情预览"}})
                        return
                    try:
                        preview = app.driver.preview_sticker(sticker_id)
                        self._send_json(200, {"ok": True, "preview": preview})
                    except NativeApiSendError as exc:
                        self._send_json(200, {"ok": False, "error": {"code": exc.code, "message": exc.message}})
                    except Exception as exc:
                        self._send_json(200, {"ok": False, "error": {"code": "transient", "message": str(exc)}})
                    return
                if path == "/chats":
                    if not hasattr(app.driver, "chat_action"):
                        self._send_json(200, {"ok": False, "error": {"code": "unsupported", "message": "当前驱动不支持会话状态操作"}})
                        return
                    try:
                        result = app.driver.chat_action(str(body.get("conversationId") or ""), str(body.get("action") or "get"))
                        self._send_json(200, {"ok": True, **(result or {})})
                    except NativeApiSendError as exc:
                        self._send_json(200, {"ok": False, "error": {"code": exc.code, "message": exc.message}})
                    except Exception as exc:
                        self._send_json(200, {"ok": False, "error": {"code": "transient", "message": str(exc)}})
                    return
                if path == "/group-members":
                    if not hasattr(app.driver, "group_members"):
                        self._send_json(200, {"ok": False, "error": {"code": "unsupported", "message": "当前驱动不支持群成员读取"}})
                        return
                    try:
                        result = app.driver.group_members(str(body.get("conversationId") or ""), body.get("limit", 100))
                        self._send_json(200, {"ok": True, **(result or {})})
                    except NativeApiSendError as exc:
                        self._send_json(200, {"ok": False, "error": {"code": exc.code, "message": exc.message}})
                    except Exception as exc:
                        self._send_json(200, {"ok": False, "error": {"code": "transient", "message": str(exc)}})
                    return
                if path == "/messages/recall":
                    if not hasattr(app.driver, "recall_message"):
                        self._send_json(200, {"ok": False, "error": {"code": "unsupported", "message": "当前驱动不支持消息撤回"}})
                        return
                    try:
                        result = app.driver.recall_message(str(body.get("conversationId") or ""), str(body.get("messageId") or ""))
                        self._send_json(200, {"ok": True, **(result or {})})
                    except NativeApiSendError as exc:
                        self._send_json(200, {"ok": False, "error": {"code": exc.code, "message": exc.message}})
                    except Exception as exc:
                        self._send_json(200, {"ok": False, "error": {"code": "transient", "message": str(exc)}})
                    return
                if path == "/media":
                    conversation_id = str(body.get("conversationId") or "").strip()
                    message_id = str(body.get("messageId") or "").strip()
                    if not conversation_id or not message_id:
                        self._send_json(200, {"ok": False, "error": {"code": "invalid", "message": "conversationId 与 messageId 不能为空"}})
                        return
                    if not hasattr(app.driver, "fetch_media"):
                        self._send_json(200, {"ok": False, "error": {"code": "unsupported", "message": "当前驱动不支持媒体下载"}})
                        return
                    try:
                        media = app.driver.fetch_media(conversation_id, message_id, body.get("maxBytes", 25 * 1024 * 1024))
                        self._send_json(200, {"ok": True, "media": media})
                    except NativeApiSendError as exc:
                        self._send_json(200, {"ok": False, "error": {"code": exc.code, "message": exc.message}})
                    except Exception as exc:
                        self._send_json(200, {"ok": False, "error": {"code": "transient", "message": str(exc)}})
                    return
                if path == "/avatar":
                    kind = str(body.get("kind") or "contact")
                    target = str(body.get("target") or "").strip()
                    if not hasattr(app.driver, "fetch_avatar"):
                        self._send_json(200, {"ok": False, "error": {"code": "unsupported", "message": "当前驱动不支持头像获取"}})
                        return
                    try:
                        avatar = app.driver.fetch_avatar(kind=kind, target=target)
                        self._send_json(200, {"ok": True, "avatar": avatar})
                    except NativeApiSendError as exc:
                        self._send_json(200, {"ok": False, "error": {"code": exc.code, "message": exc.message}})
                    except Exception as exc:
                        self._send_json(200, {"ok": False, "error": {"code": "transient", "message": str(exc)}})
                    return
                conversation_id = str(body.get("conversationId") or "").strip()
                content = body.get("content")
                content = content if isinstance(content, str) else ""
                kind = str(body.get("kind") or "text")
                media_path = body.get("mediaPath")
                media_path = media_path if isinstance(media_path, str) else ""
                if not conversation_id:
                    self._send_json(200, {"ok": False, "error": {"code": "invalid", "message": "conversationId 不能为空"}})
                    return
                if kind == "text" and not content:
                    self._send_json(200, {"ok": False, "error": {"code": "invalid", "message": "文本消息内容不能为空"}})
                    return
                if kind not in ("text", "sticker", "image", "file", "voice", "video"):
                    self._send_json(200, {"ok": False, "error": {"code": "unsupported", "message": "仅支持发送 text / sticker / image / file / voice / video 消息"}})
                    return
                sticker_id = body.get("stickerId")
                sticker_id = sticker_id if isinstance(sticker_id, str) else ""
                sticker_pack = body.get("stickerPack")
                sticker_pack = sticker_pack if isinstance(sticker_pack, str) else ""
                if kind == "sticker" and not sticker_id.strip():
                    self._send_json(200, {"ok": False, "error": {"code": "invalid", "message": "表情消息必须提供 stickerId"}})
                    return
                if kind in ("image", "file", "voice", "video") and (not media_path or not os.path.isfile(media_path)):
                    self._send_json(200, {"ok": False, "error": {"code": "invalid", "message": "媒体文件不存在或未提供 mediaPath"}})
                    return
                send_options = {}
                for key in ("quoteMessageId", "quoteServerId", "quoteText", "quoteOccurrence", "mentions", "mentionAll"):
                    if key in body:
                        send_options[key] = body.get(key)
                try:
                    result = app.driver.send(
                        conversation_id,
                        content,
                        str(body.get("requestId") or ""),
                        kind=kind,
                        media_path=media_path,
                        sticker_id=sticker_id,
                        sticker_pack=sticker_pack,
                        options=send_options,
                    )
                    self._send_json(200, {"ok": True, **(result or {})})
                except NativeApiSendError as exc:
                    self._send_json(200, {"ok": False, "error": {"code": exc.code, "message": exc.message}})
                except Exception as exc:
                    self._send_json(200, {"ok": False, "error": {"code": "transient", "message": str(exc)}})

        return Handler

    def start_background(self) -> None:
        self.driver.start()
        self.httpd = ThreadingHTTPServer((self.host, self.port), self.make_handler())
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        self._thread = threading.Thread(target=self.httpd.serve_forever, name="wx-bridge-native-http", daemon=True)
        self._thread.start()

    def serve_forever(self) -> None:
        self.start_background()
        print(
            "[wx-bridge-native-api] 已启动：http://{}:{}  driver={}  account={}  鉴权={}".format(
                self.host, self.port, self.driver.name, getattr(self.driver, "account", "-"),
                "已启用" if self.api_key else "未启用",
            ),
            flush=True,
        )
        try:
            while not self._stop_event.wait(0.5):
                pass
        finally:
            self.stop()

    def stop(self) -> None:
        self._stop_event.set()
        try:
            self.driver.stop()
        except Exception:
            pass
        if self.httpd is not None:
            try:
                self.httpd.shutdown()
                self.httpd.server_close()
            except Exception:
                pass
            self.httpd = None


def default_cursor_file() -> str:
    base = os.environ.get("XDG_CACHE_HOME") or os.path.join(os.path.expanduser("~"), ".cache")
    return os.path.join(base, "wx-bridge-native", "cursor")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description="wx-bridge Native API Protocol v1 适配器（wx-bridge 原生内核 原生协议 / MIT Rust）"
    )
    parser.add_argument("--wx-bin", default=os.environ.get("WX_BRIDGE_NATIVE_BIN", "wx"), help="wx-bridge 原生内核 `wx` 可执行文件路径")
    parser.add_argument("--server-url", default=os.environ.get("WX_BRIDGE_NATIVE_URL", "http://127.0.0.1:18990"), help="wx-bridge 原生内核 daemon URL")
    parser.add_argument("--token-file", default=os.environ.get("WX_BRIDGE_NATIVE_TOKEN_FILE", ""), help="wx daemon API token 文件（也给 wx CLI 用；也可用 WX_BRIDGE_NATIVE_TOKEN 环境变量）")
    parser.add_argument("--account", default=os.environ.get("WX_BRIDGE_NATIVE_ACCOUNT", "wxbridge"), help="wx-bridge 原生内核 账号 ID 或 alias")
    parser.add_argument("--cursor-file", default=os.environ.get("WX_BRIDGE_NATIVE_CURSOR_FILE", default_cursor_file()), help="消息事件游标文件，用于重连后续读")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8791)
    parser.add_argument("--api-key", default="", help="与 wx-bridge 账号 adapterConfig.apiKey 保持一致；留空表示不鉴权")
    parser.add_argument("--api-key-file", default="", help="从权限为私有的文件读取 API Key；优先于 --api-key，避免命令行泄露")
    parser.add_argument("--poll-interval", type=float, default=4.0, help="账号在线状态轮询间隔（秒）")
    parser.add_argument("--command-timeout", type=float, default=15.0, help="单次 wx CLI 命令超时（秒）")
    return parser.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    api_key = args.api_key
    if args.api_key_file:
        try:
            with open(args.api_key_file, "r", encoding="utf-8") as fh:
                api_key = fh.read().strip()
        except OSError as exc:
            stderr_log("error: 无法读取 --api-key-file：{}".format(exc))
            return 2
        if not api_key:
            stderr_log("error: --api-key-file 为空")
            return 2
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
    app = NativeApiApp(driver, api_key=api_key, host=args.host, port=args.port)
    try:
        app.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        app.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
