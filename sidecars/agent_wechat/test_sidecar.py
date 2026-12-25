# -*- coding: utf-8 -*-
"""Agent WeChat sidecar 单元测试（不需要真实微信账号/daemon）。

运行：cd sidecars/agent_wechat && python3 -m unittest -v test_sidecar.py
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

import agent_wechat_sidecar as sc


FAKE_WX = r'''#!/usr/bin/env python3
import json, os, sys, time
args = sys.argv[1:]
log = os.environ.get("FAKE_WX_LOG")
if log:
    with open(log, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(args, ensure_ascii=False) + "\n")
def opt(name):
    return args[args.index(name) + 1] if name in args else None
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
elif "contacts" in args and "get" in args:
    target = args[args.index("get") + 1]
    print(json.dumps({"id": target, "displayName": "联系人-" + target}))
elif "groups" in args and "get" in args:
    target = args[args.index("get") + 1]
    print(json.dumps({"id": target, "displayName": "测试群"}))
elif "messages" in args and "get" in args:
    print(os.environ.get("FAKE_WX_MESSAGE", "{}"))
elif "messages" in args and "media" in args:
    out = args[args.index("--output") + 1]
    data = b"\x89PNG\r\n\x1a\nfake-download"
    with open(out, "wb") as fh:
        fh.write(data)
    print(json.dumps({"state": "completed", "output": out, "contentType": "image/png", "byteLength": len(data)}))
elif "messages" in args and "watch" in args:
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
    name = "agent-wechat"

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

    def send(self, conversation_id, content="", request_id="", kind="text", media_path=""):
        if self.fail:
            raise sc.SidecarSendError(self.fail[0], self.fail[1])
        self.sent.append((conversation_id, content, request_id, kind, media_path))
        return {"messageId": "wxmsg_1"}

    def fetch_media(self, conversation_id, message_id, max_bytes=25 * 1024 * 1024):
        if self.fail:
            raise sc.SidecarSendError(self.fail[0], self.fail[1])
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
    def test_parse_json_output_ignores_trailing_receipt(self):
        payload = sc.parse_json_output('{"id": "m1", "state": "accepted"}\nSubmission receipt: /tmp/x\n')
        self.assertEqual(payload["id"], "m1")
        with self.assertRaises(ValueError):
            sc.parse_json_output("not json")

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
        event = sc.convert_message(message, conversation_name="文件传输助手", sender_name="文件传输助手")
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
        event = sc.convert_message(dict(base, body="欢迎"), account_nickname="小桥", conversation_name="测试群", sender_name="群友")
        self.assertEqual(event["conversationType"], "group")
        self.assertEqual(event["content"], "@小桥 欢迎")
        self.assertFalse(event["isSelf"])
        self.assertEqual(event["senderName"], "群友")
        already = sc.convert_message(dict(base, body="@小桥 欢迎"), account_nickname="小桥")
        self.assertEqual(already["content"], "@小桥 欢迎")
        not_self = sc.convert_message(dict(base, body="欢迎", mentions={"self": False}), account_nickname="小桥")
        self.assertEqual(not_self["content"], "欢迎")

    def test_message_kind_mapping_and_fallback(self):
        self.assertEqual(sc.MESSAGE_TYPE_KIND.get(3), "image")
        self.assertEqual(sc.MESSAGE_TYPE_KIND.get(34), "voice")
        self.assertEqual(sc.MESSAGE_TYPE_KIND.get(49), "file")
        event = sc.convert_message({"id": "m3", "threadId": "wxid_x", "direction": "incoming", "type": 9999, "body": ""})
        self.assertEqual(event["kind"], "other")
        self.assertEqual(event["content"], "")
        self.assertFalse(event["isSelf"])

    def test_classify_error(self):
        self.assertEqual(sc.classify_error("rate_limited", "操作频繁"), "risk")
        self.assertEqual(sc.classify_error("", "请完成验证"), "risk")
        self.assertEqual(sc.classify_error("not_authenticated", "请先登录"), "offline")
        self.assertEqual(sc.classify_error("session_expired", ""), "offline")
        self.assertEqual(sc.classify_error("not_found", "chat not found"), "invalid")
        self.assertEqual(sc.classify_error("unsupported", ""), "unsupported")
        self.assertEqual(sc.classify_error("unknown", "内部错误"), "transient")


class DriverCliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.wx = os.path.join(self.tmp.name, "fake-wx")
        with open(self.wx, "w", encoding="utf-8") as fh:
            fh.write(FAKE_WX)
        os.chmod(self.wx, 0o755)
        self.log = os.path.join(self.tmp.name, "wx.log")
        self.old_env = {k: os.environ.get(k) for k in ("FAKE_WX_LOG", "FAKE_WX_OFFLINE", "FAKE_WX_MESSAGE")}
        os.environ["FAKE_WX_LOG"] = self.log
        os.environ.pop("FAKE_WX_OFFLINE", None)
        self.hub = sc.EventHub()
        self.driver = sc.AgentWechatDriver(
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
        with self.assertRaises(sc.SidecarSendError) as ctx:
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

    def test_watch_loop_fetches_message_and_publishes_sidecar_event(self):
        os.environ["FAKE_WX_MESSAGE"] = json.dumps({
            "id": "msg-1",
            "threadId": "filehelper",
            "senderId": "filehelper",
            "direction": "incoming",
            "type": 1,
            "body": "ping",
            "createdAt": "2026-12-25T03:12:02+00:00",
            "mentions": {"self": False},
        }, ensure_ascii=False)
        subscriber = self.hub.subscribe()
        self.driver.start()
        try:
            frame = None
            deadline = time.time() + 5
            while time.time() < deadline:
                candidate = subscriber.get(timeout=max(0.1, deadline - time.time()))
                if candidate.startswith("event: message"):
                    frame = candidate
                    break
        finally:
            self.driver.stop()
        self.assertIsNotNone(frame)
        self.assertIn("event: message", frame)
        data = json.loads(frame.split("data: ", 1)[1].split("\n", 1)[0])
        self.assertEqual(data["content"], "ping")
        self.assertEqual(data["conversationId"], "filehelper")
        self.assertEqual(data["externalId"], "msg-1")
        self.assertFalse(data["isSelf"])
        self.assertEqual(data["conversationType"], "private")


class HttpAppTest(unittest.TestCase):
    def setUp(self):
        self.hub = sc.EventHub()
        self.driver = FakeDriver(self.hub)
        self.app = sc.SidecarApp(self.driver, api_key="test-key", host="127.0.0.1", port=0)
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
        self.assertEqual(body["driver"], "agent-wechat")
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


if __name__ == "__main__":
    unittest.main()
