# -*- coding: utf-8 -*-
"""wx-bridge 原生内核 Native API 单元测试（不需要真实微信账号/daemon）。

运行：cd native-api && python3 -m unittest -v test_native_api.py
"""

import base64
import json
import os
import queue
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

import native_api as na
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


def call(url, method="GET", payload=None, token="test-key"):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    request = urllib.request.Request(url, data=data, method=method)
    if token is not None:
        request.add_header("Authorization", "Bearer " + token)
    if data is not None:
        request.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read().decode("utf-8"))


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
            raise na.NativeApiSendError(self.fail[0], self.fail[1])
        self.sent.append((conversation_id, content, request_id, kind, media_path))
        self.last_send = {"sticker_id": sticker_id, "sticker_pack": sticker_pack, "options": options or {}}
        return {"messageId": "wxmsg_1"}

    def list_stickers(self):
        return {"items": [{"id": "stk-1", "caption": "笑脸"}]}

    def preview_sticker(self, sticker_id):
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
            raise na.NativeApiSendError(self.fail[0], self.fail[1])
        self.media_calls.append((conversation_id, message_id, max_bytes))
        data = b"\x89PNG\r\n\x1a\n-downloaded"
        return {
            "contentBase64": base64.b64encode(data).decode("ascii"),
            "contentType": "image/png",
            "size": len(data),
            "sha256": "0" * 64,
            "filename": "download.png",
        }


class ConversionTest(unittest.TestCase):
    def test_own_sender_identity_marks_message_as_self_even_if_direction_lags(self):
        phone = {"id": "m-phone-1", "threadId": "room@chatroom", "senderId": "wxid_bot", "direction": "incoming",
                 "type": 1, "body": "手机发出", "createdAt": 1798279485}
        event = na.convert_message(phone, "小桥", "测试群", "小桥", own_wxid="wxid_bot")
        self.assertTrue(event["isSelf"])
        self.assertEqual(event["senderId"], "wxid_bot")
        peer = dict(phone, senderId="wxid_friend")
        self.assertFalse(na.convert_message(peer, "小桥", "测试群", "群友", own_wxid="wxid_bot")["isSelf"])
        self.assertFalse(na.convert_message(peer, "小桥", "测试群", "群友")["isSelf"])

    def test_parse_json_output_ignores_trailing_receipt(self):
        payload = na.parse_json_output('{"id": "m1", "state": "accepted"}\nSubmission receipt: /tmp/x\n')
        self.assertEqual(payload["id"], "m1")
        with self.assertRaises(ValueError):
            na.parse_json_output("not json")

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
        event = na.convert_message(message, conversation_name="文件传输助手", sender_name="文件传输助手")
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
        event = na.convert_message(dict(base, body="欢迎"), account_nickname="小桥", conversation_name="测试群", sender_name="群友")
        self.assertEqual(event["conversationType"], "group")
        self.assertEqual(event["content"], "@小桥 欢迎")
        self.assertFalse(event["isSelf"])
        self.assertEqual(event["senderName"], "群友")
        already = na.convert_message(dict(base, body="@小桥 欢迎"), account_nickname="小桥")
        self.assertEqual(already["content"], "@小桥 欢迎")
        not_self = na.convert_message(dict(base, body="欢迎", mentions={"self": False}), account_nickname="小桥")
        self.assertEqual(not_self["content"], "欢迎")

    def test_message_kind_mapping_and_fallback(self):
        self.assertEqual(na.MESSAGE_TYPE_KIND.get(3), "image")
        self.assertEqual(na.MESSAGE_TYPE_KIND.get(34), "voice")
        self.assertEqual(na.MESSAGE_TYPE_KIND.get(49), "file")
        event = na.convert_message({"id": "m3", "threadId": "wxid_x", "direction": "incoming", "type": 9999, "body": ""})
        self.assertEqual(event["kind"], "other")
        self.assertEqual(event["content"], "")
        self.assertFalse(event["isSelf"])
        sticker = na.convert_message({"id": "m47", "threadId": "filehelper", "direction": "incoming", "type": 47, "body": None})
        self.assertEqual(sticker["kind"], "sticker")
        self.assertEqual(sticker["content"], "[表情]")

    def test_quote_file_and_chat_history_conversion(self):
        quote = na.convert_message({
            "id": "q1", "threadId": "room@chatroom", "senderId": "wxid_a", "direction": "incoming",
            "type": 49, "appMessageType": 57, "body": "我也觉得",
            "quote": {"senderName": "阿明", "embeddedImage": True, "embeddedText": None, "state": "embedded", "type": 3},
        })
        self.assertEqual(quote["kind"], "text")
        self.assertEqual(quote["content"], "我也觉得")
        self.assertEqual(quote["meta"]["quote"]["senderName"], "阿明")
        self.assertEqual(quote["meta"]["quote"]["text"], "[图片]")

        file_event = na.convert_message({
            "id": "f1", "threadId": "filehelper", "senderId": "filehelper", "direction": "incoming",
            "type": 49, "appMessageType": 6, "body": None,
        })
        self.assertEqual(file_event["kind"], "file")
        self.assertEqual(file_event["content"], "[文件]")

        history = na.convert_message({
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

        notice = na.convert_message({
            "id": "sys1", "threadId": "wxid_friend", "senderId": "system", "direction": "incoming",
            "type": 10000, "body": "你已添加了阿明，以上是打招呼的消息。", "createdAt": "2026-12-25T10:45:00.000Z",
        })
        self.assertEqual(notice["kind"], "system")
        self.assertEqual(notice["content"], "你已添加了阿明，以上是打招呼的消息。")
        recall = na.convert_message({
            "id": "sys2", "threadId": "room@chatroom", "senderId": "system", "direction": "incoming",
            "type": 10000, "body": None, "recall": {"replacementText": "阿明撤回了一条消息"},
        })
        self.assertEqual(recall["kind"], "system")
        self.assertEqual(recall["content"], "阿明撤回了一条消息")

        link = na.convert_message({
            "id": "link1", "threadId": "room@chatroom", "senderId": "wxid_a", "direction": "incoming",
            "type": 49, "appMessageType": 5,
            "body": "[Link] 京东上线新功能\nhttps://mp.weixin.qq.com/s?a=1",
            "link": {"title": "京东上线新功能", "url": "https://mp.weixin.qq.com/s?a=1", "description": None, "sourceName": "来源示例"},
        })
        self.assertEqual(link["kind"], "link")
        self.assertEqual(link["content"], "[链接] 京东上线新功能")
        self.assertEqual(link["meta"]["link"], {"title": "京东上线新功能", "url": "https://mp.weixin.qq.com/s?a=1", "sourceName": "来源示例"})

        recalled = na.convert_message({
            "id": "photo1", "threadId": "room@chatroom", "senderId": "wxid_a", "direction": "incoming",
            "type": 10000, "body": "[Message recalled]",
            "recall": {"observedAt": "2026-12-26T04:30:02+00:00", "replacementText": "\"阿明\" 撤回了一条消息"},
        })
        self.assertEqual(recalled["kind"], "system")
        self.assertEqual(recalled["content"], "\"阿明\" 撤回了一条消息")
        self.assertEqual(recalled["meta"]["recall"]["targetExternalId"], "photo1")
        self.assertEqual(recalled["meta"]["recall"]["source"], "wx")

    def test_classify_error(self):
        self.assertEqual(na.classify_error("rate_limited", "操作频繁"), "risk")
        self.assertEqual(na.classify_error("", "请完成验证"), "risk")
        self.assertEqual(na.classify_error("not_authenticated", "请先登录"), "offline")
        self.assertEqual(na.classify_error("session_expired", ""), "offline")
        self.assertEqual(na.classify_error("not_found", "chat not found"), "invalid")
        self.assertEqual(na.classify_error("unsupported", ""), "unsupported")
        self.assertEqual(na.classify_error("unknown", "内部错误"), "transient")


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
        self.hub = na.EventHub()
        self.driver = na.NativeCoreDriver(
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
        with self.assertRaises(na.NativeApiSendError) as ctx:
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
        with self.assertRaises(na.CliFailure) as ctx:
            self.driver._run_json(["moments", "article", "m1"])
        self.assertEqual(ctx.exception.code, "article_link_required")
        self.assertEqual(ctx.exception.message, "article_link_required")
        self.assertNotIn("{", ctx.exception.message)
        self.assertEqual(na._normalize_cli_error("unknown", json.dumps({"error": {"code": "article_link_required", "message": json.dumps({"error": {"code": "article_link_required", "message": "daemon request failed (409 Conflict): article_link_required"}})}})), ("article_link_required", "article_link_required"))
        self.assertEqual(na._normalize_cli_error("article_link_required", "daemon request failed (409 Conflict): " + json.dumps({"error": {"code": "article_link_required", "message": "article_link_required"}})), ("article_link_required", "article_link_required"))
        self.assertEqual(na._normalize_cli_error("unknown", json.dumps({"error": {"code": "article_link_required"}})), ("article_link_required", "article_link_required"))
        os.environ["FAKE_WX_ERROR_STDERR"] = "2"
        with self.assertRaises(na.CliFailure) as no_message:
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
                with self.assertRaises(na.CliFailure) as ctx:
                    self.driver._run_json(["messages", "send", "filehelper", "--text", "x"])
                self.assertEqual(ctx.exception.code, "outcome_unknown")
                self.assertIn("operationId", ctx.exception.message)
                self.assertIn(operation_id, ctx.exception.message)

        # 普通非零退出且没有未知状态时仍归为 unknown，避免把普通失败误判为结果未知。
        os.environ["FAKE_WX_EXIT"] = "1"
        os.environ["FAKE_WX_RESULT"] = json.dumps({"id": "op-plain-failure", "state": "failed"})
        with self.assertRaises(na.CliFailure) as plain:
            self.driver._run_json(["messages", "send", "filehelper", "--text", "x"])
        self.assertEqual(plain.exception.code, "unknown")

    def test_watch_loop_fetches_message_and_publishes_native_api_event(self):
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
        subscriber = self.hub.subscribe()
        self.driver.start()
        frames = []
        try:
            deadline = time.time() + 6
            while time.time() < deadline and len(frames) < 2:
                try:
                    candidate = subscriber.get(timeout=max(0.1, deadline - time.time()))
                except queue.Empty:
                    break
                if candidate.startswith("event: message"):
                    frames.append(candidate)
        finally:
            self.driver.stop()
        self.assertEqual(len(frames), 2, frames)
        data = json.loads(frames[0].split("data: ", 1)[1].split("\n", 1)[0])
        self.assertEqual(data["content"], "ping")
        self.assertEqual(data["conversationId"], "filehelper")
        self.assertEqual(data["externalId"], "msg-1")
        self.assertFalse(data["isSelf"])
        self.assertEqual(data["conversationType"], "private")
        recalled = json.loads(frames[1].split("data: ", 1)[1].split("\n", 1)[0])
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
        self.hub = na.EventHub()
        self.driver = na.NativeCoreDriver(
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
            saved.append(cursor)
            original_save(cursor)

        def command(args, use_account=True):
            if list(args[:2]) == ["messages", "watch"]:
                watch_args.append(list(args))
            return original_command(args, use_account)

        self.driver._save_committed_cursor = save
        self.driver._command = command
        return saved, watch_args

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
        subscriber = self.hub.subscribe()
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
        frames = []
        while True:
            try:
                frame = subscriber.get_nowait()
            except queue.Empty:
                break
            if frame.startswith("event: message"):
                frames.append(frame)
        self.assertEqual(len(frames), 2)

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

        def publish(message):
            attempts.append(message.get("id"))
            if len(attempts) == 1:
                raise RuntimeError("simulated publish failure")
            published.append(message.get("id"))
            original_publish(message)

        self.driver._publish_message = publish
        subscriber = self.hub.subscribe()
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
        frames = []
        while True:
            try:
                frame = subscriber.get_nowait()
            except queue.Empty:
                break
            if frame.startswith("event: message"):
                frames.append(frame)
        self.assertEqual(len(frames), 1)



class HttpAppTest(unittest.TestCase):
    def setUp(self):
        self.hub = na.EventHub()
        self.driver = FakeDriver(self.hub)
        self.app = na.NativeApiApp(self.driver, api_key="test-key", host="127.0.0.1", port=0)
        self.app.start_background()
        self.base = "http://127.0.0.1:{}".format(self.app.port)

    def tearDown(self):
        self.app.stop()

    def test_health_auth_and_offline_status(self):
        status, body = call(self.base + "/health", token=None)
        self.assertEqual(status, 401)
        self.assertFalse(body["ok"])
        status, body = call(self.base + "/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["driver"], "wx-bridge-native")
        self.assertEqual(body["account"]["wxid"], "wxid_bot")
        self.driver.online = False
        status, body = call(self.base + "/health")
        self.assertEqual(status, 503)
        self.assertFalse(body["ok"])

    def test_send_validation_auth_success_and_error(self):
        status, body = call(self.base + "/messages", "POST", {"conversationId": "filehelper", "kind": "text", "content": "你好", "requestId": "r1"})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["messageId"], "wxmsg_1")
        self.assertEqual(self.driver.sent, [("filehelper", "你好", "r1", "text", "")])

        _, body = call(self.base + "/messages", "POST", {"conversationId": "", "kind": "text", "content": "x"})
        self.assertEqual(body["error"]["code"], "invalid")
        _, body = call(self.base + "/messages", "POST", {"conversationId": "filehelper", "kind": "audio", "content": "x"})
        self.assertEqual(body["error"]["code"], "unsupported")
        _, body = call(self.base + "/messages", "POST", {"conversationId": "filehelper", "kind": "image", "content": "x"})
        self.assertEqual(body["error"]["code"], "invalid")
        fd, media_path = tempfile.mkstemp(suffix=".png")
        os.close(fd)
        try:
            _, body = call(
                self.base + "/messages",
                "POST",
                {"conversationId": "filehelper", "kind": "image", "mediaPath": media_path, "requestId": "r-img"},
            )
            self.assertTrue(body["ok"])
            self.assertEqual(self.driver.sent[-1], ("filehelper", "", "r-img", "image", media_path))
        finally:
            os.unlink(media_path)
        self.driver.fail = ("risk", "操作频繁")
        _, body = call(self.base + "/messages", "POST", {"conversationId": "filehelper", "kind": "text", "content": "x"})
        self.assertEqual(body["error"]["code"], "risk")
        status, _ = call(self.base + "/messages", "POST", {"conversationId": "filehelper", "kind": "text", "content": "x"}, token=None)
        self.assertEqual(status, 401)
        self.driver.fail = None
        _, body = call(self.base + "/media", "POST", {"conversationId": "filehelper", "messageId": "m1", "maxBytes": 1024})
        self.assertTrue(body["ok"])
        self.assertEqual(self.driver.media_calls[-1], ("filehelper", "m1", 1024))
        self.assertTrue(base64.b64decode(body["media"]["contentBase64"]).startswith(b"\x89PNG"))
        _, body = call(self.base + "/media", "POST", {"conversationId": "filehelper"})
        self.assertEqual(body["error"]["code"], "invalid")
        status, _ = call(self.base + "/media", "POST", {"conversationId": "filehelper", "messageId": "m1"}, token=None)
        self.assertEqual(status, 401)
    def test_sticker_and_protocol_endpoints(self):
        status, body = call(self.base + "/stickers")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["items"][0]["id"], "stk-1")
        status, body = call(self.base + "/stickers/preview", "POST", {"id": "stk-1"})
        self.assertTrue(body["ok"])
        self.assertTrue(base64.b64decode(body["preview"]["contentBase64"]).startswith(b"\x89PNG"))
        _, body = call(self.base + "/messages", "POST", {"conversationId": "filehelper", "kind": "sticker"})
        self.assertEqual(body["error"]["code"], "invalid")
        _, body = call(self.base + "/messages", "POST", {"conversationId": "filehelper", "kind": "sticker", "stickerId": "stk-1", "requestId": "r-stk"})
        self.assertTrue(body["ok"])
        self.assertEqual(self.driver.last_send["sticker_id"], "stk-1")
        self.assertEqual(self.driver.sent[-1][3], "sticker")

        _, body = call(self.base + "/messages", "POST", {
            "conversationId": "filehelper", "kind": "text", "content": "回复",
            "quoteMessageId": "m1", "mentions": ["wxid_member"], "mentionAll": True,
        })
        self.assertEqual(self.driver.last_send["options"]["quoteMessageId"], "m1")
        self.assertEqual(self.driver.last_send["options"]["mentions"], ["wxid_member"])
        self.assertTrue(self.driver.last_send["options"]["mentionAll"])

        _, body = call(self.base + "/chats", "POST", {"conversationId": "room@chatroom", "action": "get"})
        self.assertTrue(body["ok"])
        self.assertEqual(body["chat"]["displayName"], "测试聊天")
        _, body = call(self.base + "/chats", "POST", {"conversationId": "room@chatroom", "action": "unread"})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["state"], "completed")
        _, body = call(self.base + "/group-members", "POST", {"conversationId": "room@chatroom", "limit": 10})
        self.assertEqual(body["items"][0]["id"], "wxid_member")
        _, body = call(self.base + "/messages/recall", "POST", {"conversationId": "filehelper", "messageId": "m1"})
        self.assertTrue(body["recalled"])
        status, _ = call(self.base + "/stickers", token=None)
        self.assertEqual(status, 401)



    def test_sse_forwards_message_and_status_events(self):
        import http.client

        conn = http.client.HTTPConnection("127.0.0.1", self.app.port, timeout=5)
        conn.request("GET", "/events", headers={"Authorization": "Bearer test-key"})
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        self.assertIn("text/event-stream", response.getheader("Content-Type") or "")
        first = response.fp.readline()
        self.assertTrue(first.startswith(b":"))
        blank = response.fp.readline()
        self.assertEqual(blank.strip(), b"")
        time.sleep(0.1)
        self.hub.publish("message", {"conversationId": "filehelper", "content": "hello"})
        event_line = response.fp.readline().decode("utf-8")
        data_line = response.fp.readline().decode("utf-8")
        self.assertEqual(event_line.strip(), "event: message")
        self.assertIn('"content":"hello"', data_line)
        conn.close()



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
        self.hub = na.EventHub()
        self.driver = na.NativeCoreDriver(
            self.hub, wx_bin=self.wx, server_url="http://127.0.0.1:18990",
            token_file="/tmp/not-a-real-token-file", account="wxbridge", command_timeout=5.0,
        )
        self.app = na.NativeApiApp(self.driver, api_key="test-key", host="127.0.0.1", port=0)
        self.app.start_background()
        self.base = "http://127.0.0.1:{}".format(self.app.port)

    def tearDown(self):
        self.app.stop()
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

    def test_legacy_binary_reject_falls_back_to_local_delete_only(self):
        os.environ["FAKE_WX_NO_REJECT"] = "1"
        try:
            _, body = call(self.base + "/friend-requests", "POST", {"action": "reject", "payload": {"id": "req-legacy", "expectedVersion": "v3"}})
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
        status, body = call(self.base + "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["version"], "1.1")
        self.assertTrue(body["capabilities"]["moments"])
        self.assertTrue(body["capabilities"]["friendRequests"])
        self.assertTrue(body["capabilities"]["friendRequestRemoteReject"])
        self.assertFalse(body["capabilities"]["friendRequestRemoteCancel"])

    def test_contacts_friend_request_moments_and_groups_protocol(self):
        _, body = call(self.base + "/contacts", "POST", {"action": "list", "payload": {"limit": 5, "search": "wxid"}})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["items"][0]["id"], "wxid_a")
        self.assertIn("find", self.last_command("contacts", "find"))
        _, body = call(self.base + "/contacts", "POST", {"action": "list", "payload": {"limit": 5}})
        self.assertTrue(body["ok"])
        list_argv = self.last_command("contacts", "list")
        self.assertIn("list", list_argv)
        self.assertNotIn("--search", list_argv)
        _, body = call(self.base + "/groups", "POST", {"action": "list", "payload": {"search": "找到"}})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["items"][0]["id"], "room-found@chatroom")
        self.assertIn("find", self.last_command("groups", "find"))
        _, body = call(self.base + "/contacts", "POST", {"action": "set", "payload": {"id": "wxid_a", "remark": "朋友", "starred": True, "remarkImage": "/tmp/a.png"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("contacts", "set")
        self.assertIn("--starred", argv)
        self.assertIn("--remark-image", argv)
        _, body = call(self.base + "/contact-labels", "POST", {"action": "create", "payload": {"name": "新标签"}})
        self.assertTrue(body["ok"])
        self.assertIn("create", self.last_command("contacts", "labels"))

        # 好友申请 accept 必须带 expectedVersion，透传幂等键与隐私参数；reject 明确仅本地
        _, body = call(self.base + "/friend-requests", "POST", {"action": "accept", "payload": {"id": "req-1"}})
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"]["code"], "invalid")
        _, body = call(self.base + "/friend-requests", "POST", {"action": "accept", "payload": {"id": "req-1", "expectedVersion": "v1", "chatsOnly": True, "idempotencyKey": "key-1"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("contacts", "requests", "accept")
        self.assertIn("--chats-only", argv)
        self.assertIn("--idempotency-key", argv)
        _, body = call(self.base + "/friend-requests", "POST", {"action": "reject", "payload": {"id": "req-1", "expectedVersion": "v1", "idempotencyKey": "reject-key-1"}})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["remoteApplied"], True)
        self.assertEqual(body["result"]["remoteRejected"], True)
        self.assertEqual(body["result"]["localOnly"], False)
        self.assertEqual(body["result"]["operationId"], "op-reject")
        argv = self.last_command("contacts", "requests", "reject")
        self.assertIn("--expected-version", argv)
        self.assertIn("--idempotency-key", argv)
        _, body = call(self.base + "/friend-requests", "POST", {"action": "cancel", "payload": {"id": "req-out", "expectedVersion": "v2"}})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["remoteApplied"], False)
        self.assertEqual(body["result"]["remoteCanceled"], False)
        self.assertEqual(body["result"]["localOnly"], True)
        self.assertIn("delete", self.last_command("contacts", "requests", "delete"))

        _, body = call(self.base + "/moments", "POST", {"action": "post", "payload": {"text": "你好", "onlyMe": True, "mentions": ["wxid_a"], "idempotencyKey": "post-1"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("moments", "post")
        self.assertIn("--only-me", argv)
        self.assertIn("--idempotency-key", argv)
        _, body = call(self.base + "/moments", "POST", {"action": "media", "payload": {"id": "m-1", "index": 0}})
        self.assertTrue(body["ok"])
        self.assertTrue(base64.b64decode(body["result"]["media"]["contentBase64"]).startswith(b"\x89PNG"))
        self.assertEqual(body["result"]["media"]["contentType"], "image/png")
        self.assertIn("--output", self.last_command("moments", "media"))
        _, body = call(self.base + "/moments", "POST", {"action": "download", "payload": {"ids": ["m-1"], "format": "dir"}})
        self.assertTrue(body["ok"])
        self.assertEqual(body["result"]["files"][0]["name"], "a.jpg")

        _, body = call(self.base + "/groups", "POST", {"action": "find", "payload": {"query": "测试群"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("groups", "find")
        _, body = call(self.base + "/groups", "POST", {"action": "lookup", "payload": {"id": "room1@chatroom"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("groups", "lookup")
        _, body = call(self.base + "/groups", "POST", {"action": "create", "payload": {"members": ["wxid_a", "wxid_b"], "name": "新群", "idempotencyKey": "g-1"}})
        self.assertTrue(body["ok"])
        argv = self.last_command("groups", "create")
        self.assertIn("wxid_a", argv)
        self.assertIn("--name", argv)
        _, body = call(self.base + "/groups", "POST", {"action": "qr-code", "payload": {"id": "room-new@chatroom"}})
        self.assertTrue(body["ok"])
        self.assertTrue(base64.b64decode(body["result"]["media"]["contentBase64"]).startswith(b"\x89PNG"))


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
        with self.assertRaises(na.SocialActionError) as ctx:
            np.execute_native(d, "me", "set", {"clearSignature": True, "signature": "x"})
        self.assertEqual(ctx.exception.code, "invalid")
        with self.assertRaises(na.SocialActionError):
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
            with self.assertRaises(na.SocialActionError):
                np.execute_native(d, "favorites", "add-text", args)
        with self.assertRaises(na.SocialActionError):
            np.execute_native(d, "favorites", "media", {"id": "fav-1", "quality": "huge"})
        for bad in ({"id": "-bad"}, {"id": "fav-1", "starred": "yes"}, {"id": "fav-1", "addTags": []}, {"limit": 0}):
            with self.assertRaises(na.SocialActionError):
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
            with self.assertRaises(na.SocialActionError) as ctx:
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
            ("favorites", "download", {"ids": ["f1"]}),
            ("account-operations", "delete", {"id": "op"}),
            ("native-unknown", "list", {}),
        ):
            with self.assertRaises(na.SocialActionError) as ctx:
                np.execute_native(d, domain, action, body)
            self.assertIn(ctx.exception.code, ("invalid", "unsupported"))
        caps = np.capabilities()
        self.assertIn("get", caps["domains"]["me"])
        self.assertIn("set-tags", caps["writes"]["favorites"])
        self.assertIn("add-text", caps["writes"]["favorites"])
        self.assertIn("media", caps["domains"]["favorites"])
        self.assertEqual(caps["domains"]["messages"], ["transcribe", "article", "reminders"])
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


if __name__ == "__main__":
    unittest.main()
