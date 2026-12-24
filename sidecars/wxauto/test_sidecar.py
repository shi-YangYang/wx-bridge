# -*- coding: utf-8 -*-
"""Sidecar Protocol v1 参考实现单元测试（不需要安装 wxauto，不需要 Windows）。

运行：python3 -m unittest -v test_sidecar.py
"""

import json
import threading
import time
import unittest
import urllib.error
import urllib.request

import wxauto_sidecar as sc


class FlakyDriver(sc.MockDriver):
    def __init__(self, hub):
        super().__init__(hub)
        self.failures = []

    def send(self, conversation_id, content):
        if self.failures:
            code, message = self.failures.pop(0)
            raise sc.SidecarSendError(code, message)
        return super().send(conversation_id, content)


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


class FakeMessage:
    def __init__(self, content, msg_type="text", attr="friend", sender="张三", chat=None, hash_value="h1"):
        self.content = content
        self.type = msg_type
        self.attr = attr
        self.sender = sender
        self._chat = chat or {"chat_type": "friend", "chat_name": "张三"}
        self.hash = hash_value
        self.id = "id-" + hash_value

    def chat_info(self):
        return self._chat


class SidecarTest(unittest.TestCase):
    def setUp(self):
        self.hub = sc.EventHub()
        self.driver = FlakyDriver(self.hub)
        self.app = sc.SidecarApp(self.driver, api_key="test-key", host="127.0.0.1", port=0)
        self.app.start_background()
        self.base = "http://127.0.0.1:{}".format(self.app.port)

    def tearDown(self):
        self.app.stop()

    def test_health_requires_bearer_token(self):
        status, body = call(self.base + "/health", token=None)
        self.assertEqual(status, 401)
        self.assertFalse(body["ok"])
        status, body = call(self.base + "/health", token="wrong")
        self.assertEqual(status, 401)
        status, body = call(self.base + "/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["driver"], "mock")
        self.assertEqual(body["account"]["wxid"], "wxid_sidecar_mock")

    def test_health_without_api_key_allows_anonymous(self):
        hub = sc.EventHub()
        app = sc.SidecarApp(sc.MockDriver(hub), api_key="", host="127.0.0.1", port=0)
        app.start_background()
        try:
            status, body = call("http://127.0.0.1:{}/health".format(app.port), token=None)
            self.assertEqual(status, 200)
            self.assertTrue(body["ok"])
        finally:
            app.stop()

    def test_send_ok_and_error_classification(self):
        status, body = call(self.base + "/messages", "POST", {"conversationId": "wxid_a", "kind": "text", "content": "你好", "requestId": "r1"})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertTrue(body["messageId"].startswith("mock_sc_"))
        self.assertEqual(self.driver.sent, [("wxid_a", "你好")])

        self.driver.failures.append(("risk", "操作频繁"))
        status, body = call(self.base + "/messages", "POST", {"conversationId": "wxid_a", "kind": "text", "content": "再来"})
        self.assertEqual(status, 200)
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"]["code"], "risk")
        self.assertEqual(body["error"]["message"], "操作频繁")

        self.driver.failures.append(("invalid", "目标不存在"))
        _, body = call(self.base + "/messages", "POST", {"conversationId": "wxid_missing", "kind": "text", "content": "x"})
        self.assertEqual(body["error"]["code"], "invalid")

        # 参数错误与不支持的媒体类型
        _, body = call(self.base + "/messages", "POST", {"conversationId": "", "kind": "text", "content": "x"})
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"]["code"], "invalid")
        _, body = call(self.base + "/messages", "POST", {"conversationId": "wxid_a", "kind": "image", "content": "x"})
        self.assertFalse(body["ok"])
        self.assertEqual(body["error"]["code"], "unsupported")

        # 未授权
        status, _ = call(self.base + "/messages", "POST", {"conversationId": "wxid_a", "kind": "text", "content": "x"}, token=None)
        self.assertEqual(status, 401)

    def test_sse_stream_receives_published_events(self):
        received = []
        stop = threading.Event()

        def reader():
            request = urllib.request.Request(self.base + "/events")
            request.add_header("Authorization", "Bearer test-key")
            try:
                with urllib.request.urlopen(request, timeout=5) as response:
                    while not stop.is_set():
                        line = response.readline()
                        if not line:
                            break
                        received.append(line.decode("utf-8").rstrip("\n"))
            except Exception:
                pass

        thread = threading.Thread(target=reader, daemon=True)
        thread.start()
        # 等待初始注释帧，确保 SSE 已连接
        deadline = time.time() + 3
        while time.time() < deadline and not any("connected" in line for line in received):
            time.sleep(0.02)
        self.hub.publish("message", {"conversationId": "wxid_a", "content": "来自 sidecar"})
        self.hub.publish("risk", {"type": "rate_limited", "message": "操作频繁"})
        deadline = time.time() + 3
        while time.time() < deadline and not any(line.startswith("data:") and "来自 sidecar" in line for line in received):
            time.sleep(0.02)
        self.assertIn("event: message", received)
        self.assertIn("event: risk", received)
        data_lines = [line[len("data: "):] for line in received if line.startswith("data: ")]
        payloads = [json.loads(line) for line in data_lines]
        self.assertTrue(any(item.get("content") == "来自 sidecar" for item in payloads))
        self.assertTrue(any(item.get("type") == "rate_limited" for item in payloads))
        # 未授权无法订阅
        status, _ = call(self.base + "/events", token=None)
        self.assertEqual(status, 401)
        stop.set()

    def test_convert_message_variants(self):
        private_msg = FakeMessage("在吗", sender="张三", hash_value="abc")
        private_event = sc.convert_message(private_msg)
        self.assertEqual(private_event["conversationId"], "张三")
        self.assertEqual(private_event["conversationType"], "private")
        self.assertEqual(private_event["kind"], "text")
        self.assertFalse(private_event["isSelf"])
        self.assertEqual(private_event["externalId"], "abc")

        group_msg = FakeMessage("@小桥 你好", sender="群友甲", chat={"chat_type": "group", "chat_name": "产品群"}, hash_value="g1")
        group_event = sc.convert_message(group_msg)
        self.assertEqual(group_event["conversationId"], "产品群")
        self.assertEqual(group_event["conversationType"], "group")
        self.assertEqual(group_event["senderId"], "群友甲")

        image_msg = FakeMessage("[图片]", msg_type="image", attr="self", sender="我", hash_value="i1")
        image_event = sc.convert_message(image_msg)
        self.assertEqual(image_event["kind"], "image")
        self.assertTrue(image_event["isSelf"])

        other_msg = FakeMessage("卡片", msg_type="link")
        self.assertEqual(sc.convert_message(other_msg)["kind"], "other")
        quote_msg = FakeMessage("引用内容", msg_type="quote")
        self.assertEqual(sc.convert_message(quote_msg)["kind"], "text")

    def test_format_sse_is_single_line_json_with_unicode(self):
        frame = sc.format_sse("message", {"content": "你好\n世界"})
        self.assertTrue(frame.startswith("event: message\ndata: "))
        self.assertTrue(frame.endswith("\n\n"))
        lines = frame.strip().split("\n")
        self.assertEqual(len(lines), 2)
        payload = json.loads(lines[1][len("data: "):])
        self.assertEqual(payload["content"], "你好\n世界")

    def test_classify_exception(self):
        self.assertEqual(sc.classify_exception(Exception("操作过于频繁，请稍后再试")), "risk")
        self.assertEqual(sc.classify_exception(Exception("请完成安全验证")), "risk")
        self.assertEqual(sc.classify_exception(Exception("目标不存在")), "invalid")
        self.assertEqual(sc.classify_exception(Exception("微信窗口未找到")), "invalid")
        self.assertEqual(sc.classify_exception(Exception("当前未登录")), "offline")
        self.assertEqual(sc.classify_exception(Exception("超时")), "transient")

    def test_wxauto_send_risk_is_single_channel(self):
        class FakeWxResponse:
            def __init__(self, is_success, message=""):
                self.is_success = is_success
                self.message = message

        class FakeWx:
            def __init__(self, exc=None, result=None):
                self.exc = exc
                self.result = result

            def SendMsg(self, content, who=None):
                if self.exc is not None:
                    raise self.exc
                return self.result

        hub = sc.EventHub()
        driver = sc.WxautoDriver(hub, module="wxauto", chats=[])
        queue_ = hub.subscribe()

        # 1) 风险异常：只通过发送错误返回 risk，不再发布 SSE risk（避免核心双计）
        driver.wx = FakeWx(exc=RuntimeError("操作过于频繁，请稍后再试"))
        with self.assertRaises(sc.SidecarSendError) as ctx:
            driver.send("wxid_a", "hi")
        self.assertEqual(ctx.exception.code, "risk")
        self.assertTrue(queue_.empty(), "发送 risk 不应产生 SSE risk 事件")

        # 2) WxResponse.is_success == False 且文案是风控：按 risk 分类，仍不广播
        driver.wx = FakeWx(result=FakeWxResponse(False, "当前操作存在风险，请完成验证"))
        with self.assertRaises(sc.SidecarSendError) as ctx:
            driver.send("wxid_a", "hi")
        self.assertEqual(ctx.exception.code, "risk")
        self.assertTrue(queue_.empty())

        # 3) 布尔 False → transient
        driver.wx = FakeWx(result=False)
        with self.assertRaises(sc.SidecarSendError) as ctx:
            driver.send("wxid_a", "hi")
        self.assertEqual(ctx.exception.code, "transient")

        # 4) 独立监测通道仍可发布 SSE risk 事件
        driver.report_risk("verification_required", "检测到验证窗口")
        frame = queue_.get_nowait()
        self.assertIn("event: risk", frame)
        self.assertIn("verification_required", frame)
        hub.unsubscribe(queue_)

    def test_send_after_server_stopped_is_unreachable(self):
        self.app.stop()
        with self.assertRaises(Exception):
            urllib.request.urlopen(self.base + "/health", timeout=1)


if __name__ == "__main__":
    unittest.main()
