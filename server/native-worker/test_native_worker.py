# -*- coding: utf-8 -*-
"""wx-bridge Native Worker stdio 与协议适配单元测试（不需要真实微信账号/daemon）。

运行：python3 -m unittest discover -s server/native-worker -p 'test_*.py'
"""

import base64
import contextlib
import io
import json
import os
import queue
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

import worker as nw
import native_protocol as np
import social


FAKE_WX = r'''#!/usr/bin/env python3
import json, os, sys, time
args = sys.argv[1:]
log = os.environ.get("FAKE_WX_LOG")
if log:
    with open(log, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(args, ensure_ascii=False) + "\n")
custom_result = os.environ.get("FAKE_WX_RESULT")
if custom_result is not None:
    print(custom_result)
    sys.exit(int(os.environ.get("FAKE_WX_EXIT", "0")))
if os.environ.get("FAKE_WX_ERROR_STDERR") == "2":
    print(json.dumps({"error": {"code": "article_link_required", "retryable": False}}), file=sys.stderr)
    sys.exit(1)
if os.environ.get("FAKE_WX_ERROR_STDERR") == "1":
    print("warning: request rejected", file=sys.stderr)
    print(json.dumps({"error": {"code": "article_link_required", "message": "daemon request failed (409 Conflict): article_link_required", "retryable": False}}), file=sys.stderr)
    sys.exit(1)
def opt(name):
    return args[args.index(name) + 1] if name in args else None
if "contacts" in args and "requests" in args and "--help" in args and "reject" in args:
    if os.environ.get("FAKE_WX_NO_REJECT") == "1":
        print("Usage: wx contacts requests [OPTIONS] <COMMAND>\n\nCommands:\n  accept\n  delete\n  get\n  list\n  send\n", file=sys.stderr)
        sys.exit(2)
    print("Usage: wx contacts requests reject <ID> --expected-version <EXPECTED_VERSION> [OPTIONS]\n\nOptions:\n      --idempotency-key <KEY>\n      --wait <N>\n")
    sys.exit(0)
if "contacts" in args and "requests" in args and "reject" in args:
    if os.environ.get("FAKE_WX_REJECT_FAILED") == "1":
        print(json.dumps({"id": "op-reject-failed", "state": "failed", "result": {"action": "reject_request", "remoteOutcome": "rejected", "serviceCode": 5}}))
    else:
        print(json.dumps({"id": "op-reject", "state": "succeeded", "result": {"action": "reject_request", "remoteOutcome": "accepted", "profileProjection": "complete", "serviceCode": 0, "requestId": "req-1", "scope": "remote_rejected"}}))
    sys.exit(0)
if "auth" in args and "status" in args:
    if os.environ.get("FAKE_WX_OFFLINE") == "1":
        print(json.dumps({"authenticated": False, "connection": "disconnected", "ownUsername": None}))
    else:
        print(json.dumps({"authenticated": True, "connection": "online", "ownUsername": "wxid_bot", "alias": "wxbridge"}))
elif ("me" in args or "contacts" in args or "groups" in args) and "avatar" in args:
    out = args[args.index("--output") + 1]
    data = b"\x89PNG\r\n\x1a\nfake-avatar"
    with open(out, "wb") as fh:
        fh.write(data)
    print(json.dumps({"state": "completed", "output": out, "byteLength": len(data)}))
elif "me" in args and "get" in args:
    print(json.dumps({"username": "wxid_bot", "nickname": "小桥"}))
elif "chats" in args and "list" in args:
    print(json.dumps({"items": [{"id": "filehelper", "displayName": "文件传输助手"}]}))
elif "contacts" in args and "requests" in args:
    if "list" in args:
        print(json.dumps({"items": [{"id": "req-1", "direction": "incoming", "actionable": True, "version": "v1"}], "pendingIncomingCount": 1}))
    elif "send" in args:
        ridx = args.index("send") + 1
        print(json.dumps({"state": "completed", "recipientRef": args[ridx] if ridx < len(args) else None, "requestId": "req-sent"}))
    else:
        print(json.dumps({"state": "completed", "requestId": "req-1", "remoteApplied": False}))
elif "contacts" in args and "find" in args:
    print(json.dumps({"items": [{"id": "wxid_a", "displayName": "找到的联系人"}], "nextCursor": None}))
elif "groups" in args and "find" in args:
    print(json.dumps({"items": [{"id": "room-found@chatroom", "displayName": "找到的群"}], "nextCursor": None}))
elif "contacts" in args and "labels" in args:
    if "list" in args:
        print(json.dumps({"items": [{"id": 1, "name": "朋友", "sortOrder": 0}], "refreshPending": False}))
    else:
        print(json.dumps({"state": "completed", "label": {"id": 2, "name": "新标签"}}))
elif "contacts" in args and any(word in args for word in ("search", "lookup", "set", "list", "sync", "refresh", "remove")):
    if "search" in args and "contacts" in args:
        print(json.dumps({"items": [{"recipientRef": "ref-1", "displayName": "候选联系人"}]}))
    elif "lookup" in args:
        print(json.dumps({"items": [{"id": "wxid_a", "displayName": "联系人"}]}))
    elif "list" in args:
        print(json.dumps({"items": [{"id": "wxid_a", "displayName": "联系人", "labels": []}], "nextCursor": None}))
    else:
        print(json.dumps({"state": "completed"}))
elif "moments" in args:
    if "status" in args:
        print(json.dumps({"feed": {"hasUnread": True}, "unreadNoticeCount": 1}))
    elif "notices" in args and "read" in args:
        print(json.dumps({"state": "completed"}))
    elif "notices" in args:
        print(json.dumps({"items": [{"id": "notice-1", "kind": "like"}], "next": None}))
    elif "media" in args:
        out = args[args.index("--output") + 1]
        data = b"\x89PNG\r\n\x1a\nmoment-media"
        with open(out, "wb") as fh:
            fh.write(data)
        print(json.dumps({"state": "completed", "output": out}))
    elif "download" in args:
        out = args[args.index("--output") + 1]
        if os.path.isfile(out) is False and os.path.isdir(out) is False:
            if "--format" in args and args[args.index("--format") + 1] == "dir":
                os.makedirs(out, exist_ok=True)
                with open(os.path.join(out, "a.jpg"), "wb") as fh:
                    fh.write(b"\xff\xd8\xfffake")
            else:
                with open(out, "wb") as fh:
                    fh.write(b"PK\x03\x04fake-zip")
        print(json.dumps({"state": "completed", "output": out}))
    elif "article" in args:
        print(json.dumps({"markdown": "# 文章标题"}))
    elif "list" in args:
        print(json.dumps({"items": [{"id": "m-1", "author": "wxid_friend", "text": "动态", "media": []}], "next": None, "notice": None}))
    elif "get" in args:
        print(json.dumps({"id": "m-1", "author": "wxid_friend", "text": "动态", "comments": [], "likes": []}))
    elif "post" in args:
        print(json.dumps({"state": "completed", "momentId": "m-new"}))
    elif "comment" in args:
        print(json.dumps({"state": "completed", "commentId": "c-new"}))
    else:
        print(json.dumps({"state": "completed"}))
elif "groups" in args and "create" in args:
    print(json.dumps({"state": "completed", "groupId": "room-new@chatroom"}))
elif "groups" in args and "pins" in args:
    print(json.dumps({"items": [{"id": "pin-1"}], "state": "completed"}))
elif "groups" in args and "qr-code" in args:
    out = args[args.index("--output") + 1]
    with open(out, "wb") as fh:
        fh.write(b"\x89PNG\r\n\x1a\ngroup-qr")
    print(json.dumps({"state": "completed", "output": out}))
elif "contacts" in args and "get" in args:
    target = args[args.index("get") + 1]
    if target == "wxid_remark_priority":
        print(json.dumps({"id": target, "displayName": "真实昵称", "nickname": "真实昵称", "remark": "备注优先"}))
    else:
        print(json.dumps({"id": target, "displayName": "联系人-" + target}))
elif "groups" in args and "get" in args:
    target = args[args.index("get") + 1]
    print(json.dumps({"id": target, "displayName": "测试群"}))
elif "stickers" in args and "list" in args:
    print(json.dumps({"items": [{"id": "stk-1", "caption": "笑脸", "pack": None}, {"id": "stk-2"}]}))
elif "stickers" in args and "preview" in args:
    out = args[args.index("--output") + 1]
    data = b"\x89PNG\r\n\x1a\nfake-sticker-preview"
    with open(out, "wb") as fh:
        fh.write(data)
    print(json.dumps({"state": "completed", "output": out}))
elif "stickers" in args and "send" in args:
    print(json.dumps({"state": "accepted", "serverId": "sticker-srv-1"}))
elif "chats" in args and "get" in args:
    target = args[args.index("get") + 1]
    print(json.dumps({"id": target, "displayName": "测试聊天", "kind": "group", "unreadCount": 2, "muted": False, "pinned": False, "markedUnread": False, "readStateVersion": "rv-1"}))
elif "chats" in args and any(name in args for name in ("read", "unread", "mute", "unmute", "pin", "unpin")):
    print(json.dumps({"state": "completed", "ok": True}))
elif "groups" in args and "members" in args:
    print(json.dumps({"items": [{"id": "wxid_member", "displayName": "群友", "nickname": "群友昵称", "mentionName": "群友"}]}))
elif "messages" in args and "recall" in args:
    print(json.dumps({"state": "completed"}))
elif "messages" in args and "get" in args:
    mid = args[args.index("get") + 1] if "get" in args else ""
    table = json.loads(os.environ.get("FAKE_WX_MESSAGES", "{}") or "{}")
    if mid in table:
        print(json.dumps(table[mid], ensure_ascii=False))
    else:
        print(os.environ.get("FAKE_WX_MESSAGE", "{}"))
elif "messages" in args and "media" in args:
    out = args[args.index("--output") + 1]
    data = b"\x89PNG\r\n\x1a\nfake-download"
    with open(out, "wb") as fh:
        fh.write(data)
    print(json.dumps({"state": "completed", "output": out, "contentType": "image/png", "byteLength": len(data)}))
elif "messages" in args and "watch" in args:
    raw_events = os.environ.get("FAKE_WX_WATCH_EVENTS", "")
    if raw_events:
        for item in json.loads(raw_events):
            print(json.dumps(item, ensure_ascii=False), flush=True)
            time.sleep(0.15)
    else:
        print(json.dumps({"kind": "message.committed", "data": {"messageId": "msg-1", "threadId": "filehelper", "direction": "incoming"}}), flush=True)
    time.sleep(2)
elif "messages" in args and "send" in args:
    idx = args.index("send")
    content = opt("--text") or ""
    if content == "FAIL_RISK":
        print(json.dumps({"error": {"code": "rate_limited", "message": "操作频繁"}}))
        sys.exit(1)
    print(json.dumps({"id": "send-" + str(os.getpid()), "state": "accepted", "serverId": "srv-1"}))
    print("Submission receipt: /tmp/receipt.json")
else:
    print(json.dumps({"ok": True, "argv": args}))
'''


class FakeDriver:
    name = "wx-bridge-native"

    def __init__(self, hub, online=True, fail=None):
        self.hub = hub
        self.online = online
        self.fail = fail
        self.sent = []
        self.media_calls = []
        self.started = False

    def start(self):
        self.started = True

    def stop(self):
        pass

    def health(self):
        if self.online:
            return True, {"wxid": "wxid_bot", "nickname": "小桥"}
        return False, {}

    def send(self, conversation_id, content="", request_id="", kind="text", media_path="", sticker_id="", sticker_pack="", options=None):
        if self.fail:
            raise nw.NativeWorkerError(self.fail[0], self.fail[1])
        self.sent.append((conversation_id, content, request_id, kind, media_path))
        self.last_send = {"sticker_id": sticker_id, "sticker_pack": sticker_pack, "options": options or {}}
        return {"messageId": "wxmsg_1"}

    def list_stickers(self):
        return {"items": [{"id": "stk-1", "caption": "笑脸"}]}

    def preview_sticker(self, sticker_id, prepared_id="", contact_sheet=False):
        data = b"\x89PNG\r\n\x1a\nfake-sticker-preview"
        return {"contentBase64": base64.b64encode(data).decode("ascii"), "contentType": "image/png", "size": len(data)}

    def chat_action(self, conversation_id, action):
        if action == "get":
            return {"action": "get", "chat": {"id": conversation_id, "displayName": "测试聊天", "unreadCount": 2}}
        return {"action": action, "result": {"state": "completed"}}

    def group_members(self, conversation_id, limit=100):
        return {"items": [{"id": "wxid_member", "displayName": "群友"}]}

    def recall_message(self, conversation_id, message_id):
        return {"recalled": True, "messageId": message_id, "state": "completed"}

    def fetch_media(self, conversation_id, message_id, max_bytes=25 * 1024 * 1024):
        if self.fail:
            raise nw.NativeWorkerError(self.fail[0], self.fail[1])
        self.media_calls.append((conversation_id, message_id, max_bytes))
        data = b"\x89PNG\r\n\x1a\n-downloaded"
        return {
            "contentBase64": base64.b64encode(data).decode("ascii"),
            "contentType": "image/png",
            "size": len(data),
            "sha256": "0" * 64,
            "filename": "download.png",
        }


class MemoryOutput:
    """线程安全的 stdout 替身，按行收集 JSON。"""

    def __init__(self):
        self._lock = threading.Lock()
        self._chunks = []
        self._writes = 0
        self.fail = None

    def write(self, text):
        with self._lock:
            self._writes += 1
            if self.fail is not None:
                raise self.fail
            self._chunks.append(text)
            return len(text)

    def flush(self):
        pass

    @property
    def writes(self):
        with self._lock:
            return self._writes

    def raw(self):
        with self._lock:
            return "".join(self._chunks)

    def lines(self):
        return [line for line in self.raw().splitlines() if line.strip()]

    def messages(self):
        return [json.loads(line) for line in self.lines()]


class SlowChatDriver(FakeDriver):
    """让先发出的请求更晚返回，用于验证并发响应不会串线。"""

    def chat_action(self, conversation_id, action):
        try:
            index = int(conversation_id.rsplit("-", 1)[-1])
        except Exception:
            index = 0
        time.sleep(0.01 * max(0, 10 - index))
        return {"action": action, "chat": {"id": conversation_id, "displayName": "chat-" + conversation_id}}


class WorkerProcess:
    """启动真实 worker.py 子进程，通过 stdin/stdout JSON 行交互。"""

    def __init__(self, cursor="100", ack_timeout=5.0, env=None, extra_args=None):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = self.tmp.name
        self.wx = os.path.join(self.dir, "fake-wx")
        with open(self.wx, "w", encoding="utf-8") as fh:
            fh.write(FAKE_WX)
        os.chmod(self.wx, 0o755)
        self.log = os.path.join(self.dir, "wx.log")
        self.cursor_file = os.path.join(self.dir, "cursor.json")
        if cursor is not None:
            with open(self.cursor_file, "w", encoding="utf-8") as fh:
                json.dump({"cursor": cursor}, fh)
        self.ack_timeout = ack_timeout
        self.extra_args = list(extra_args or [])
        self.env = dict(os.environ)
        for key in (
            "FAKE_WX_MESSAGE", "FAKE_WX_MESSAGES", "FAKE_WX_WATCH_EVENTS",
            "FAKE_WX_RESULT", "FAKE_WX_EXIT", "FAKE_WX_ERROR_STDERR",
            "FAKE_WX_OFFLINE", "FAKE_WX_NO_REJECT",
        ):
            self.env.pop(key, None)
        self.env["FAKE_WX_LOG"] = self.log
        self.env["FAKE_WX_WATCH_EVENTS"] = "[]"
        if env:
            self.env.update(env)
        self.proc = None
        self._messages = []
        self._raw_lines = []
        self._stderr_lines = []
        self._queue = queue.Queue()
        self._stdout_thread = None
        self._stderr_thread = None

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, exc_type, exc, tb):
        if self.proc is not None:
            if self.proc.poll() is None:
                self.proc.terminate()
                try:
                    self.proc.wait(timeout=2.0)
                except Exception:
                    self.proc.kill()
                    try:
                        self.proc.wait(timeout=2.0)
                    except Exception:
                        pass
            for thread in (self._stdout_thread, self._stderr_thread):
                if thread is not None:
                    thread.join(timeout=1.5)
            for stream in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass
        self.tmp.cleanup()
        return False

    def start(self):
        worker_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "worker.py")
        cmd = [
            sys.executable,
            worker_path,
            "--stdio",
            "--wx-bin", self.wx,
            "--server-url", "http://127.0.0.1:18990",
            "--token-file", "/tmp/not-a-real-token-file",
            "--account", "wxbridge",
            "--cursor-file", self.cursor_file,
            "--poll-interval", "0.1",
            "--command-timeout", "5",
            "--event-ack-timeout", str(self.ack_timeout),
        ] + self.extra_args
        self.proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
            env=self.env,
        )
        self._stdout_thread = threading.Thread(target=self._read_stdout, daemon=True)
        self._stderr_thread = threading.Thread(target=self._read_stderr, daemon=True)
        self._stdout_thread.start()
        self._stderr_thread.start()
        return self

    def _read_stdout(self):
        try:
            for line in self.proc.stdout:
                self._raw_lines.append(line)
                self._queue.put(("line", line))
        except Exception as exc:
            self._queue.put(("error", str(exc)))
        finally:
            self._queue.put(("eof", None))

    def _read_stderr(self):
        try:
            for line in self.proc.stderr:
                self._stderr_lines.append(line)
        except Exception:
            pass

    def send_raw(self, text):
        self.proc.stdin.write(text)
        self.proc.stdin.flush()

    def send(self, obj):
        self.send_raw(json.dumps(obj, ensure_ascii=False) + "\n")

    def send_request(self, request_id, method, path, body=None):
        message = {"id": request_id, "method": method, "path": path}
        if body is not None:
            message["body"] = body
        self.send(message)

    def read_message(self, timeout=5.0):
        while True:
            kind, payload = self._queue.get(timeout=timeout)
            if kind == "eof":
                self._queue.put((kind, payload))
                raise EOFError("worker stdout closed")
            if kind == "error":
                raise RuntimeError(payload)
            message = json.loads(payload)
            self._messages.append(message)
            return message

    def wait_for(self, predicate, timeout=8.0):
        deadline = time.time() + timeout
        while True:
            for message in list(self._messages):
                if predicate(message):
                    return message
            remaining = deadline - time.time()
            if remaining <= 0:
                raise AssertionError("未在 {} 秒内等到目标消息，已收到：{}".format(timeout, self._messages))
            try:
                self.read_message(timeout=remaining)
            except queue.Empty:
                pass

    def wait_for_count(self, predicate, count, timeout=8.0):
        deadline = time.time() + timeout
        while True:
            matches = [message for message in list(self._messages) if predicate(message)]
            if len(matches) >= count:
                return matches
            remaining = deadline - time.time()
            if remaining <= 0:
                raise AssertionError("未在 {} 秒内等到 {} 条目标消息，已收到：{}".format(timeout, count, self._messages))
            try:
                self.read_message(timeout=remaining)
            except queue.Empty:
                pass

    def stdout_lines(self):
        return list(self._raw_lines)

    def stderr_text(self):
        return "".join(list(self._stderr_lines))

    def messages(self):
        return list(self._messages)

    def calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log, encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def cursor_value(self):
        try:
            with open(self.cursor_file, encoding="utf-8") as fh:
                raw = fh.read().strip()
        except FileNotFoundError:
            return None
        if not raw:
            return None
        try:
            value = json.loads(raw)
        except Exception:
            return raw
        if isinstance(value, dict):
            item = value.get("cursor")
            return str(item) if item is not None else None
        return raw

    def wait_for_cursor(self, expected, timeout=5.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.cursor_value() == expected:
                return True
            time.sleep(0.05)
        return self.cursor_value() == expected

    def close_stdin(self):
        if self.proc is not None and self.proc.stdin is not None and not self.proc.stdin.closed:
            try:
                self.proc.stdin.close()
            except Exception:
                pass

    def terminate(self):
        if self.proc is not None and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGTERM)

    def wait_exit(self, timeout=8.0):
        code = self.proc.wait(timeout=timeout)
        for thread in (self._stdout_thread, self._stderr_thread):
            if thread is not None:
                thread.join(timeout=2.0)
        return code


class ConversionTest(unittest.TestCase):
    def test_own_sender_identity_marks_message_as_self_even_if_direction_lags(self):
        phone = {"id": "m-phone-1", "threadId": "room@chatroom", "senderId": "wxid_bot", "direction": "incoming",
                 "type": 1, "body": "手机发出", "createdAt": 1798279485}
        event = nw.convert_message(phone, "小桥", "测试群", "小桥", own_wxid="wxid_bot")
        self.assertTrue(event["isSelf"])
        self.assertEqual(event["senderId"], "wxid_bot")
        peer = dict(phone, senderId="wxid_friend")
        self.assertFalse(nw.convert_message(peer, "小桥", "测试群", "群友", own_wxid="wxid_bot")["isSelf"])
        self.assertFalse(nw.convert_message(peer, "小桥", "测试群", "群友")["isSelf"])

    def test_parse_json_output_ignores_trailing_receipt(self):
        payload = nw.parse_json_output('{"id": "m1", "state": "accepted"}\nSubmission receipt: /tmp/x\n')
        self.assertEqual(payload["id"], "m1")
        with self.assertRaises(ValueError):
            nw.parse_json_output("not json")

    def test_convert_private_outgoing_message(self):
        message = {
            "id": "msg_1",
            "threadId": "filehelper",
            "peerId": "filehelper",
            "senderId": "wxid_bot",
            "direction": "outgoing",
            "type": 1,
            "body": "测试消息",
            "createdAt": "2026-12-25T03:12:02.784524+00:00",
        }
        event = nw.convert_message(message, conversation_name="文件传输助手", sender_name="文件传输助手")
        self.assertEqual(event["externalId"], "msg_1")
        self.assertEqual(event["conversationId"], "filehelper")
        self.assertEqual(event["conversationType"], "private")
        self.assertEqual(event["senderId"], "wxid_bot")
        self.assertEqual(event["conversationName"], "文件传输助手")
        self.assertEqual(event["senderName"], "文件传输助手")
        self.assertEqual(event["kind"], "text")
        self.assertEqual(event["content"], "测试消息")
        self.assertTrue(event["isSelf"])
        self.assertIsInstance(event["timestamp"], int)
        self.assertGreater(event["timestamp"], 1700000000000)

    def test_convert_group_self_mention_is_materialized_only_when_missing(self):
        base = {
            "id": "msg_2",
            "threadId": "123@chatroom",
            "senderId": "wxid_member",
            "direction": "incoming",
            "type": 1,
            "mentions": {"self": True},
            "createdAt": "2026-12-25T03:12:02+00:00",
        }
        event = nw.convert_message(dict(base, body="欢迎"), account_nickname="小桥", conversation_name="测试群", sender_name="群友")
        self.assertEqual(event["conversationType"], "group")
        self.assertEqual(event["content"], "@小桥 欢迎")
        self.assertFalse(event["isSelf"])
        self.assertEqual(event["senderName"], "群友")
        already = nw.convert_message(dict(base, body="@小桥 欢迎"), account_nickname="小桥")
        self.assertEqual(already["content"], "@小桥 欢迎")
        not_self = nw.convert_message(dict(base, body="欢迎", mentions={"self": False}), account_nickname="小桥")
        self.assertEqual(not_self["content"], "欢迎")

    def test_message_kind_mapping_and_fallback(self):
        self.assertEqual(nw.MESSAGE_TYPE_KIND.get(3), "image")
        self.assertEqual(nw.MESSAGE_TYPE_KIND.get(34), "voice")
        self.assertEqual(nw.MESSAGE_TYPE_KIND.get(49), "file")
        event = nw.convert_message({"id": "m3", "threadId": "wxid_x", "direction": "incoming", "type": 9999, "body": ""})
        self.assertEqual(event["kind"], "other")
        self.assertEqual(event["content"], "")
        self.assertFalse(event["isSelf"])
        sticker = nw.convert_message({"id": "m47", "threadId": "filehelper", "direction": "incoming", "type": 47, "body": None})
        self.assertEqual(sticker["kind"], "sticker")
        self.assertEqual(sticker["content"], "[表情]")

    def test_quote_file_and_chat_history_conversion(self):
        quote = nw.convert_message({
            "id": "q1", "threadId": "room@chatroom", "senderId": "wxid_a", "direction": "incoming",
            "type": 49, "appMessageType": 57, "body": "我也觉得",
            "quote": {"senderName": "阿明", "embeddedImage": True, "embeddedText": None, "state": "embedded", "type": 3},
        })
        self.assertEqual(quote["kind"], "text")
        self.assertEqual(quote["content"], "我也觉得")
        self.assertEqual(quote["meta"]["quote"]["senderName"], "阿明")
        self.assertEqual(quote["meta"]["quote"]["text"], "[图片]")

        file_event = nw.convert_message({
            "id": "f1", "threadId": "filehelper", "senderId": "filehelper", "direction": "incoming",
            "type": 49, "appMessageType": 6, "body": None,
        })
        self.assertEqual(file_event["kind"], "file")
        self.assertEqual(file_event["content"], "[文件]")

        history = nw.convert_message({
            "id": "h1", "threadId": "room@chatroom", "senderId": "wxid_a", "direction": "incoming",
            "type": 49, "appMessageType": 19, "body": None,
            "chatHistory": {
                "title": "群聊记录", "truncated": False,
                "items": [
                    {"kind": "text", "senderName": "阿明", "text": "你好", "sentAtText": "18:00"},
                    {"kind": "image", "senderName": "小红"},
                    {"kind": "file", "senderName": "小刚", "title": "资料.pdf"},
                ],
            },
        })
        self.assertEqual(history["kind"], "chat_history")
        self.assertIn("群聊记录", history["content"])
        self.assertEqual(history["meta"]["chatHistory"]["title"], "群聊记录")
        self.assertEqual(history["meta"]["chatHistory"]["items"][0]["text"], "你好")
        self.assertEqual(history["meta"]["chatHistory"]["items"][1]["text"], "[图片]")
        self.assertEqual(history["meta"]["chatHistory"]["items"][2]["text"], "资料.pdf")

        notice = nw.convert_message({
            "id": "sys1", "threadId": "wxid_friend", "senderId": "system", "direction": "incoming",
            "type": 10000, "body": "你已添加了阿明，以上是打招呼的消息。", "createdAt": "2026-12-25T10:45:00.000Z",
        })
        self.assertEqual(notice["kind"], "system")
        self.assertEqual(notice["content"], "你已添加了阿明，以上是打招呼的消息。")
        recall = nw.convert_message({
            "id": "sys2", "threadId": "room@chatroom", "senderId": "system", "direction": "incoming",
            "type": 10000, "body": None, "recall": {"replacementText": "阿明撤回了一条消息"},
        })
        self.assertEqual(recall["kind"], "system")
        self.assertEqual(recall["content"], "阿明撤回了一条消息")

        link = nw.convert_message({
            "id": "link1", "threadId": "room@chatroom", "senderId": "wxid_a", "direction": "incoming",
            "type": 49, "appMessageType": 5,
            "body": "[Link] 京东上线新功能\nhttps://mp.weixin.qq.com/s?a=1",
            "link": {"title": "京东上线新功能", "url": "https://mp.weixin.qq.com/s?a=1", "description": None, "sourceName": "来源示例"},
        })
        self.assertEqual(link["kind"], "link")
        self.assertEqual(link["content"], "[链接] 京东上线新功能")
        self.assertEqual(link["meta"]["link"], {"title": "京东上线新功能", "url": "https://mp.weixin.qq.com/s?a=1", "sourceName": "来源示例"})

        recalled = nw.convert_message({
            "id": "photo1", "threadId": "room@chatroom", "senderId": "wxid_a", "direction": "incoming",
            "type": 10000, "body": "[Message recalled]",
            "recall": {"observedAt": "2026-12-26T04:30:02+00:00", "replacementText": "\"阿明\" 撤回了一条消息"},
        })
        self.assertEqual(recalled["kind"], "system")
        self.assertEqual(recalled["content"], "\"阿明\" 撤回了一条消息")
        self.assertEqual(recalled["meta"]["recall"]["targetExternalId"], "photo1")
        self.assertEqual(recalled["meta"]["recall"]["source"], "wx")

    def test_classify_error(self):
        self.assertEqual(nw.classify_error("rate_limited", "操作频繁"), "risk")
        self.assertEqual(nw.classify_error("", "请完成验证"), "risk")
        self.assertEqual(nw.classify_error("not_authenticated", "请先登录"), "offline")
        self.assertEqual(nw.classify_error("session_expired", ""), "offline")
        self.assertEqual(nw.classify_error("not_found", "chat not found"), "invalid")
        self.assertEqual(nw.classify_error("unsupported", ""), "unsupported")
        self.assertEqual(nw.classify_error("unknown", "内部错误"), "transient")


class DriverCliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.wx = os.path.join(self.tmp.name, "fake-wx")
        with open(self.wx, "w", encoding="utf-8") as fh:
            fh.write(FAKE_WX)
        os.chmod(self.wx, 0o755)
        self.log = os.path.join(self.tmp.name, "wx.log")
        self.old_env = {k: os.environ.get(k) for k in ("FAKE_WX_LOG", "FAKE_WX_OFFLINE", "FAKE_WX_MESSAGE", "FAKE_WX_MESSAGES", "FAKE_WX_WATCH_EVENTS", "FAKE_WX_ERROR_STDERR", "FAKE_WX_RESULT", "FAKE_WX_EXIT")}
        os.environ["FAKE_WX_LOG"] = self.log
        os.environ.pop("FAKE_WX_OFFLINE", None)
        os.environ.pop("FAKE_WX_MESSAGES", None)
        os.environ.pop("FAKE_WX_WATCH_EVENTS", None)
        os.environ.pop("FAKE_WX_RESULT", None)
        os.environ.pop("FAKE_WX_EXIT", None)
        self.hub = nw.EventHub()
        self.driver = nw.NativeCoreDriver(
            self.hub,
            wx_bin=self.wx,
            server_url="http://127.0.0.1:18990",
            token_file="/tmp/not-a-real-token-file",
            account="wxbridge",
            command_timeout=5.0,
        )

    def tearDown(self):
        self.driver.stop()
        for key, value in self.old_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.tmp.cleanup()

    def calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log, encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def test_health_and_send_invoke_cli_with_account_and_idempotency(self):
        ok, info = self.driver.health()
        self.assertTrue(ok)
        self.assertEqual(info, {"wxid": "wxid_bot", "nickname": "小桥"})
        result = self.driver.send("filehelper", "你好", "req-1")
        self.assertEqual(result, {"messageId": "srv-1"})
        calls = self.calls()
        sends = [c for c in calls if "send" in c]
        self.assertEqual(len(sends), 1)
        send_args = sends[0]
        self.assertIn("filehelper", send_args)
        self.assertIn("--text", send_args)
        self.assertEqual(send_args[send_args.index("--text") + 1], "你好")
        self.assertEqual(send_args[send_args.index("--idempotency-key") + 1], "req-1")
        self.assertEqual(send_args[send_args.index("--account") + 1], "wxbridge")
        self.assertIn("--server", send_args)
        self.assertIn("--token-file", send_args)

        fd, media_path = tempfile.mkstemp(suffix=".png")
        os.close(fd)
        try:
            result = self.driver.send("filehelper", "", "req-img", kind="image", media_path=media_path)
            self.assertEqual(result, {"messageId": "srv-1"})
            media_sends = [c for c in self.calls() if "send" in c]
            media_args = media_sends[-1]
            self.assertIn("--image", media_args)
            self.assertEqual(media_args[media_args.index("--image") + 1], media_path)
            self.assertNotIn("--text", media_args)
        finally:
            os.unlink(media_path)
        for kind, flag, suffix in (("voice", "--voice", ".silk"), ("video", "--video", ".mp4")):
            fd, path = tempfile.mkstemp(suffix=suffix)
            os.write(fd, b"test-media")
            os.close(fd)
            try:
                result = self.driver.send("filehelper", "", "req-" + kind, kind=kind, media_path=path)
                self.assertEqual(result, {"messageId": "srv-1"})
                args = [c for c in self.calls() if "send" in c][-1]
                self.assertIn(flag, args)
                self.assertEqual(args[args.index(flag) + 1], path)
            finally:
                os.unlink(path)

    def test_send_error_is_classified_and_not_retried(self):
        with self.assertRaises(nw.NativeWorkerError) as ctx:
            self.driver.send("filehelper", "FAIL_RISK")
        self.assertEqual(ctx.exception.code, "risk")
        sends = [c for c in self.calls() if "send" in c]
        self.assertEqual(len(sends), 1)

    def test_fetch_media_invokes_cli_and_returns_base64(self):
        result = self.driver.fetch_media("filehelper", "msg-1", 1024)
        self.assertEqual(result["contentType"], "image/png")
        decoded = base64.b64decode(result["contentBase64"])
        self.assertTrue(decoded.startswith(b"\x89PNG"))
        self.assertEqual(result["size"], len(decoded))
        media_calls = [c for c in self.calls() if "media" in c]
        self.assertEqual(len(media_calls), 1)
        args = media_calls[0]
        self.assertIn("messages", args)
        self.assertIn("filehelper", args)
        self.assertIn("msg-1", args)

    def test_fetch_avatar_invokes_cli_and_returns_png(self):
        contact = self.driver.fetch_avatar("contact", "wxid_friend")
        self.assertEqual(contact["contentType"], "image/png")
        self.assertTrue(base64.b64decode(contact["contentBase64"]).startswith(b"\x89PNG"))
        self_avatar = self.driver.fetch_avatar("self")
        self.assertEqual(self_avatar["contentType"], "image/png")
        calls = self.calls()
        self.assertTrue(any("contacts" in call and "avatar" in call and "wxid_friend" in call for call in calls))
        self.assertTrue(any("me" in call and "avatar" in call for call in calls))

    def test_health_reports_offline_when_account_disconnected(self):
        os.environ["FAKE_WX_OFFLINE"] = "1"
        ok, info = self.driver.health()
        self.assertFalse(ok)
        self.assertEqual(info, {})

    def test_group_display_name_falls_back_to_groups_get(self):
        self.assertEqual(self.driver._display_name("123@chatroom"), "测试群")
        self.assertEqual(self.driver._display_name("123@chatroom"), "测试群")

    def test_display_name_prefers_contact_remark_and_falls_back_to_display_name(self):
        self.assertEqual(self.driver._display_name("wxid_remark_priority"), "备注优先")
        self.assertEqual(self.driver._display_name("wxid_remark_priority"), "备注优先")
        get_calls = [c for c in self.calls() if "contacts" in c and "get" in c and "wxid_remark_priority" in c]
        self.assertEqual(len(get_calls), 1, "备注解析应命中缓存，不重复调用 CLI")
        # 未设置备注时退回 displayName/昵称，不返回内部 ID
        self.assertEqual(self.driver._display_name("wxid_plain_contact"), "联系人-wxid_plain_contact")

    def test_cli_stderr_error_json_is_parsed_and_normalized(self):
        os.environ["FAKE_WX_ERROR_STDERR"] = "1"
        with self.assertRaises(nw.CliFailure) as ctx:
            self.driver._run_json(["moments", "article", "m1"])
        self.assertEqual(ctx.exception.code, "article_link_required")
        self.assertEqual(ctx.exception.message, "article_link_required")
        self.assertNotIn("{", ctx.exception.message)
        self.assertEqual(nw._normalize_cli_error("unknown", json.dumps({"error": {"code": "article_link_required", "message": json.dumps({"error": {"code": "article_link_required", "message": "daemon request failed (409 Conflict): article_link_required"}})}})), ("article_link_required", "article_link_required"))
        self.assertEqual(nw._normalize_cli_error("article_link_required", "daemon request failed (409 Conflict): " + json.dumps({"error": {"code": "article_link_required", "message": "article_link_required"}})), ("article_link_required", "article_link_required"))
        self.assertEqual(nw._normalize_cli_error("unknown", json.dumps({"error": {"code": "article_link_required"}})), ("article_link_required", "article_link_required"))
        os.environ["FAKE_WX_ERROR_STDERR"] = "2"
        with self.assertRaises(nw.CliFailure) as no_message:
            self.driver._run_json(["moments", "article", "m1"])
        self.assertEqual(no_message.exception.code, "article_link_required")
        self.assertEqual(no_message.exception.message, "article_link_required")
        self.assertNotIn("{", no_message.exception.message)

    def test_cli_uncertain_outcomes_raise_outcome_unknown_with_operation_id(self):
        cases = (
            ("7", {"id": "op-exit-7", "state": "failed"}, "op-exit-7"),
            ("8", {"operationId": "op-exit-8", "state": "failed"}, "op-exit-8"),
            ("1", {"id": "op-needs-review", "state": "needs_review"}, "op-needs-review"),
            ("1", {"operationId": "op-state-unknown", "state": "unknown"}, "op-state-unknown"),
            ("1", {"id": "op-remote-unknown", "state": "failed", "result": {"remoteOutcome": "unknown"}}, "op-remote-unknown"),
        )
        for exit_code, payload, operation_id in cases:
            with self.subTest(exit_code=exit_code, state=payload.get("state"), operation_id=operation_id):
                os.environ["FAKE_WX_EXIT"] = exit_code
                os.environ["FAKE_WX_RESULT"] = json.dumps(payload)
                with self.assertRaises(nw.CliFailure) as ctx:
                    self.driver._run_json(["messages", "send", "filehelper", "--text", "x"])
                self.assertEqual(ctx.exception.code, "outcome_unknown")
                self.assertIn("operationId", ctx.exception.message)
                self.assertIn(operation_id, ctx.exception.message)

        # 普通非零退出且没有未知状态时仍归为 unknown，避免把普通失败误判为结果未知。
        os.environ["FAKE_WX_EXIT"] = "1"
        os.environ["FAKE_WX_RESULT"] = json.dumps({"id": "op-plain-failure", "state": "failed"})
        with self.assertRaises(nw.CliFailure) as plain:
            self.driver._run_json(["messages", "send", "filehelper", "--text", "x"])
        self.assertEqual(plain.exception.code, "unknown")
        # 新原生写动作（红包/转账/收藏笔记）以 outcome 表达未知或拒绝，不能丢失语义。
        os.environ["FAKE_WX_EXIT"] = "8"
        os.environ["FAKE_WX_RESULT"] = json.dumps({"id": "op-outcome-unknown", "outcome": "unknown"})
        with self.assertRaises(nw.CliFailure) as outcome_unknown:
            self.driver._run_json(["messages", "red-packet", "open", "rp-1"])
        self.assertEqual(outcome_unknown.exception.code, "outcome_unknown")
        self.assertIn("op-outcome-unknown", outcome_unknown.exception.message)
        os.environ["FAKE_WX_EXIT"] = "1"
        os.environ["FAKE_WX_RESULT"] = json.dumps({"outcome": "unconfirmed"})
        with self.assertRaises(nw.CliFailure) as unconfirmed:
            self.driver._run_json(["favorites", "set", "fav-1", "--note", "x"])
        self.assertEqual(unconfirmed.exception.code, "outcome_unknown")
        os.environ["FAKE_WX_EXIT"] = "9"
        os.environ["FAKE_WX_RESULT"] = json.dumps({"outcome": "refused", "refusal": "real_name_required"})
        with self.assertRaises(nw.CliFailure) as refused:
            self.driver._run_json(["messages", "transfer", "accept", "tr-1"])
        self.assertEqual(refused.exception.code, "refused")
        self.assertIn("real_name_required", refused.exception.message)

    def test_send_and_forward_payload_outcomes_are_preserved(self):
        with self.assertRaises(nw.NativeWorkerError) as uncertain:
            nw.NativeCoreDriver._raise_for_failed_payload({"state": "needs_review", "id": "send-9"}, "发送")
        self.assertEqual(uncertain.exception.code, "outcome_unknown")
        self.assertIn("send-9", uncertain.exception.message)
        with self.assertRaises(nw.NativeWorkerError) as unknown:
            nw.NativeCoreDriver._raise_for_failed_payload({"outcome": "unconfirmed"}, "转发")
        self.assertEqual(unknown.exception.code, "outcome_unknown")
        with self.assertRaises(nw.NativeWorkerError) as refused:
            nw.NativeCoreDriver._raise_for_failed_payload({"outcome": "refused", "refusal": "blocked"}, "转发")
        self.assertEqual(refused.exception.code, "refused")

    def test_watch_loop_fetches_message_and_publishes_worker_event(self):
        os.environ["FAKE_WX_MESSAGES"] = json.dumps({
            "msg-1": {
                "id": "msg-1", "threadId": "filehelper", "senderId": "filehelper", "direction": "incoming",
                "type": 1, "body": "ping", "createdAt": "2026-12-25T03:12:02+00:00", "mentions": {"self": False},
            },
            "msg-2": {
                "id": "msg-2", "threadId": "room@chatroom", "senderId": "wxid_a", "direction": "incoming",
                "type": 10000, "body": "[Message recalled]", "createdAt": "2026-12-25T03:13:00+00:00",
                "recall": {"observedAt": "2026-12-25T03:13:01+00:00", "replacementText": "阿明撤回了一条消息"},
            },
        }, ensure_ascii=False)
        os.environ["FAKE_WX_WATCH_EVENTS"] = json.dumps([
            {"kind": "message.committed", "data": {"messageId": "msg-1", "threadId": "filehelper", "direction": "incoming"}},
            {"kind": "message.recalled", "data": {"messageId": "msg-2", "threadId": "room@chatroom"}},
        ], ensure_ascii=False)
        published = []
        self.hub.set_publisher(lambda event, data, cursor=None: published.append((event, data, cursor)))
        self.driver.start()
        try:
            deadline = time.time() + 6
            while time.time() < deadline and len([item for item in published if item[0] == "message"]) < 2:
                time.sleep(0.05)
        finally:
            self.driver.stop()
        message_events = [item for item in published if item[0] == "message"]
        self.assertEqual(len(message_events), 2, published)
        data = message_events[0][1]
        self.assertEqual(data["content"], "ping")
        self.assertEqual(data["conversationId"], "filehelper")
        self.assertEqual(data["externalId"], "msg-1")
        self.assertFalse(data["isSelf"])
        self.assertEqual(data["conversationType"], "private")
        recalled = message_events[1][1]
        self.assertEqual(recalled["kind"], "system")
        self.assertEqual(recalled["content"], "阿明撤回了一条消息")
        self.assertEqual(recalled["externalId"], "msg-2")
        self.assertEqual(recalled["meta"]["recall"]["targetExternalId"], "msg-2")
        self.assertEqual(recalled["meta"]["recall"]["replacementText"], "阿明撤回了一条消息")

    def test_quote_mentions_sticker_and_protocol_calls(self):
        result = self.driver.send(
            "room@chatroom", "@阿明 看这里", "req-reply", options={"quoteMessageId": "m1", "mentions": ["wxid_member"], "mentionAll": False},
        )
        self.assertEqual(result, {"messageId": "srv-1"})
        args = [c for c in self.calls() if "messages" in c and "send" in c][-1]
        self.assertIn("--quote-message-id", args)
        self.assertEqual(args[args.index("--quote-message-id") + 1], "m1")
        self.assertEqual(args.count("--mention"), 1)
        self.assertEqual(args[args.index("--mention") + 1], "wxid_member")
        self.assertNotIn("--mention-all", args)

        result = self.driver.send("filehelper", "", "req-sticker", kind="sticker", sticker_id="stk-1", options=None)
        self.assertEqual(result, {"messageId": "sticker-srv-1"})
        sticker_args = [c for c in self.calls() if "stickers" in c and "send" in c][-1]
        self.assertEqual(sticker_args[sticker_args.index("--to") + 1], "filehelper")
        self.assertIn("stk-1", sticker_args)
        self.assertEqual(sticker_args[sticker_args.index("--idempotency-key") + 1], "req-sticker")

        stickers = self.driver.list_stickers()
        self.assertEqual(stickers["items"][0], {"id": "stk-1", "caption": "笑脸"})
        self.assertEqual(len(stickers["items"]), 2)
        preview = self.driver.preview_sticker("stk-1")
        self.assertEqual(preview["contentType"], "image/png")
        self.assertTrue(base64.b64decode(preview["contentBase64"]).startswith(b"\x89PNG"))

        chat = self.driver.chat_action("room@chatroom", "get")
        self.assertEqual(chat["chat"]["unreadCount"], 2)
        self.assertEqual(chat["chat"]["displayName"], "测试聊天")
        self.driver.chat_action("room@chatroom", "read")
        read_args = [c for c in self.calls() if "chats" in c and "read" in c][-1]
        self.assertEqual(read_args[read_args.index("--expected-version") + 1], "rv-1")
        self.driver.chat_action("room@chatroom", "mute")
        self.assertTrue(any("chats" in c and "mute" in c for c in self.calls()))
        members = self.driver.group_members("room@chatroom", 10)
        self.assertEqual(members["items"][0]["id"], "wxid_member")
        self.assertEqual(members["items"][0]["mentionName"], "群友")

        os.environ["FAKE_WX_MESSAGE"] = json.dumps({"id": "m1", "serverId": "srv-1"})
        recalled = self.driver.recall_message("filehelper", "m1")
        self.assertTrue(recalled["recalled"])
        recall_args = [c for c in self.calls() if "messages" in c and "recall" in c][-1]
        self.assertEqual(recall_args[recall_args.index("--server-id") + 1], "srv-1")


class WatchCursorTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.wx = os.path.join(self.tmp.name, "fake-wx")
        with open(self.wx, "w", encoding="utf-8") as fh:
            fh.write(FAKE_WX)
        os.chmod(self.wx, 0o755)
        self.log = os.path.join(self.tmp.name, "wx.log")
        self.cursor = os.path.join(self.tmp.name, "cursor.json")
        with open(self.cursor, "w", encoding="utf-8") as fh:
            json.dump({"cursor": "100"}, fh)
        self.old_env = {k: os.environ.get(k) for k in (
            "FAKE_WX_LOG", "FAKE_WX_MESSAGE", "FAKE_WX_MESSAGES", "FAKE_WX_WATCH_EVENTS",
            "FAKE_WX_RESULT", "FAKE_WX_EXIT", "FAKE_WX_ERROR_STDERR",
        )}
        os.environ["FAKE_WX_LOG"] = self.log
        for key in ("FAKE_WX_MESSAGE", "FAKE_WX_MESSAGES", "FAKE_WX_WATCH_EVENTS", "FAKE_WX_RESULT", "FAKE_WX_EXIT", "FAKE_WX_ERROR_STDERR"):
            os.environ.pop(key, None)
        self.hub = nw.EventHub()
        self.driver = nw.NativeCoreDriver(
            self.hub,
            wx_bin=self.wx,
            server_url="http://127.0.0.1:18990",
            token_file="/tmp/not-a-real-token-file",
            account="wxbridge",
            cursor_file=self.cursor,
            poll_interval=0.1,
            command_timeout=5.0,
        )

    def tearDown(self):
        self.driver.stop()
        for thread in list(self.driver._threads):
            thread.join(timeout=3.0)
        for key, value in self.old_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self.tmp.cleanup()

    def wait_for(self, predicate, timeout=8.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if predicate():
                return True
            time.sleep(0.05)
        return predicate()

    def instrument(self):
        saved = []
        watch_args = []
        original_save = self.driver._save_committed_cursor
        original_command = self.driver._command

        def save(cursor):
            original_save(cursor)
            # 先完成持久化再记录，测试轮询 saved 时游标文件一定已落盘。
            saved.append(cursor)

        def command(args, use_account=True):
            if list(args[:2]) == ["messages", "watch"]:
                watch_args.append(list(args))
            return original_command(args, use_account)

        self.driver._save_committed_cursor = save
        self.driver._command = command
        return saved, watch_args

    def capture_publisher(self):
        published = []
        self.hub.set_publisher(lambda event, data, cursor=None: published.append((event, data, cursor)))
        return published

    def test_cursor_identity_mismatch_replays_current_account_and_metadata_is_saved(self):
        with open(self.cursor, "w", encoding="utf-8") as fh:
            json.dump({"cursor": "603", "accountId": "account-old"}, fh)
        self.driver._native_account_id = lambda: "account-new"
        self.assertEqual(self.driver._load_committed_cursor(), "0")

        with open(self.cursor, "w", encoding="utf-8") as fh:
            json.dump({"cursor": "603", "accountId": "account-new"}, fh)
        self.assertEqual(self.driver._load_committed_cursor(), "603")

        self.driver._save_committed_cursor("218")
        with open(self.cursor, "r", encoding="utf-8") as fh:
            saved = json.load(fh)
        self.assertEqual(saved, {"cursor": "218", "accountId": "account-new"})

    def test_watch_uses_after_cursor_and_keeps_committed_cursor_when_fetch_fails(self):
        os.environ["FAKE_WX_WATCH_EVENTS"] = json.dumps([
            {"kind": "message.committed", "cursor": "101", "data": {"messageId": "msg-1", "threadId": "filehelper", "direction": "incoming"}},
            {"kind": "message.committed", "cursor": "102", "data": {"messageId": "msg-2", "threadId": "filehelper", "direction": "incoming"}},
        ])
        saved, watch_args = self.instrument()
        fetch_calls = []

        def fetch(message_id):
            fetch_calls.append(message_id)
            if message_id == "msg-1" and fetch_calls.count("msg-1") == 1:
                return None
            return {
                "id": message_id,
                "threadId": "filehelper",
                "senderId": "filehelper",
                "direction": "incoming",
                "type": 1,
                "body": "正文-" + message_id,
                "createdAt": "2026-12-25T03:12:02+00:00",
                "mentions": {"self": False},
            }

        self.driver._fetch_message = fetch
        published = self.capture_publisher()
        self.driver.start()
        self.assertTrue(self.wait_for(lambda: saved == ["101", "102"]), saved)
        self.driver.stop()

        self.assertEqual(fetch_calls, ["msg-1", "msg-1", "msg-2"])
        self.assertGreaterEqual(len(watch_args), 2)
        for args in watch_args:
            self.assertNotIn("--cursor-file", args)
            self.assertEqual(args[:2], ["messages", "watch"])
        self.assertEqual(watch_args[0], ["messages", "watch", "--after", "100"])
        self.assertEqual(watch_args[1], ["messages", "watch", "--after", "100"])
        with open(self.cursor, encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["cursor"], "102")
        message_events = [item for item in published if item[0] == "message"]
        self.assertEqual([item[2] for item in message_events], ["101", "102"])

    def test_watch_commits_cursor_only_after_publish_success(self):
        with open(self.cursor, "w", encoding="utf-8") as fh:
            json.dump({"cursor": "200"}, fh)
        os.environ["FAKE_WX_MESSAGE"] = json.dumps({
            "id": "msg-pub", "threadId": "filehelper", "senderId": "filehelper",
            "direction": "incoming", "type": 1, "body": "发布测试",
            "createdAt": "2026-12-25T03:12:02+00:00", "mentions": {"self": False},
        }, ensure_ascii=False)
        os.environ["FAKE_WX_WATCH_EVENTS"] = json.dumps([
            {"kind": "message.committed", "cursor": "201", "data": {"messageId": "msg-pub", "threadId": "filehelper", "direction": "incoming"}},
        ])
        saved, watch_args = self.instrument()
        original_publish = self.driver._publish_message
        attempts = []
        published = []

        def publish(message, cursor=None):
            attempts.append(message.get("id"))
            if len(attempts) == 1:
                raise RuntimeError("simulated publish failure")
            published.append(message.get("id"))
            original_publish(message, cursor=cursor)

        self.driver._publish_message = publish
        hub_events = self.capture_publisher()
        self.driver.start()
        self.assertTrue(self.wait_for(lambda: saved == ["201"]), saved)
        self.driver.stop()

        self.assertEqual(attempts, ["msg-pub", "msg-pub"])
        self.assertEqual(published, ["msg-pub"])
        self.assertGreaterEqual(len(watch_args), 2)
        for args in watch_args:
            self.assertNotIn("--cursor-file", args)
            self.assertEqual(args[:2], ["messages", "watch"])
        self.assertEqual(watch_args[0], ["messages", "watch", "--after", "200"])
        self.assertEqual(watch_args[1], ["messages", "watch", "--after", "200"])
        with open(self.cursor, encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["cursor"], "201")
        self.assertEqual(len([item for item in hub_events if item[0] == "message"]), 1)

    def test_event_ack_commits_cursor_only_after_ack(self):
        with open(self.cursor, "w", encoding="utf-8") as fh:
            json.dump({"cursor": "300"}, fh)
        os.environ["FAKE_WX_MESSAGE"] = json.dumps({
            "id": "msg-ack", "threadId": "filehelper", "senderId": "filehelper",
            "direction": "incoming", "type": 1, "body": "等待确认",
            "createdAt": "2026-12-25T03:12:02+00:00", "mentions": {"self": False},
        }, ensure_ascii=False)
        os.environ["FAKE_WX_WATCH_EVENTS"] = json.dumps([
            {"kind": "message.committed", "cursor": "301", "data": {"messageId": "msg-ack", "threadId": "filehelper", "direction": "incoming"}},
        ])
        saved, _watch_args = self.instrument()
        output = MemoryOutput()
        transport = nw.StdioTransport(output, ack_timeout=3.0)
        self.hub.set_publisher(transport.emit_event)
        self.driver.start()
        try:
            def has_event():
                return any(
                    item.get("type") == "event" and item.get("event") == "message"
                    for item in output.messages()
                )

            self.assertTrue(self.wait_for(has_event, timeout=6.0))
            message_event = next(
                item for item in output.messages()
                if item.get("type") == "event" and item.get("event") == "message"
            )
            self.assertEqual(message_event["cursor"], "301")
            self.assertIn("eventId", message_event)
            time.sleep(0.2)
            self.assertEqual(saved, [])
            with open(self.cursor, encoding="utf-8") as fh:
                self.assertEqual(json.load(fh)["cursor"], "300")
            self.assertEqual(transport.acknowledge(event_id=message_event["eventId"]), 1)
            self.assertTrue(self.wait_for(lambda: saved == ["301"]), saved)
            with open(self.cursor, encoding="utf-8") as fh:
                self.assertEqual(json.load(fh)["cursor"], "301")
        finally:
            self.driver.stop()
            transport.close("test done")

    def test_event_ack_timeout_keeps_cursor_and_reconnects_old_cursor(self):
        with open(self.cursor, "w", encoding="utf-8") as fh:
            json.dump({"cursor": "400"}, fh)
        os.environ["FAKE_WX_MESSAGE"] = json.dumps({
            "id": "msg-timeout", "threadId": "filehelper", "senderId": "filehelper",
            "direction": "incoming", "type": 1, "body": "超时重放",
            "createdAt": "2026-12-25T03:12:02+00:00", "mentions": {"self": False},
        }, ensure_ascii=False)
        os.environ["FAKE_WX_WATCH_EVENTS"] = json.dumps([
            {"kind": "message.committed", "cursor": "401", "data": {"messageId": "msg-timeout", "threadId": "filehelper", "direction": "incoming"}},
        ])
        saved, watch_args = self.instrument()
        output = MemoryOutput()
        transport = nw.StdioTransport(output, ack_timeout=0.35)
        self.hub.set_publisher(transport.emit_event)
        self.driver.start()
        try:
            self.assertTrue(
                self.wait_for(
                    lambda: any(
                        item.get("type") == "event" and item.get("event") == "message" and item.get("cursor") == "401"
                        for item in output.messages()
                    ),
                    timeout=6.0,
                )
            )
            self.assertTrue(self.wait_for(lambda: len(watch_args) >= 2, timeout=6.0), watch_args)
            self.assertEqual(watch_args[0], ["messages", "watch", "--after", "400"])
            self.assertEqual(watch_args[1], ["messages", "watch", "--after", "400"])
            self.assertEqual(saved, [])
            with open(self.cursor, encoding="utf-8") as fh:
                self.assertEqual(json.load(fh)["cursor"], "400")
        finally:
            self.driver.stop()
            transport.close("test done")

    def test_event_output_failure_never_commits_cursor(self):
        with open(self.cursor, "w", encoding="utf-8") as fh:
            json.dump({"cursor": "500"}, fh)
        os.environ["FAKE_WX_MESSAGE"] = json.dumps({
            "id": "msg-write-fail", "threadId": "filehelper", "senderId": "filehelper",
            "direction": "incoming", "type": 1, "body": "写失败",
            "createdAt": "2026-12-25T03:12:02+00:00", "mentions": {"self": False},
        }, ensure_ascii=False)
        os.environ["FAKE_WX_WATCH_EVENTS"] = json.dumps([
            {"kind": "message.committed", "cursor": "501", "data": {"messageId": "msg-write-fail", "threadId": "filehelper", "direction": "incoming"}},
        ])
        saved, watch_args = self.instrument()
        output = MemoryOutput()
        output.fail = BrokenPipeError("stdout closed")
        transport = nw.StdioTransport(output, ack_timeout=1.0)
        self.hub.set_publisher(transport.emit_event)
        stderr_io = io.StringIO()
        with contextlib.redirect_stderr(stderr_io):
            self.driver.start()
            try:
                self.assertTrue(self.wait_for(lambda: len(watch_args) >= 2, timeout=6.0), watch_args)
                time.sleep(0.2)
                self.assertEqual(saved, [])
                with open(self.cursor, encoding="utf-8") as fh:
                    self.assertEqual(json.load(fh)["cursor"], "500")
                self.assertEqual(output.writes, 1)
                stderr_text = stderr_io.getvalue()
                self.assertEqual(stderr_text.count("stdout 写入失败"), 1)
                self.assertGreaterEqual(stderr_text.count("事件发送未确认"), 1)
            finally:
                self.driver.stop()
                transport.close("test done")

    def test_watch_publishes_recall_without_message_id_and_advances_cursor(self):
        os.environ["FAKE_WX_MESSAGES"] = json.dumps({
            "msg-after-recall": {
                "id": "msg-after-recall", "threadId": "filehelper", "senderId": "filehelper",
                "direction": "incoming", "type": 1, "body": "撤回后的下一条消息",
                "createdAt": "2026-12-29T08:46:00+00:00", "mentions": {"self": False},
            },
        }, ensure_ascii=False)
        os.environ["FAKE_WX_WATCH_EVENTS"] = json.dumps([
            {
                "kind": "message.recalled",
                "cursor": "101",
                "data": {
                    "observedAt": "2026-12-29T08:45:00+00:00",
                    "origin": "live",
                    "serverId": "6210912904124229767",
                    "threadId": "room@chatroom",
                },
            },
            {
                "kind": "message.committed",
                "cursor": "102",
                "data": {"messageId": "msg-after-recall", "threadId": "filehelper", "direction": "incoming"},
            },
        ], ensure_ascii=False)
        saved, watch_args = self.instrument()
        published = self.capture_publisher()
        self.driver.start()
        try:
            self.assertTrue(self.wait_for(lambda: saved == ["101", "102"], 8.0), saved)
        finally:
            self.driver.stop()
        message_events = [item for item in published if item[0] == "message"]
        self.assertEqual([item[2] for item in message_events], ["101", "102"])
        recall = message_events[0][1]
        self.assertEqual(recall["kind"], "system")
        self.assertEqual(recall["content"], "消息已撤回")
        self.assertEqual(recall["conversationId"], "room@chatroom")
        self.assertEqual(recall["externalId"], "6210912904124229767")
        self.assertEqual(recall["meta"]["recall"]["targetExternalId"], "6210912904124229767")
        self.assertEqual(recall["meta"]["recall"]["observedAt"], "2026-12-29T08:45:00+00:00")
        self.assertEqual(message_events[1][1]["externalId"], "msg-after-recall")
        self.assertEqual(message_events[1][1]["content"], "撤回后的下一条消息")
        with open(self.cursor, encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["cursor"], "102")
        self.assertEqual(watch_args[0], ["messages", "watch", "--after", "100"])



class WorkerDispatchTest(unittest.TestCase):
    def setUp(self):
        self.hub = nw.EventHub()
        self.driver = FakeDriver(self.hub)
        self.app = nw.NativeWorkerApp(self.driver)

    def dispatch(self, method, path, body=None):
        return self.app.dispatch(method, path, body)

    def test_health_offline_and_route_error_responses(self):
        status, body = self.dispatch("GET", "/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["driver"], "wx-bridge-native")
        self.assertEqual(body["account"]["wxid"], "wxid_bot")
        status, body = self.dispatch("GET", "/health?probe=1")
        self.assertEqual(status, 200)
        self.driver.online = False
        status, body = self.dispatch("GET", "/health")
        self.assertEqual(status, 503)
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"]["code"], "offline")
        for method, path in (("GET", "/events"), ("GET", "/missing"), ("POST", "/missing")):
            status, body = self.dispatch(method, path, {} if method == "POST" else None)
            self.assertEqual(status, 404)
            self.assertEqual(body, {"ok": False, "error": {"code": "unsupported", "message": "not found"}})
        status, body = self.dispatch("POST", "/messages", "not-an-object")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], {"code": "invalid", "message": "invalid JSON body"})
        status, body = self.dispatch("PATCH", "/health")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "invalid")

    def test_send_validation_success_and_error(self):
        status, body = self.dispatch("POST", "/messages", {"conversationId": "filehelper", "kind": "text", "content": "你好", "requestId": "r1"})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["messageId"], "wxmsg_1")
        self.assertEqual(self.driver.sent, [("filehelper", "你好", "r1", "text", "")])

        _, body = self.dispatch("POST", "/messages", {"conversationId": "", "kind": "text", "content": "x"})
        self.assertEqual(body["error"]["code"], "invalid")
        _, body = self.dispatch("POST", "/messages", {"conversationId": "filehelper", "kind": "audio", "content": "x"})
        self.assertEqual(body["error"]["code"], "unsupported")
        _, body = self.dispatch("POST", "/messages", {"conversationId": "filehelper", "kind": "image", "content": "x"})
        self.assertEqual(body["error"]["code"], "invalid")
        fd, media_path = tempfile.mkstemp(suffix=".png")
        os.close(fd)
        try:
            _, body = self.dispatch(
                "POST",
                "/messages",
                {"conversationId": "filehelper", "kind": "image", "mediaPath": media_path, "requestId": "r-img"},
            )
            self.assertTrue(body["ok"])
            self.assertEqual(self.driver.sent[-1], ("filehelper", "", "r-img", "image", media_path))
        finally:
            os.unlink(media_path)
        self.driver.fail = ("risk", "操作频繁")
        _, body = self.dispatch("POST", "/messages", {"conversationId": "filehelper", "kind": "text", "content": "x"})
        self.assertEqual(body["error"]["code"], "risk")
        self.driver.fail = None
        _, body = self.dispatch("POST", "/media", {"conversationId": "filehelper", "messageId": "m1", "maxBytes": 1024})
        self.assertTrue(body["ok"])
        self.assertEqual(self.driver.media_calls[-1], ("filehelper", "m1", 1024))
        self.assertTrue(base64.b64decode(body["media"]["contentBase64"]).startswith(b"\x89PNG"))
        _, body = self.dispatch("POST", "/media", {"conversationId": "filehelper"})
        self.assertEqual(body["error"]["code"], "invalid")

    def test_sticker_and_protocol_endpoints(self):
        status, body = self.dispatch("GET", "/stickers")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["items"][0]["id"], "stk-1")
        status, body = self.dispatch("POST", "/stickers/preview", {"id": "stk-1"})
        self.assertTrue(body["ok"])
        self.assertTrue(base64.b64decode(body["preview"]["contentBase64"]).startswith(b"\x89PNG"))
        _, body = self.dispatch("POST", "/messages", {"conversationId": "filehelper", "kind": "sticker"})
        self.assertEqual(body["error"]["code"], "invalid")
        _, body = self.dispatch("POST", "/messages", {"conversationId": "filehelper", "kind": "sticker", "stickerId": "stk-1", "requestId": "r-stk"})
        self.assertTrue(body["ok"])
        self.assertEqual(self.driver.last_send["sticker_id"], "stk-1")
        self.assertEqual(self.driver.sent[-1][3], "sticker")

        _, body = self.dispatch("POST", "/messages", {
            "conversationId": "filehelper", "kind": "text", "content": "回复",
            "quoteMessageId": "m1", "mentions": ["wxid_member"], "mentionAll": True,
        })
        self.assertEqual(self.driver.last_send["options"]["quoteMessageId"], "m1")
        self.assertEqual(self.driver.last_send["options"]["mentions"], ["wxid_member"])
        self.assertTrue(self.driver.last_send["options"]["mentionAll"])

        _, body = self.dispatch("POST", "/chats", {"conversationId": "room@chatroom", "action": "get"})
        self.assertTrue(body["ok"])
        self.assertEqual(body["chat"]["displayName"], "测试聊天")
        _, body = self.dispatch("POST", "/chats", {"conversationId": "room@chatroom", "action": "unread"})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["state"], "completed")
        _, body = self.dispatch("POST", "/group-members", {"conversationId": "room@chatroom", "limit": 10})
        self.assertEqual(body["items"][0]["id"], "wxid_member")
        _, body = self.dispatch("POST", "/messages/recall", {"conversationId": "filehelper", "messageId": "m1"})
        self.assertTrue(body["recalled"])
        _, body = self.dispatch("POST", "/avatar", {"kind": "contact", "target": "wxid_friend"})
        self.assertEqual(body["error"]["code"], "unsupported")

    def test_stdio_only_entrypoint(self):
        self.assertTrue(nw.parse_args(["--stdio"]).stdio)
        self.assertTrue(nw.parse_args([]).stdio)
        self.assertNotIn("http", nw.__dict__)
        self.assertNotIn("serve_forever", nw.__dict__)
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                nw.parse_args(["--port", "8791"])


class StdioTransportTest(unittest.TestCase):
    def wait_for_event(self, output, cursor, timeout=3.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            for item in output.messages():
                if item.get("type") == "event" and item.get("cursor") == cursor:
                    return item
            time.sleep(0.02)
        return None

    def test_event_ack_by_event_id_and_cursor(self):
        output = MemoryOutput()
        transport = nw.StdioTransport(output, ack_timeout=2.0)
        errors = []

        def emit(cursor):
            try:
                transport.emit_event("message", {"seq": cursor}, cursor=cursor)
            except Exception as exc:
                errors.append(exc)

        for cursor in ("700", "701"):
            thread = threading.Thread(target=emit, args=(cursor,))
            thread.start()
            event = self.wait_for_event(output, cursor)
            self.assertIsNotNone(event)
            self.assertTrue(thread.is_alive(), "带 cursor 的事件应阻塞等待 ack")
            if cursor == "700":
                self.assertEqual(transport.acknowledge(event_id=event["eventId"]), 1)
            else:
                self.assertEqual(transport.acknowledge(cursor="701"), 1)
            thread.join(timeout=2.0)
            self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])

    def test_event_without_cursor_returns_without_ack(self):
        output = MemoryOutput()
        transport = nw.StdioTransport(output, ack_timeout=2.0)
        transport.emit_event("status", {"online": True})
        [event] = output.messages()
        self.assertEqual(event["type"], "event")
        self.assertEqual(event["event"], "status")
        self.assertIn("eventId", event)
        self.assertNotIn("cursor", event)
        self.assertEqual(event["data"], {"online": True})

    def test_event_ack_timeout_does_not_accept_late_ack(self):
        output = MemoryOutput()
        transport = nw.StdioTransport(output, ack_timeout=0.15)
        errors = []

        def emit():
            try:
                transport.emit_event("message", {"seq": 601}, cursor="601")
            except Exception as exc:
                errors.append(exc)

        thread = threading.Thread(target=emit)
        thread.start()
        thread.join(timeout=2.0)
        self.assertFalse(thread.is_alive())
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], nw.EventAckTimeout)
        self.assertEqual(transport.acknowledge(cursor="601"), 0)

    def test_close_cancels_pending_ack_without_success(self):
        output = MemoryOutput()
        transport = nw.StdioTransport(output, ack_timeout=5.0)
        errors = []

        def emit():
            try:
                transport.emit_event("message", {"seq": 602}, cursor="602")
            except Exception as exc:
                errors.append(exc)

        thread = threading.Thread(target=emit)
        thread.start()
        self.assertIsNotNone(self.wait_for_event(output, "602"))
        transport.close("worker stopping")
        thread.join(timeout=2.0)
        self.assertFalse(thread.is_alive())
        self.assertEqual(len(errors), 1)
        self.assertIsInstance(errors[0], nw.EventDeliveryError)
        self.assertNotIsInstance(errors[0], nw.EventAckTimeout)

    def test_stdout_failure_logs_once_and_drops_pending_event(self):
        output = MemoryOutput()
        output.fail = BrokenPipeError("stdout closed")
        failures = []
        transport = nw.StdioTransport(output, ack_timeout=1.0, on_output_failure=failures.append)
        stderr_io = io.StringIO()
        with contextlib.redirect_stderr(stderr_io):
            for _ in range(5):
                self.assertFalse(transport.write_message({"type": "ready"}))
            self.assertTrue(transport.output_failed)
            with self.assertRaises(nw.EventDeliveryError) as ctx:
                transport.emit_event("message", {"seq": 603}, cursor="603")
            self.assertNotIsInstance(ctx.exception, nw.EventAckTimeout)
        self.assertEqual(output.writes, 1)
        self.assertEqual(len(failures), 1)
        self.assertEqual(stderr_io.getvalue().count("stdout 写入失败"), 1)


class StdioRuntimeTest(unittest.TestCase):
    def test_concurrent_requests_do_not_mix_responses(self):
        output = MemoryOutput()
        runtime = nw.StdioWorkerRuntime(
            SlowChatDriver(nw.EventHub()),
            input_stream=io.StringIO(""),
            output_stream=output,
            ack_timeout=1.0,
        )
        for index in range(8):
            runtime._handle_input_line(json.dumps({
                "id": "req-{}".format(index),
                "method": "POST",
                "path": "/chats",
                "body": {"conversationId": "c-{}".format(index), "action": "get"},
            }))
        self.assertTrue(runtime._wait_for_requests(5.0))
        messages = output.messages()
        self.assertEqual(len(messages), 8)
        by_id = {}
        for message in messages:
            self.assertEqual(message["type"], "response")
            self.assertEqual(message["status"], 200)
            by_id[message["id"]] = message
        self.assertEqual(set(by_id), {"req-{}".format(i) for i in range(8)})
        for index in range(8):
            body = by_id["req-{}".format(index)]["body"]
            self.assertTrue(body["ok"])
            self.assertEqual(body["chat"]["id"], "c-{}".format(index))

    def test_invalid_stdin_lines_and_protocol_errors(self):
        output = MemoryOutput()
        runtime = nw.StdioWorkerRuntime(
            FakeDriver(nw.EventHub()),
            input_stream=io.StringIO(""),
            output_stream=output,
            ack_timeout=1.0,
        )
        stderr_io = io.StringIO()
        with contextlib.redirect_stderr(stderr_io):
            runtime._handle_input_line("{broken")
            runtime._handle_input_line("[1,2]")
            runtime._handle_input_line("")
            runtime._handle_input_line(json.dumps({"method": "GET", "path": "/health"}))
            runtime._handle_input_line(json.dumps({"id": "r1", "method": "PATCH", "path": "/health"}))
            runtime._handle_input_line(json.dumps({"id": "r2", "method": "GET", "path": ""}))
            runtime._handle_input_line(json.dumps({"id": "r3", "method": "GET", "path": "/unknown"}))
            runtime._handle_input_line(json.dumps({"id": "r4", "method": "POST", "path": "/messages", "body": ["bad"]}))
            runtime._handle_input_line(json.dumps({"type": "ack"}))
            runtime._handle_input_line(json.dumps({"type": "weird"}))
            self.assertTrue(runtime._wait_for_requests(3.0))
        responses = {m["id"]: m for m in output.messages() if m.get("type") == "response"}
        self.assertEqual(set(responses), {"r1", "r2", "r3", "r4"})
        for request_id in ("r1", "r2"):
            self.assertEqual(responses[request_id]["status"], 400)
            self.assertEqual(responses[request_id]["body"]["error"]["code"], "invalid")
        self.assertEqual(responses["r3"]["status"], 404)
        self.assertEqual(responses["r3"]["body"]["error"]["code"], "unsupported")
        self.assertEqual(responses["r4"]["status"], 400)
        self.assertEqual(responses["r4"]["body"]["error"], {"code": "invalid", "message": "invalid JSON body"})
        self.assertIn("无法解析", stderr_io.getvalue())
        self.assertIn("缺少 eventId/cursor", stderr_io.getvalue())

    def test_stdin_ack_forms_release_event_waiter(self):
        output = MemoryOutput()
        runtime = nw.StdioWorkerRuntime(
            FakeDriver(nw.EventHub()),
            input_stream=io.StringIO(""),
            output_stream=output,
            ack_timeout=2.0,
        )
        errors = []

        def wait_event(cursor, ack_builder):
            def emit():
                try:
                    runtime.transport.emit_event("message", {"seq": cursor}, cursor=cursor)
                except Exception as exc:
                    errors.append(exc)

            thread = threading.Thread(target=emit)
            thread.start()
            event = None
            deadline = time.time() + 3.0
            while time.time() < deadline and event is None:
                for item in output.messages():
                    if item.get("type") == "event" and item.get("cursor") == cursor:
                        event = item
                        break
                time.sleep(0.02)
            self.assertIsNotNone(event)
            runtime._handle_input_line(json.dumps(ack_builder(event), ensure_ascii=False))
            thread.join(timeout=2.0)
            self.assertFalse(thread.is_alive())

        wait_event("710", lambda event: {"type": "ack", "eventId": event["eventId"]})
        wait_event("711", lambda event: {"type": "ack", "cursor": "711"})
        wait_event("712", lambda event: {"type": "event_ack", "id": event["eventId"]})
        self.assertEqual(errors, [])


class StdioProcessTest(unittest.TestCase):
    def read_ready(self, worker):
        first = worker.read_message(timeout=6.0)
        self.assertEqual(first, {"type": "ready"})

    def test_ready_request_response_and_stdout_is_json_only(self):
        with WorkerProcess(cursor="100", ack_timeout=5.0) as worker:
            self.read_ready(worker)
            worker.send_request("req-health", "GET", "/health")
            response = worker.wait_for(
                lambda m: m.get("type") == "response" and m.get("id") == "req-health",
                timeout=6.0,
            )
            self.assertEqual(response["status"], 200)
            self.assertTrue(response["body"]["ok"])
            self.assertEqual(response["body"]["driver"], "wx-bridge-native")
            self.assertEqual(response["body"]["account"]["wxid"], "wxid_bot")

            worker.send_request("req-send", "POST", "/messages", {
                "conversationId": "filehelper", "kind": "text", "content": "你好", "requestId": "r1",
            })
            response = worker.wait_for(
                lambda m: m.get("type") == "response" and m.get("id") == "req-send",
                timeout=6.0,
            )
            self.assertEqual(response["status"], 200)
            self.assertTrue(response["body"]["ok"])
            self.assertEqual(response["body"]["messageId"], "srv-1")

            worker.send_request("req-bad", "POST", "/messages", "not-object")
            response = worker.wait_for(
                lambda m: m.get("type") == "response" and m.get("id") == "req-bad",
                timeout=6.0,
            )
            self.assertEqual(response["status"], 400)
            self.assertEqual(response["body"]["error"], {"code": "invalid", "message": "invalid JSON body"})

            worker.send_request("req-missing", "POST", "/no-such-route", {})
            response = worker.wait_for(
                lambda m: m.get("type") == "response" and m.get("id") == "req-missing",
                timeout=6.0,
            )
            self.assertEqual(response["status"], 404)
            self.assertEqual(response["body"]["error"]["code"], "unsupported")

            worker.send_raw("not-json\n")
            worker.send_raw('{"id":123,"method":"GET","path":"/health"}\n')
            worker.send_request("req-after", "GET", "/stickers")
            response = worker.wait_for(
                lambda m: m.get("type") == "response" and m.get("id") == "req-after",
                timeout=6.0,
            )
            self.assertEqual(response["status"], 200)
            self.assertTrue(response["body"]["ok"])
            worker.close_stdin()
            self.assertEqual(worker.wait_exit(timeout=6.0), 0)
            for raw in worker.stdout_lines():
                parsed = json.loads(raw)
                self.assertIn(parsed.get("type"), ("ready", "response", "event"))
            self.assertNotIn("Traceback", worker.stderr_text())

    def test_concurrent_requests_over_stdio_keep_response_ids(self):
        with WorkerProcess(cursor="100", ack_timeout=5.0) as worker:
            self.read_ready(worker)
            for index in range(8):
                worker.send_request("req-{}".format(index), "POST", "/chats", {
                    "conversationId": "c-{}".format(index), "action": "get",
                })
            responses = worker.wait_for_count(
                lambda m: m.get("type") == "response",
                8,
                timeout=10.0,
            )
            by_id = {item["id"]: item for item in responses}
            self.assertEqual(len(by_id), 8)
            for index in range(8):
                body = by_id["req-{}".format(index)]["body"]
                self.assertTrue(body["ok"])
                self.assertEqual(body["chat"]["id"], "c-{}".format(index))
            worker.close_stdin()
            self.assertEqual(worker.wait_exit(timeout=6.0), 0)
            for raw in worker.stdout_lines():
                json.loads(raw)

    def test_event_ack_commits_cursor(self):
        env = {
            "FAKE_WX_MESSAGE": json.dumps({
                "id": "msg-ack", "threadId": "filehelper", "senderId": "filehelper",
                "direction": "incoming", "type": 1, "body": "需要确认",
                "createdAt": "2026-12-25T03:12:02+00:00", "mentions": {"self": False},
            }, ensure_ascii=False),
            "FAKE_WX_WATCH_EVENTS": json.dumps([
                {"kind": "message.committed", "cursor": "101", "data": {"messageId": "msg-ack", "threadId": "filehelper", "direction": "incoming"}},
            ]),
        }
        with WorkerProcess(cursor="100", ack_timeout=5.0, env=env) as worker:
            self.read_ready(worker)
            event = worker.wait_for(
                lambda m: m.get("type") == "event" and m.get("event") == "message" and m.get("cursor") == "101",
                timeout=8.0,
            )
            self.assertIn("eventId", event)
            self.assertEqual(event["data"]["externalId"], "msg-ack")
            self.assertEqual(event["data"]["content"], "需要确认")
            time.sleep(0.2)
            self.assertEqual(worker.cursor_value(), "100")
            worker.send({"type": "ack", "eventId": event["eventId"]})
            self.assertTrue(worker.wait_for_cursor("101", timeout=5.0), worker.cursor_value())
            worker.close_stdin()
            self.assertEqual(worker.wait_exit(timeout=6.0), 0)

    def test_event_unacked_timeout_replays_with_old_cursor(self):
        env = {
            "FAKE_WX_MESSAGE": json.dumps({
                "id": "msg-replay", "threadId": "filehelper", "senderId": "filehelper",
                "direction": "incoming", "type": 1, "body": "超时重放",
                "createdAt": "2026-12-25T03:12:02+00:00", "mentions": {"self": False},
            }, ensure_ascii=False),
            "FAKE_WX_WATCH_EVENTS": json.dumps([
                {"kind": "message.committed", "cursor": "101", "data": {"messageId": "msg-replay", "threadId": "filehelper", "direction": "incoming"}},
            ]),
        }
        with WorkerProcess(cursor="100", ack_timeout=0.35, env=env) as worker:
            self.read_ready(worker)
            events = worker.wait_for_count(
                lambda m: m.get("type") == "event" and m.get("event") == "message" and m.get("cursor") == "101",
                2,
                timeout=10.0,
            )
            self.assertNotEqual(events[0]["eventId"], events[1]["eventId"])
            self.assertEqual(worker.cursor_value(), "100")
            watch_calls = [argv for argv in worker.calls() if "messages" in argv and "watch" in argv]
            self.assertGreaterEqual(len(watch_calls), 2)
            for argv in watch_calls:
                self.assertIn("--after", argv)
                self.assertEqual(argv[argv.index("--after") + 1], "100")
            worker.close_stdin()
            self.assertEqual(worker.wait_exit(timeout=6.0), 0)
            self.assertEqual(worker.cursor_value(), "100")

    def test_stdin_eof_stops_worker_cleanly(self):
        with WorkerProcess(cursor="100", ack_timeout=5.0) as worker:
            self.read_ready(worker)
            worker.close_stdin()
            self.assertEqual(worker.wait_exit(timeout=6.0), 0)
            self.assertNotIn("Traceback", worker.stderr_text())

    def test_sigterm_stops_worker_cleanly(self):
        with WorkerProcess(cursor="100", ack_timeout=5.0) as worker:
            self.read_ready(worker)
            worker.terminate()
            self.assertEqual(worker.wait_exit(timeout=6.0), 0)
            self.assertNotIn("Traceback", worker.stderr_text())



class SocialProtocolTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.wx = os.path.join(self.tmp.name, "fake-wx")
        with open(self.wx, "w", encoding="utf-8") as fh:
            fh.write(FAKE_WX)
        os.chmod(self.wx, 0o755)
        self.log = os.path.join(self.tmp.name, "wx.log")
        self.old_log = os.environ.get("FAKE_WX_LOG")
        os.environ["FAKE_WX_LOG"] = self.log
        self.hub = nw.EventHub()
        self.driver = nw.NativeCoreDriver(
            self.hub, wx_bin=self.wx, server_url="http://127.0.0.1:18990",
            token_file="/tmp/not-a-real-token-file", account="wxbridge", command_timeout=5.0,
        )
        self.app = nw.NativeWorkerApp(self.driver)

    def tearDown(self):
        self.driver.stop()
        if self.old_log is None:
            os.environ.pop("FAKE_WX_LOG", None)
        else:
            os.environ["FAKE_WX_LOG"] = self.old_log
        self.tmp.cleanup()

    def calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log, encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def last_command(self, *needles, allow_help=False):
        # 后台 watch 线程也会并发写 CLI 日志；按内容定位目标调用，忽略能力探测的 --help。
        for argv in reversed(self.calls()):
            if not allow_help and "--help" in argv:
                continue
            if all(needle in argv for needle in needles):
                return argv
        raise AssertionError("未找到 CLI 调用 {}，最近调用：{}".format(needles, self.calls()[-4:]))

    def post(self, path, payload):
        return self.app.dispatch("POST", path, payload)

    def test_legacy_binary_reject_falls_back_to_local_delete_only(self):
        os.environ["FAKE_WX_NO_REJECT"] = "1"
        try:
            _, body = self.post("/friend-requests", {"action": "reject", "payload": {"id": "req-legacy", "expectedVersion": "v3"}})
            self.assertTrue(body["ok"])
            self.assertEqual(body["result"]["remoteApplied"], False)
            self.assertEqual(body["result"]["remoteRejected"], False)
            self.assertEqual(body["result"]["localOnly"], True)
            self.assertEqual(body["result"]["fallbackReason"], "native_core_reject_capability_missing_local_delete")
            argv = self.last_command("contacts", "requests", "delete")
            self.assertIn("--expected-version", argv)
            self.assertFalse(any("reject" in call and "--help" not in call for call in self.calls()))
        finally:
            os.environ.pop("FAKE_WX_NO_REJECT", None)

    def test_health_declares_social_capabilities(self):
        status, body = self.app.dispatch("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["version"], "1.1")
        self.assertTrue(body["capabilities"]["moments"])
        self.assertTrue(body["capabilities"]["friendRequests"])
        self.assertTrue(body["capabilities"]["friendRequestRemoteReject"])
        self.assertFalse(body["capabilities"]["friendRequestRemoteCancel"])

    def test_contacts_friend_request_moments_and_groups_protocol(self):
        _, body = self.post("/contacts", {"action": "list", "payload": {"limit": 5, "search": "wxid"}})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["items"][0]["id"], "wxid_a")
        self.assertIn("find", self.last_command("contacts", "find"))
        _, body = self.post("/contacts", {"action": "list", "payload": {"limit": 5}})
        self.assertTrue(body["ok"])
        list_argv = self.last_command("contacts", "list")
        self.assertIn("list", list_argv)
        self.assertNotIn("--search", list_argv)
        _, body = self.post("/groups", {"action": "list", "payload": {"search": "找到"}})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["items"][0]["id"], "room-found@chatroom")
        self.assertIn("find", self.last_command("groups", "find"))
        _, body = self.post("/contacts", {"action": "set", "payload": {"id": "wxid_a", "remark": "朋友"}})
        self.assertTrue(body["ok"])
        self.assertIn("--remark", self.last_command("contacts", "set"))
        _, body = self.post("/contacts", {"action": "set", "payload": {"id": "wxid_a", "starred": True}})
        self.assertTrue(body["ok"])
        self.assertIn("--starred", self.last_command("contacts", "set"))
        _, body = self.post("/contacts", {"action": "set", "payload": {"id": "wxid_a", "remarkImage": "/tmp/a.png"}})
        self.assertTrue(body["ok"])
        self.assertIn("--remark-image", self.last_command("contacts", "set"))
        # privacy 多个子字段属于同一类变更，可合并；跨类多变更必须提前拒绝，避免 CLI 必然失败。
        _, body = self.post("/contacts", {"action": "set", "payload": {"id": "wxid_a", "chatsOnly": True, "hideMyPosts": True}})
        self.assertTrue(body["ok"])
        argv = self.last_command("contacts", "set")
        self.assertIn("--chats-only", argv)
        self.assertIn("--hide-my-posts", argv)
        before_bad = len(self.calls())
        _, body = self.post("/contacts", {"action": "set", "payload": {"id": "wxid_a", "remark": "朋友", "starred": True, "remarkImage": "/tmp/a.png"}})
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"]["code"], "invalid")
        self.assertIn("拆分为多次调用", body["error"]["message"])
        self.assertEqual(len(self.calls()), before_bad)
        _, body = self.post("/contact-labels", {"action": "create", "payload": {"name": "新标签"}})
        self.assertTrue(body["ok"])
        self.assertIn("create", self.last_command("contacts", "labels"))

        # 好友申请 accept 必须带 expectedVersion，透传幂等键与隐私参数；reject 明确仅本地
        _, body = self.post("/friend-requests", {"action": "accept", "payload": {"id": "req-1"}})
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"]["code"], "invalid")
        _, body = self.post("/friend-requests", {"action": "accept", "payload": {"id": "req-1", "expectedVersion": "v1", "chatsOnly": True, "idempotencyKey": "key-1"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("contacts", "requests", "accept")
        self.assertIn("--chats-only", argv)
        self.assertIn("--idempotency-key", argv)
        _, body = self.post("/friend-requests", {"action": "reject", "payload": {"id": "req-1", "expectedVersion": "v1", "idempotencyKey": "reject-key-1"}})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["remoteApplied"], True)
        self.assertEqual(body["result"]["remoteRejected"], True)
        self.assertEqual(body["result"]["localOnly"], False)
        self.assertEqual(body["result"]["operationId"], "op-reject")
        argv = self.last_command("contacts", "requests", "reject")
        self.assertIn("--expected-version", argv)
        self.assertIn("--idempotency-key", argv)
        _, body = self.post("/friend-requests", {"action": "cancel", "payload": {"id": "req-out", "expectedVersion": "v2"}})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["remoteApplied"], False)
        self.assertEqual(body["result"]["remoteCanceled"], False)
        self.assertEqual(body["result"]["localOnly"], True)
        self.assertIn("delete", self.last_command("contacts", "requests", "delete"))

        _, body = self.post("/moments", {"action": "post", "payload": {"text": "你好", "onlyMe": True, "mentions": ["wxid_a"], "idempotencyKey": "post-1"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("moments", "post")
        self.assertIn("--only-me", argv)
        self.assertIn("--idempotency-key", argv)
        _, body = self.post("/moments", {"action": "media", "payload": {"id": "m-1", "index": 0}})
        self.assertTrue(body["ok"])
        self.assertTrue(base64.b64decode(body["result"]["media"]["contentBase64"]).startswith(b"\x89PNG"))
        self.assertEqual(body["result"]["media"]["contentType"], "image/png")
        self.assertIn("--output", self.last_command("moments", "media"))
        _, body = self.post("/moments", {"action": "download", "payload": {"ids": ["m-1"], "format": "dir"}})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["files"][0]["name"], "a.jpg")

        _, body = self.post("/groups", {"action": "find", "payload": {"query": "测试群"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("groups", "find")
        _, body = self.post("/groups", {"action": "lookup", "payload": {"id": "room1@chatroom"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("groups", "lookup")
        _, body = self.post("/groups", {"action": "create", "payload": {"members": ["wxid_a", "wxid_b"], "name": "新群", "idempotencyKey": "g-1"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("groups", "create")
        self.assertIn("wxid_a", argv)
        self.assertIn("--name", argv)
        _, body = self.post("/groups", {"action": "qr-code", "payload": {"id": "room-new@chatroom"}})
        self.assertTrue(body["ok"])
        self.assertTrue(base64.b64decode(body["result"]["media"]["contentBase64"]).startswith(b"\x89PNG"))


    def test_sticker_preview_supports_prepared_and_contact_sheet(self):
        _, body = self.post("/stickers/preview", {"id": "stk-1"})
        self.assertTrue(body["ok"], body)
        self.assertEqual(body["preview"]["contentType"], "image/png")
        argv = self.last_command("stickers", "preview", "stk-1")
        self.assertNotIn("--prepared", argv)

        _, body = self.post("/stickers/preview", {"preparedId": "prep-1", "contactSheet": True})
        self.assertTrue(body["ok"], body)
        argv = self.last_command("stickers", "preview", "--prepared", "prep-1")
        self.assertIn("--contact-sheet", argv)
        self.assertNotIn("stk-1", argv)

        for payload in ({}, {"id": "stk-1", "preparedId": "prep-1"}):
            _, bad = self.post("/stickers/preview", payload)
            self.assertFalse(bad["ok"])
            self.assertEqual(bad["error"]["code"], "invalid")


class AdvancedMessageDispatchTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.wx = os.path.join(self.tmp.name, "fake-wx")
        with open(self.wx, "w", encoding="utf-8") as fh:
            fh.write(FAKE_WX)
        os.chmod(self.wx, 0o755)
        self.log = os.path.join(self.tmp.name, "wx.log")
        self.old_log = os.environ.get("FAKE_WX_LOG")
        os.environ["FAKE_WX_LOG"] = self.log
        self.hub = nw.EventHub()
        self.driver = nw.NativeCoreDriver(
            self.hub, wx_bin=self.wx, server_url="http://127.0.0.1:18990",
            token_file="/tmp/not-a-real-token-file", account="wxbridge", command_timeout=5.0,
        )
        self.app = nw.NativeWorkerApp(self.driver)

    def tearDown(self):
        self.driver.stop()
        if self.old_log is None:
            os.environ.pop("FAKE_WX_LOG", None)
        else:
            os.environ["FAKE_WX_LOG"] = self.old_log
        self.tmp.cleanup()

    def calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log, encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def last_command(self, *needles):
        for argv in reversed(self.calls()):
            if "--help" in argv:
                continue
            if all(needle in argv for needle in needles):
                return argv
        raise AssertionError("未找到 CLI 调用 {}，最近调用：{}".format(needles, self.calls()[-4:]))

    def test_advanced_send_native_paths(self):
        cases = (
            ({"action": "link", "url": "https://example.com/a", "title": "标题", "description": "描述", "thumbnailUrl": "https://example.com/t.png"},
             ["--share", "https://example.com/a", "--title", "标题", "--description", "描述", "--thumbnail-url", "https://example.com/t.png"]),
            ({"action": "music", "url": "https://example.com/song", "title": "歌", "singer": "歌手", "album": "专辑", "audioUrl": "https://example.com/a.mp3", "coverUrl": "https://example.com/c.jpg"},
             ["--music", "https://example.com/song", "--title", "歌", "--singer", "歌手", "--album", "专辑", "--audio-url", "https://example.com/a.mp3", "--cover-url", "https://example.com/c.jpg"]),
            ({"action": "contact-card", "contactId": "wxid_friend"}, ["--contact-card", "wxid_friend"]),
            ({"action": "location", "latitude": 22.5, "longitude": 114.05, "title": "深圳", "address": "南山", "coordinateSystem": "gcj02"},
             ["--location", "22.5,114.05", "--title", "深圳", "--address", "南山", "--coordinate-system", "gcj02"]),
            ({"action": "group-note", "title": "群笔记", "text": "第一条", "format": "模板", "extra": "补充"},
             ["--group-note-title", "群笔记", "--text", "第一条", "--group-note-format", "模板", "--group-note-extra", "补充"]),
            ({"action": "group-note", "joinMessageId": "local-msg-1", "text": "追加"},
             ["--group-note-join", "local-msg-1", "--text", "追加"]),
            ({"action": "pat", "userId": "wxid_friend", "messageId": "local-msg-1"}, ["--pat", "wxid_friend", "--pat-message", "local-msg-1"]),
        )
        for index, (native, expected_args) in enumerate(cases):
            _, body = self.app.dispatch("POST", "/messages", {
                "conversationId": "room@chatroom", "kind": "text", "content": "summary",
                "requestId": "out-adv-{}".format(index), "nativeSend": native,
            })
            self.assertTrue(body["ok"], body)
            argv = self.last_command("messages", "send", "--idempotency-key", "out-adv-{}".format(index))
            self.assertEqual(argv[argv.index("send") + 1], "room@chatroom")
            for expected in expected_args:
                self.assertIn(expected, argv)
            self.assertIn("--wait", argv)
            self.assertIn("30", argv)
        _, body = self.app.dispatch("POST", "/messages", {
            "conversationId": "room@chatroom", "nativeSend": {"action": "pat"},
            "requestId": "out-adv-invalid",
        })
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"]["code"], "invalid")

    def test_forward_dispatch_and_validation(self):
        _, body = self.app.dispatch("POST", "/messages", {
            "conversationId": "room@chatroom", "kind": "text", "content": "转发",
            "requestId": "out-forward-1",
            "nativeForward": {"messageIds": ["m1", "m2"], "fromChat": "source@chatroom", "mode": "combine", "title": "记录", "note": "附言"},
        })
        self.assertTrue(body["ok"], body)
        argv = self.last_command("messages", "forward", "out-forward-1")
        self.assertEqual(argv[1:8], ["messages", "forward", "room@chatroom", "m1", "m2", "--from", "source@chatroom"])
        self.assertIn("--mode", argv)
        self.assertIn("combine", argv)
        self.assertIn("--title", argv)
        self.assertIn("--note", argv)
        self.assertIn("--idempotency-key", argv)
        self.assertIn("out-forward-1", argv)
        for forward, code in (
            ({"messageIds": []}, "invalid"),
            ({"messageIds": ["m1"], "mode": "other"}, "invalid"),
            ({"messageIds": ["m1"], "mode": "separate", "title": "不允许"}, "invalid"),
            ({"messageIds": ["-bad"]}, "invalid"),
        ):
            _, bad = self.app.dispatch("POST", "/messages", {"conversationId": "room@chatroom", "nativeForward": forward})
            self.assertFalse(bad["ok"])
            self.assertEqual(bad["error"]["code"], code)
        _, both = self.app.dispatch("POST", "/messages", {
            "conversationId": "room@chatroom", "nativeSend": {"action": "pat", "userId": "wxid_x"},
            "nativeForward": {"messageIds": ["m1"]},
        })
        self.assertFalse(both["ok"])
        self.assertEqual(both["error"]["code"], "invalid")

    def test_media_batch_send_dispatch(self):
        image = os.path.join(self.tmp.name, "one.png")
        video = os.path.join(self.tmp.name, "two.mp4")
        with open(image, "wb") as handle:
            handle.write(b"\x89PNG\r\n\x1a\nbatch")
        with open(video, "wb") as handle:
            handle.write(b"fake-mp4")
        _, body = self.app.dispatch("POST", "/messages", {
            "conversationId": "room@chatroom",
            "requestId": "out-media-batch-1",
            "nativeSend": {
                "action": "media-batch",
                "paths": [image, image, video],
                "asSet": True,
                "imageQuality": "original",
                "videoQuality": "original",
            },
        })
        self.assertTrue(body["ok"], body)
        argv = self.last_command("messages", "send", "room@chatroom", "--image", image, "--video", video)
        self.assertIn("--as-set", argv)
        self.assertIn("--image-quality", argv)
        self.assertIn("original", argv)
        self.assertIn("--video-quality", argv)
        self.assertIn("--idempotency-key", argv)
        self.assertIn("out-media-batch-1", argv)

        for native in (
            {"action": "media-batch", "paths": []},
            {"action": "media-batch", "paths": ["relative.png"]},
            {"action": "media-batch", "paths": [image], "asSet": True},
            {"action": "media-batch", "paths": [image, video], "asSet": True},
            {"action": "media-batch", "paths": [image, os.path.join(self.tmp.name, "missing.png")]},
            {"action": "media-batch", "paths": [image], "imageQuality": "huge"},
            {"action": "media-batch", "paths": [image, image], "videoQuality": "original"},
        ):
            _, bad = self.app.dispatch("POST", "/messages", {"conversationId": "room@chatroom", "nativeSend": native})
            self.assertFalse(bad["ok"], (native, bad))
            self.assertEqual(bad["error"]["code"], "invalid")


class NativeProtocolExtensionTest(unittest.TestCase):
    class FakeDriver:
        def __init__(self):
            self.calls = []

        def _run_json(self, args, use_account=True, timeout=None):
            self.calls.append((list(args), timeout))
            if args[:2] == ["favorites", "media"] and "--output" in args:
                with open(args[args.index("--output") + 1], "wb") as handle:
                    handle.write(b"\x89PNG\r\n\x1a\nfake-favorite-media")
            return {"ok": True, "argv": list(args)}, 0

    def test_me_and_qr_allowlisted_arguments(self):
        d = self.FakeDriver()
        out = np.execute_native(d, "me", "set", {"nickname": " 小桥 ", "gender": "female", "signature": "hello -- world", "country": "CN", "city": "深圳"})
        argv, timeout = d.calls[-1]
        self.assertEqual(out["argv"][:2], ["me", "set"])
        self.assertIn("--nickname=小桥", argv)
        self.assertIn("--signature=hello -- world", argv)
        self.assertIn("--gender=female", argv)
        self.assertIn("--city=深圳", argv)
        self.assertEqual(timeout, 45)
        self.assertEqual(d._run_json(["me", "get"], timeout=30)[0], {"ok": True, "argv": ["me", "get"]})
        d.calls.clear()
        np.execute_native(d, "me", "qr", {"style": "colorful"})
        self.assertEqual(d.calls[-1][0], ["me", "qr-code", "--style=colorful"])
        with self.assertRaises(nw.SocialActionError) as ctx:
            np.execute_native(d, "me", "set", {"clearSignature": True, "signature": "x"})
        self.assertEqual(ctx.exception.code, "invalid")
        with self.assertRaises(nw.SocialActionError):
            np.execute_native(d, "me", "set", {"unknown": 1})

    def test_favorites_actions_and_validation(self):
        d = self.FakeDriver()
        np.execute_native(d, "favorites", "list", {"limit": 10, "type": "image", "tag": "旅行", "cursor": "c1"})
        self.assertEqual(d.calls[-1][0], ["favorites", "list", "--limit=10", "--type=image", "--tag=旅行", "--cursor=c1"])
        np.execute_native(d, "favorites", "set-tags", {"id": "fav-1", "addTags": ["收藏", "旅行"], "removeTags": ["旧"]})
        argv = d.calls[-1][0]
        self.assertEqual(argv[:3], ["favorites", "set", "fav-1"])
        self.assertIn("--add-tag=收藏", argv)
        self.assertIn("--remove-tag=旧", argv)
        np.execute_native(d, "favorites", "star", {"id": "fav-1", "starred": False})
        self.assertEqual(d.calls[-1][0], ["favorites", "set", "fav-1", "--starred=false"])
        np.execute_native(d, "favorites", "tags-rename", {"tagId": "tag-1", "name": "新标签"})
        self.assertEqual(d.calls[-1][0], ["favorites", "tags", "rename", "tag-1", "新标签"])
        np.execute_native(d, "favorites", "remove", {"ids": ["fav-1", "fav-2"]})
        self.assertEqual(d.calls[-1][0], ["favorites", "remove", "fav-1", "fav-2"])
        np.execute_native(d, "favorites", "add-text", {"text": "  收藏一段文字  "})
        self.assertEqual(d.calls[-1][0], ["favorites", "add", "--text", "收藏一段文字"])
        np.execute_native(d, "favorites", "add-message", {"messageId": "msg-123"})
        self.assertEqual(d.calls[-1][0], ["favorites", "add", "msg-123"])
        media = np.execute_native(d, "favorites", "media", {"id": "fav-1", "item": "data-2", "quality": "original", "cachedOnly": True})
        argv = d.calls[-1][0]
        self.assertEqual(argv[:4], ["favorites", "media", "fav-1", "--output"])
        self.assertIn("--item=data-2", argv)
        self.assertIn("--quality=original", argv)
        self.assertIn("--cached-only", argv)
        self.assertEqual(media["media"]["contentType"], "image/png")
        self.assertTrue(base64.b64decode(media["media"]["contentBase64"]).startswith(b"\x89PNG"))
        for args in ({"text": "   "}, {"text": "x" * 4001}):
            with self.assertRaises(nw.SocialActionError):
                np.execute_native(d, "favorites", "add-text", args)
        with self.assertRaises(nw.SocialActionError):
            np.execute_native(d, "favorites", "media", {"id": "fav-1", "quality": "huge"})
        for bad in ({"id": "-bad"}, {"id": "fav-1", "starred": "yes"}, {"id": "fav-1", "addTags": []}, {"limit": 0}):
            with self.assertRaises(nw.SocialActionError):
                np.execute_native(d, "favorites", "list" if "limit" in bad else ("star" if "starred" in bad else ("set-tags" if "addTags" in bad else "remove")), bad)

    def test_messages_tools_and_validation(self):
        d = self.FakeDriver()
        np.execute_native(d, "messages", "transcribe", {"id": "msg-1"})
        self.assertEqual(d.calls[-1][0], ["messages", "transcribe", "msg-1"])
        np.execute_native(d, "messages", "translate", {"id": "msg-1", "to": "en"})
        self.assertEqual(d.calls[-1][0], ["messages", "translate", "msg-1", "--to=en"])
        np.execute_native(d, "messages", "translate", {"id": "msg-1", "clear": True})
        self.assertEqual(d.calls[-1][0], ["messages", "translate", "msg-1", "--clear"])
        np.execute_native(d, "messages", "article", {"messageId": "msg-2"})
        self.assertEqual(d.calls[-1][0], ["messages", "article", "msg-2"])
        np.execute_native(d, "messages", "reminders", {})
        self.assertEqual(d.calls[-1][0], ["messages", "reminders", "list"])
        np.execute_native(d, "messages", "reminder-add", {"id": "msg-1", "at": "2030-01-02T03:04:05+08:00"})
        self.assertEqual(d.calls[-1][0], ["messages", "reminders", "add", "msg-1", "--at", "2030-01-02T03:04:05+08:00"])
        np.execute_native(d, "messages", "reminder-remove", {"reminderId": "rem-1"})
        self.assertEqual(d.calls[-1][0], ["messages", "reminders", "remove", "rem-1"])
        for action, body in (
            ("translate", {"id": "msg-1"}),
            ("translate", {"id": "msg-1", "to": "en", "clear": True}),
            ("translate", {"id": "msg-1", "to": "--help"}),
            ("translate", {"id": "msg-1", "to": "e"}),
            ("reminder-add", {"id": "msg-1", "at": "--now"}),
            ("reminder-add", {"id": "msg-1"}),
            ("article", {"id": "-bad"}),
            ("reminder-remove", {"id": "bad id"}),
            ("delete-everything", {"id": "msg-1"}),
        ):
            with self.assertRaises(nw.SocialActionError) as ctx:
                np.execute_native(d, "messages", action, body)
            self.assertIn(ctx.exception.code, ("invalid", "unsupported"))

    def test_transfers_miniprogram_operations_and_unknown(self):
        d = self.FakeDriver()
        np.execute_native(d, "transfers", "list", {"direction": "sent"})
        self.assertEqual(d.calls[-1][0], ["transfers", "list", "--direction=sent"])
        np.execute_native(d, "miniprogram", "info", {"appId": "wx0123456789abcdef"})
        self.assertEqual(d.calls[-1][0], ["miniprogram", "info", "wx0123456789abcdef"])
        np.execute_native(d, "account-operations", "get", {"id": "op-1"})
        self.assertEqual(d.calls[-1][0], ["account-operations", "get", "op-1"])
        np.execute_native(d, "account-operations", "cancel", {"id": "op-2"})
        self.assertEqual(d.calls[-1][0], ["account-operations", "cancel", "op-2"])
        for domain, action, body in (
            ("miniprogram", "info", {"appId": "WXBAD"}),
            ("transfers", "list", {"direction": "other"}),
            ("transfers", "accept", {"id": "t1"}),
            ("account-operations", "delete", {"id": "op"}),
            ("native-unknown", "list", {}),
        ):
            with self.assertRaises(nw.SocialActionError) as ctx:
                np.execute_native(d, domain, action, body)
            self.assertIn(ctx.exception.code, ("invalid", "unsupported"))
        caps = np.capabilities()
        self.assertIn("get", caps["domains"]["me"])
        self.assertIn("set-tags", caps["writes"]["favorites"])
        self.assertIn("add-text", caps["writes"]["favorites"])
        self.assertIn("media", caps["domains"]["favorites"])
        self.assertEqual(
            caps["domains"]["messages"],
            [
                "transcribe", "article", "reminders", "download", "sync", "sends-get",
                "send-status", "sends-lookup", "red-packet-show", "downloads-get",
                "downloads-save", "voice-get",
            ],
        )
        self.assertIn("chats", caps["domains"])
        self.assertIn("stickers", caps["domains"])
        self.assertIn("calls", caps["domains"])
        self.assertIn("media-jobs", caps["domains"])
        self.assertIn("translate", caps["writes"]["messages"])
        self.assertIn("reminder-add", caps["writes"]["messages"])
        self.assertNotIn("accept", caps["domains"].get("transfers", []))

    def test_groups_admin_join_approval_and_pins_commands_omit_wait(self):
        d = self.FakeDriver()
        social.execute_social(d, "groups", "join-approval", {"id": "room@chatroom", "approval": "on"})
        self.assertEqual(d.calls[-1][0], ["groups", "join-approval", "room@chatroom", "on"])
        self.assertNotIn("--wait", d.calls[-1][0])

        social.execute_social(d, "groups", "admins-add", {"id": "room@chatroom", "member": "wxid_a"})
        self.assertEqual(d.calls[-1][0], ["groups", "admins", "add", "room@chatroom", "wxid_a"])
        self.assertNotIn("--wait", d.calls[-1][0])

        social.execute_social(d, "groups", "admins-remove", {"id": "room@chatroom", "member": "wxid_a"})
        self.assertEqual(d.calls[-1][0], ["groups", "admins", "remove", "room@chatroom", "wxid_a"])
        self.assertNotIn("--wait", d.calls[-1][0])

        social.execute_social(d, "groups", "pins-add", {"id": "room@chatroom", "messageId": "msg-1", "replaceEarliest": True})
        self.assertEqual(d.calls[-1][0], ["groups", "pins", "add", "room@chatroom", "msg-1", "--replace-earliest"])
        self.assertNotIn("--wait", d.calls[-1][0])


class ExtendedNativeProtocolTest(unittest.TestCase):
    class FakeDriver:
        def __init__(self):
            self.calls = []

        def _run_json(self, args, use_account=True, timeout=None):
            self.calls.append((list(args), use_account, timeout))
            if args[:3] == ["me", "avatar", "get"] and "--output" in args:
                target = args[args.index("--output") + 1]
                with open(target, "wb") as handle:
                    handle.write(b"\x89PNG\r\n\x1a\nfake-avatar")
            if args[:3] == ["me", "cover", "get"] and "--output" in args:
                target = args[args.index("--output") + 1]
                with open(target, "wb") as handle:
                    handle.write(b"\xff\xd8\xfffake-cover")
            if args[:2] == ["favorites", "download"] and "--dry-run" not in args:
                target = args[args.index("--output") + 1]
                if args[args.index("--format") + 1] == "dir":
                    os.makedirs(target, exist_ok=True)
                    with open(os.path.join(target, "one.txt"), "wb") as handle:
                        handle.write(b"favorite-note")
                else:
                    with open(target, "wb") as handle:
                        handle.write(b"PK\x03\x04fake-favorites")
            if args[:2] == ["miniprogram", "fetch"]:
                if "--unpack" in args:
                    target = args[args.index("--unpack") + 1]
                    os.makedirs(target, exist_ok=True)
                    with open(os.path.join(target, "app.json"), "wb") as handle:
                        handle.write(b"{}")
                else:
                    target = args[args.index("--output") + 1]
                    with open(target, "wb") as handle:
                        handle.write(b"wxapkg-bytes")
            if args[:2] == ["messages", "download"] and "--dry-run" not in args and "--detach" not in args:
                target = args[args.index("--output") + 1]
                if args[args.index("--format") + 1] == "dir":
                    os.makedirs(target, exist_ok=True)
                    with open(os.path.join(target, "chat.txt"), "wb") as handle:
                        handle.write(b"exported")
                else:
                    with open(target, "wb") as handle:
                        handle.write(b"PK\x03\x04fake-messages")
            if args[:3] == ["messages", "downloads", "save"]:
                target = args[args.index("--output") + 1]
                if args[args.index("--format") + 1] == "dir":
                    os.makedirs(target, exist_ok=True)
                    with open(os.path.join(target, "chat.txt"), "wb") as handle:
                        handle.write(b"bundle")
                else:
                    with open(target, "wb") as handle:
                        handle.write(b"PK\x03\x04bundle")
            if args[:2] == ["stickers", "show"]:
                return {"id": args[2], "original": {"contentType": "image/gif"}}, 0
            if args[:2] == ["stickers", "download"]:
                target = args[args.index("--output") + 1]
                with open(target, "wb") as handle:
                    handle.write(b"GIF89afake-sticker")
            if args[:3] == ["stickers", "packs", "download"]:
                target = args[args.index("--output") + 1]
                os.makedirs(target, exist_ok=True)
                with open(os.path.join(target, "001.gif"), "wb") as handle:
                    handle.write(b"GIF89apack")
            return {"ok": True, "argv": list(args)}, 0

    def test_me_avatar_cover_and_path_validation(self):
        d = self.FakeDriver()
        with tempfile.TemporaryDirectory() as tmp:
            source = os.path.join(tmp, "avatar.png")
            with open(source, "wb") as handle:
                handle.write(b"\x89PNG\r\n\x1a\na")
            avatar = np.execute_native(d, "me", "avatar-get", {})
            self.assertEqual(d.calls[-1][0][:3], ["me", "avatar", "get"])
            self.assertEqual(avatar["media"]["contentType"], "image/png")
            self.assertEqual(avatar["media"]["size"], len(b"\x89PNG\r\n\x1a\nfake-avatar"))
            cover = np.execute_native(d, "me", "cover-get", {})
            self.assertEqual(cover["media"]["contentType"], "image/jpeg")
            np.execute_native(d, "me", "avatar-set", {"path": source})
            self.assertEqual(d.calls[-1][0], ["me", "avatar", "set", source])
            np.execute_native(d, "me", "cover-set", {"path": source, "offset": -0.25})
            self.assertEqual(d.calls[-1][0], ["me", "cover", "set", source, "--offset", "-0.25"])
        for action, body in (
            ("avatar-set", {"path": "/does/not/exist.png"}),
            ("avatar-set", {"path": "relative.png"}),
            ("cover-set", {"path": "/etc/hosts", "offset": 2}),
            ("cover-set", {"path": "/etc/hosts", "clearOffset": True, "offset": 0}),
        ):
            with self.assertRaises(nw.SocialActionError):
                np.execute_native(d, "me", action, body)

    def test_favorites_download_and_notes(self):
        d = self.FakeDriver()
        with tempfile.TemporaryDirectory() as tmp:
            image = os.path.join(tmp, "image.png")
            with open(image, "wb") as handle:
                handle.write(b"\x89PNG\r\n\x1a\nimage")
            np.execute_native(d, "favorites", "add-note", {"note": "第一段", "images": [image], "fromMessages": ["msg-1"]})
            argv = d.calls[-1][0]
            self.assertEqual(argv[:3], ["favorites", "add", "--note"])
            self.assertIn("第一段", argv)
            self.assertIn("--image", argv)
            self.assertIn("--from-message", argv)
            np.execute_native(d, "favorites", "edit-note", {"id": "fav-1", "note": "替换", "keep": ["data-1"]})
            argv = d.calls[-1][0]
            self.assertEqual(argv[:3], ["favorites", "set", "fav-1"])
            self.assertIn("--keep", argv)
            # dry-run 不写文件、不追加 --wait
            preview = np.execute_native(d, "favorites", "download", {"ids": ["fav-1", "fav-2"], "format": "zip", "dryRun": True})
            self.assertEqual(preview["argv"][:2], ["favorites", "download"])
            self.assertIn("--dry-run", d.calls[-1][0])
            self.assertNotIn("--wait", d.calls[-1][0])
            archive = np.execute_native(d, "favorites", "download", {"ids": ["fav-1"], "standard": True})
            self.assertEqual(archive["media"]["contentType"], "application/zip")
            self.assertTrue(base64.b64decode(archive["media"]["contentBase64"]).startswith(b"PK"))
            self.assertIn("--standard", d.calls[-1][0])
            folder = np.execute_native(d, "favorites", "download", {"ids": "fav-1", "format": "dir", "wait": 12})
            self.assertEqual(folder["files"][0]["name"], "one.txt")
            self.assertEqual(base64.b64decode(folder["files"][0]["contentBase64"]), b"favorite-note")
            self.assertIn("--wait=12", d.calls[-1][0])
        for body in (
            {"ids": []}, {"ids": ["x"], "format": "rar"}, {"ids": ["x"], "wait": 301},
        ):
            with self.assertRaises(nw.SocialActionError):
                np.execute_native(d, "favorites", "download", body)
        with self.assertRaises(nw.SocialActionError):
            np.execute_native(d, "favorites", "add-note", {})

    def test_miniprogram_messages_chats_calls_arguments(self):
        d = self.FakeDriver()
        package = np.execute_native(d, "miniprogram", "fetch", {"appId": "wx0123456789abcdef"})
        self.assertEqual(d.calls[-1][0][:4], ["miniprogram", "fetch", "wx0123456789abcdef", "--output"])
        self.assertEqual(package["media"]["filename"], "package.wxapkg")
        self.assertEqual(base64.b64decode(package["media"]["contentBase64"]), b"wxapkg-bytes")
        unpacked = np.execute_native(d, "miniprogram", "fetch", {"appId": "wx0123456789abcdef", "unpack": True})
        self.assertEqual(unpacked["files"][0]["name"], "app.json")
        self.assertIn("--unpack", d.calls[-1][0])
        preview = np.execute_native(d, "messages", "download", {"messageIds": ["m1", "m2"], "dryRun": True})
        self.assertIn("--dry-run", d.calls[-1][0])
        self.assertEqual(preview["argv"][:3], ["messages", "download", "m1"])
        archive = np.execute_native(d, "messages", "download", {"ids": ["m1"], "fromChat": "room@chatroom", "cachedOnly": True})
        argv = d.calls[-1][0]
        self.assertIn("--from", argv)
        self.assertIn("room@chatroom", argv)
        self.assertIn("--cached-only", argv)
        self.assertEqual(archive["media"]["contentType"], "application/zip")
        folder = np.execute_native(d, "messages", "download", {"ids": ["m1"], "format": "dir"})
        self.assertEqual(folder["files"][0]["name"], "chat.txt")
        np.execute_native(d, "messages", "sync", {})
        self.assertEqual(d.calls[-1][0], ["messages", "sync"])
        np.execute_native(d, "messages", "sends-get", {"id": "send-1"})
        self.assertEqual(d.calls[-1][0], ["messages", "sends", "get", "send-1"])
        np.execute_native(d, "messages", "sends-lookup", {"idempotencyKey": "key-1"})
        self.assertEqual(d.calls[-1][0], ["messages", "sends", "lookup", "--idempotency-key", "key-1"])
        np.execute_native(d, "messages", "sends-cancel", {"id": "send-1"})
        self.assertEqual(d.calls[-1][0], ["messages", "sends", "cancel", "send-1"])
        np.execute_native(d, "messages", "send-status", {"id": "send-1"})
        self.assertEqual(d.calls[-1][0], ["messages", "send-status", "send-1"])
        detach = np.execute_native(d, "messages", "download-detach", {"ids": ["m1"], "fromChat": "room", "cachedOnly": True})
        argv = d.calls[-1][0]
        self.assertEqual(argv[:3], ["messages", "download", "m1"])
        self.assertIn("--from", argv)
        self.assertIn("--cached-only", argv)
        self.assertIn("--detach", argv)
        self.assertNotIn("--output", argv)
        self.assertEqual(detach["argv"][0], "messages")
        np.execute_native(d, "messages", "downloads-get", {"bundleId": "bundle-1"})
        self.assertEqual(d.calls[-1][0], ["messages", "downloads", "get", "bundle-1"])
        np.execute_native(d, "messages", "downloads-cancel", {"id": "bundle-1"})
        self.assertEqual(d.calls[-1][0], ["messages", "downloads", "cancel", "bundle-1"])
        saved = np.execute_native(d, "messages", "downloads-save", {"id": "bundle-1"})
        self.assertEqual(d.calls[-1][0][:4], ["messages", "downloads", "save", "bundle-1"])
        self.assertEqual(saved["media"]["contentType"], "application/zip")
        self.assertEqual(saved["media"]["filename"], "message-download.bin")
        saved_dir = np.execute_native(d, "messages", "downloads-save", {"id": "bundle-1", "format": "dir"})
        self.assertEqual(saved_dir["files"][0]["name"], "chat.txt")
        np.execute_native(d, "messages", "voice-get", {"jobId": "job_1"})
        self.assertEqual(d.calls[-1][0], ["messages", "voice", "get", "job_1"])
        np.execute_native(d, "messages", "voice-cancel", {"id": "job_1"})
        self.assertEqual(d.calls[-1][0], ["messages", "voice", "cancel", "job_1"])
        np.execute_native(d, "messages", "voice-retry", {"id": "job_1", "reuseCompletedUpload": True})
        self.assertEqual(d.calls[-1][0], ["messages", "voice", "retry", "job_1", "--reuse-completed-upload"])
        np.execute_native(d, "messages", "red-packet-show", {"id": "rp-1", "detail": True, "offset": 2, "beforeTimestamp": "ts-1", "limit": 5})
        argv = d.calls[-1][0]
        self.assertEqual(argv[:4], ["messages", "red-packet", "show", "rp-1"])
        for flag in ("--detail", "--offset", "--before-timestamp", "--limit"):
            self.assertIn(flag, argv)
        for action, argv_prefix in (
            ("red-packet-open", ["messages", "red-packet", "open", "rp-1"]),
            ("transfer-accept", ["messages", "transfer", "accept", "tr-1"]),
            ("transfer-refuse", ["messages", "transfer", "refuse", "tr-1"]),
        ):
            np.execute_native(d, "messages", action, {"id": "rp-1" if action == "red-packet-open" else "tr-1"})
            self.assertEqual(d.calls[-1][0], argv_prefix)

        np.execute_native(d, "chats", "list", {"limit": 10, "cursor": "c1", "kind": "group", "folded": True})
        self.assertEqual(d.calls[-1][0], ["chats", "list", "--limit", "10", "--cursor", "c1", "--kind", "group", "--folded", "true"])
        np.execute_native(d, "chats", "find", {"query": "群", "kind": "direct"})
        self.assertEqual(d.calls[-1][0], ["chats", "find", "群", "--kind", "direct"])
        np.execute_native(d, "chats", "typing", {"conversationId": "room@chatroom", "mode": "recording"})
        self.assertEqual(d.calls[-1][0], ["chats", "typing", "room@chatroom", "--mode", "recording"])
        np.execute_native(d, "chats", "typing", {"id": "room@chatroom", "stop": True})
        self.assertEqual(d.calls[-1][0], ["chats", "typing", "room@chatroom", "--stop"])
        np.execute_native(d, "chats", "fold", {"id": "room@chatroom", "wait": 7})
        self.assertEqual(d.calls[-1][0], ["chats", "fold", "room@chatroom", "--wait=7"])
        np.execute_native(d, "chats", "unfold", {"id": "room@chatroom", "detach": True})
        self.assertEqual(d.calls[-1][0], ["chats", "unfold", "room@chatroom", "--detach"])
        np.execute_native(d, "calls", "status", {})
        self.assertEqual(d.calls[-1], (["calls", "status"], True, 25))
        np.execute_native(d, "calls", "devices", {})
        self.assertEqual(d.calls[-1], (["calls", "devices"], False, 25))
        np.execute_native(d, "media-jobs", "get", {"id": "job_1"})
        self.assertEqual(d.calls[-1][0], ["media-jobs", "get", "job_1"])
        np.execute_native(d, "media-jobs", "cancel", {"id": "job_1"})
        self.assertEqual(d.calls[-1][0], ["media-jobs", "cancel", "job_1"])
        np.execute_native(d, "media-jobs", "retry", {"id": "job_1", "reuseCompletedUpload": True})
        self.assertEqual(d.calls[-1][0], ["media-jobs", "retry", "job_1", "--reuse-completed-upload"])
        np.execute_native(d, "media-jobs", "repair-writeback", {"limit": 10, "wait": 5})
        self.assertEqual(d.calls[-1][0], ["media-jobs", "repair-writeback", "--limit", "10", "--wait=5"])
        for domain, action, body in (
            ("chats", "list", {"kind": "other"}),
            ("chats", "list", {"limit": 0}),
            ("chats", "find", {"query": ""}),
            ("chats", "typing", {"id": "room", "stop": True, "mode": "typing"}),
            ("chats", "typing", {"id": "room", "mode": "dance"}),
            ("chats", "fold", {"id": "-bad"}),
            ("calls", "dial", {"id": "wxid_a"}),
            ("calls", "monitor", {}),
            ("messages", "red-packet-show", {"id": "rp", "limit": 51}),
            ("messages", "transfer-accept", {"id": "-bad"}),
            ("messages", "download", {"ids": []}),
            ("miniprogram", "fetch", {"appId": "bad"}),
        ):
            with self.assertRaises(nw.SocialActionError) as ctx:
                np.execute_native(d, domain, action, body)
            self.assertIn(ctx.exception.code, ("invalid", "unsupported"))

    def test_stickers_and_pack_actions(self):
        d = self.FakeDriver()
        with tempfile.TemporaryDirectory() as tmp:
            source = os.path.join(tmp, "sticker.png")
            with open(source, "wb") as handle:
                handle.write(b"\x89PNG\r\n\x1a\nsticker")
            np.execute_native(d, "stickers", "list", {})
            self.assertEqual(d.calls[-1][0], ["stickers", "list"])
            np.execute_native(d, "stickers", "show", {"id": "stk-1"})
            self.assertEqual(d.calls[-1][0], ["stickers", "show", "stk-1"])
            np.execute_native(d, "stickers", "prepare", {"path": source, "fit": True, "maxEdge": 512, "fps": 12, "start": 1, "duration": 2, "idempotencyKey": "key-p"})
            argv = d.calls[-1][0]
            self.assertEqual(argv[:3], ["stickers", "prepare", source])
            for flag in ("--fit", "--max-edge", "--fps", "--start", "--duration", "--idempotency-key"):
                self.assertIn(flag, argv)
            self.assertTrue(any(item.startswith("--wait=") for item in argv))
            np.execute_native(d, "stickers", "add", {"path": source, "idempotencyKey": "key-a"})
            self.assertEqual(d.calls[-1][0][:3], ["stickers", "add", source])
            self.assertIn("key-a", d.calls[-1][0])
            np.execute_native(d, "stickers", "add", {"prepared": "prep-1"})
            self.assertIn("--prepared", d.calls[-1][0])
            np.execute_native(d, "stickers", "add", {"messageId": "msg-1", "assetId": "asset-1"})
            self.assertIn("--message", d.calls[-1][0])
            self.assertIn("--asset", d.calls[-1][0])
            np.execute_native(d, "stickers", "remove", {"id": "stk-1"})
            self.assertEqual(d.calls[-1][0][:3], ["stickers", "remove", "stk-1"])
            np.execute_native(d, "stickers", "move", {"id": "stk-1", "after": "stk-2"})
            self.assertEqual(d.calls[-1][0][:4], ["stickers", "move", "stk-1", "--after"])
            np.execute_native(d, "stickers", "move", {"id": "stk-1", "first": True})
            self.assertIn("--first", d.calls[-1][0])
            np.execute_native(d, "stickers", "move", {"id": "stk-1", "last": True})
            self.assertIn("--last", d.calls[-1][0])
            np.execute_native(d, "stickers", "sync", {"scope": "added"})
            self.assertEqual(d.calls[-1][0][:3], ["stickers", "sync", "--scope"])
            downloaded = np.execute_native(d, "stickers", "download", {"id": "stk-1"})
            show_argv = d.calls[-2][0]
            download_argv = d.calls[-1][0]
            self.assertEqual(show_argv, ["stickers", "show", "stk-1"])
            self.assertEqual(download_argv[:3], ["stickers", "download", "stk-1"])
            self.assertTrue(download_argv[download_argv.index("--output") + 1].endswith(".gif"))
            self.assertEqual(downloaded["media"]["contentType"], "image/gif")
            self.assertTrue(base64.b64decode(downloaded["media"]["contentBase64"]).startswith(b"GIF89a"))
            np.execute_native(d, "stickers", "packs-list", {})
            self.assertEqual(d.calls[-1][0], ["stickers", "packs", "list"])
            np.execute_native(d, "stickers", "packs-browse", {"cursor": "next"})
            self.assertEqual(d.calls[-1][0], ["stickers", "packs", "browse", "--cursor", "next"])
            np.execute_native(d, "stickers", "packs-show", {"id": "pack-1"})
            self.assertEqual(d.calls[-1][0], ["stickers", "packs", "show", "pack-1"])
            np.execute_native(d, "stickers", "packs-items", {"packId": "pack-1", "language": "zh_CN"})
            self.assertEqual(d.calls[-1][0], ["stickers", "packs", "items", "pack-1", "--language", "zh_CN"])
            np.execute_native(d, "stickers", "packs-add", {"id": "pack-1", "idempotencyKey": "key-pack"})
            self.assertEqual(d.calls[-1][0][:4], ["stickers", "packs", "add", "pack-1"])
            np.execute_native(d, "stickers", "packs-remove", {"id": "pack-1"})
            self.assertEqual(d.calls[-1][0][:4], ["stickers", "packs", "remove", "pack-1"])
            pack = np.execute_native(d, "stickers", "packs-download", {"id": "pack-1"})
            self.assertEqual(pack["files"][0]["name"], "001.gif")
        for action, body in (
            ("prepare", {"path": "/does/not/exist"}),
            ("prepare", {"path": source, "maxEdge": 8}),
            ("prepare", {"path": source, "start": 1}),
            ("prepare", {"path": source, "start": 1, "duration": 11}),
            ("add", {}),
            ("add", {"path": source, "prepared": "prep"}),
            ("add", {"messageId": "m1"}),
            ("move", {"id": "stk-1"}),
            ("move", {"id": "stk-1", "first": True, "last": True}),
            ("sync", {"scope": "everything"}),
            ("packs-items", {"id": "pack-1", "language": "-bad"}),
        ):
            with self.assertRaises(nw.SocialActionError):
                np.execute_native(d, "stickers", action, body)

    def test_execute_native_preserves_partial_and_refused_write_outcomes(self):
        class OutcomeDriver:
            def __init__(self, payload):
                self.payload = payload
                self.calls = []

            def _run_json(self, args, use_account=True, timeout=None):
                self.calls.append(list(args))
                return dict(self.payload), 0

        partial = OutcomeDriver({"id": "job-1", "state": "partial"})
        with self.assertRaises(nw.SocialActionError) as ctx:
            np.execute_native(partial, "stickers", "sync", {})
        self.assertEqual(ctx.exception.code, "outcome_unknown")
        self.assertIn("job-1", ctx.exception.message)
        # 读取任务状态时 partial 是合法结果，不应报错。
        read = np.execute_native(partial, "media-jobs", "get", {"id": "job-1"})
        self.assertEqual(read["state"], "partial")
        for payload in ({"outcome": "unconfirmed"}, {"state": "needs_review"}):
            with self.assertRaises(nw.SocialActionError) as unknown:
                np.execute_native(OutcomeDriver(payload), "favorites", "add-note", {"note": "x"})
            self.assertEqual(unknown.exception.code, "outcome_unknown")
        refused = OutcomeDriver({"outcome": "refused", "refusal": "blocked"})
        with self.assertRaises(nw.SocialActionError) as rejected:
            np.execute_native(refused, "messages", "red-packet-open", {"id": "rp-1"})
        self.assertEqual(rejected.exception.code, "refused")
        # conflict_copy 是成功的编辑结果（新建了冲突副本），必须原样返回。
        conflict = OutcomeDriver({"id": "fav-1", "outcome": "conflict_copy", "conflictCopyId": "fav-2"})
        edited = np.execute_native(conflict, "favorites", "edit-note", {"id": "fav-1", "note": "x"})
        self.assertEqual(edited["outcome"], "conflict_copy")


if __name__ == "__main__":
    unittest.main()
