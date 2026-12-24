#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
wx-bridge Sidecar Protocol v1 参考实现（Windows 微信桌面客户端 + wxauto / wxautox）。

    python wxauto_sidecar.py --wxauto-module wxauto --port 8790 --api-key <KEY>
    python wxauto_sidecar.py --driver mock --port 8790          # 无微信环境下的协议自测

暴露端点（核心服务 wx-bridge 作为客户端连接）：
    GET  /health    健康检查 + 账号信息
    GET  /events    SSE 事件流：message / risk / status
    POST /messages  发送文本

本文件只使用 Python 标准库；wxauto 模块仅在 --driver wxauto 时按需导入。
"""

from __future__ import annotations

import argparse
import json
import queue
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PROTOCOL_VERSION = "1.0"


# --------------------------------------------------------------------------- #
# 事件总线：把驱动线程里发生的事件分发给所有 SSE 连接
# --------------------------------------------------------------------------- #

def format_sse(event: str, data: dict) -> str:
    """把事件编码为一帧 SSE（JSON 单行 data + 空行结尾）。"""
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    return "event: {}\ndata: {}\n\n".format(event, payload)


class EventHub:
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
                # 慢消费者：丢弃最旧的一帧，避免阻塞驱动线程
                try:
                    q.get_nowait()
                    q.put_nowait(frame)
                except Exception:
                    pass


class SidecarSendError(Exception):
    """发送失败，code 与 Sidecar Protocol v1 的错误分类一致。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# --------------------------------------------------------------------------- #
# 驱动：MockDriver（协议自测）与 WxautoDriver（真实微信桌面）
# --------------------------------------------------------------------------- #

class MockDriver:
    """不连接微信的模拟驱动：用于验证协议连通性与核心侧配置。"""

    name = "mock"
    nickname = "mock-sidecar"
    wxid = "wxid_sidecar_mock"

    def __init__(self, hub: EventHub) -> None:
        self.hub = hub
        self.sent = []
        self._lock = threading.Lock()

    def start(self) -> None:
        self.hub.publish("status", {"online": True, "wxid": self.wxid, "nickname": self.nickname})

    def stop(self) -> None:
        pass

    def info(self) -> dict:
        return {"wxid": self.wxid, "nickname": self.nickname}

    def send(self, conversation_id: str, content: str) -> dict:
        with self._lock:
            self.sent.append((conversation_id, content))
        return {"messageId": "mock_sc_{}".format(uuid.uuid4().hex[:12])}

    def greet(self) -> None:
        """可选：发布一条入站消息，用于 SSE 链路自测。"""
        self.hub.publish("message", {
            "externalId": "mock_in_{}".format(uuid.uuid4().hex[:12]),
            "conversationId": "filehelper",
            "conversationName": "文件传输助手",
            "conversationType": "private",
            "senderId": "filehelper",
            "senderName": "文件传输助手",
            "kind": "text",
            "content": "sidecar mock 已启动",
            "isSelf": False,
            "timestamp": int(time.time() * 1000),
        })


def classify_text(text: str) -> str:
    """把 wxauto 的错误文案映射到协议错误分类（启发式，可在实际环境中调整）。"""
    lower = text.lower()
    if any(key in text for key in ("频繁", "频率", "验证", "限制", "异常", "风控")):
        return "risk"
    if any(key in lower for key in ("not found", "未找到", "不存在", "找不到")):
        return "invalid"
    if any(key in text for key in ("未登录", "登录", "离线", "窗口")):
        return "offline"
    return "transient"


def classify_exception(exc: Exception) -> str:
    """把 wxauto 抛出的异常映射到协议错误分类（启发式，可在实际环境中调整）。"""
    return classify_text(str(exc))


def convert_message(msg, chat=None) -> dict:
    """把 wxauto 的 Message 对象转换为协议中的 message 事件。"""
    info = {}
    try:
        info = msg.chat_info() or {}
    except Exception:
        info = {}
    chat_type = info.get("chat_type", "friend")
    conversation_type = "group" if chat_type == "group" else "private"
    conversation_id = ""
    for candidate in (info.get("chat_name"), getattr(chat, "who", None), getattr(chat, "nickname", None)):
        if candidate:
            conversation_id = str(candidate)
            break
    if not conversation_id:
        conversation_id = "unknown"
    sender = str(getattr(msg, "sender", "") or conversation_id)
    attr = getattr(msg, "attr", "friend")
    msg_type = getattr(msg, "type", "text")
    kind = {
        "text": "text",
        "quote": "text",
        "image": "image",
        "file": "file",
        "voice": "voice",
        "video": "video",
    }.get(msg_type, "other")
    external_id = str(getattr(msg, "hash", "") or getattr(msg, "id", "") or "")
    return {
        "externalId": external_id or None,
        "conversationId": conversation_id,
        "conversationName": str(info.get("chat_name") or conversation_id),
        "conversationType": conversation_type,
        "senderId": sender,
        "senderName": sender,
        "kind": kind,
        "content": str(getattr(msg, "content", "") or ""),
        "isSelf": attr == "self",
        "timestamp": int(time.time() * 1000),
    }


class WxautoDriver:
    """
    基于 wxauto / wxautox 的驱动（Windows 微信 3.9.x 桌面客户端，需有效授权）。

    - 监听会话：通过 --chats 指定聊天名称；不指定时尝试从 wx.GetSession() 读取当前会话列表。
      wxauto 的 AddListenChat 只监听显式加入的会话；新会话产生后重启 sidecar 或加入 --chats。
    - 所有 UI 调用都在锁内串行执行；wxauto 版本差异导致的方法签名变化只需调整本类。
    """

    name = "wxauto"

    def __init__(self, hub: EventHub, module: str = "wxauto", chats=None) -> None:
        self.hub = hub
        self.module_name = module
        self.chats = list(chats or [])
        self.wx = None
        self._lock = threading.RLock()

    def start(self) -> None:
        module = __import__(self.module_name, fromlist=["WeChat"])
        with self._lock:
            self.wx = module.WeChat()
        nickname = getattr(self.wx, "nickname", None) or "wechat"
        wxid = getattr(self.wx, "wxid", None)
        self.hub.publish("status", {"online": True, "nickname": nickname, **({"wxid": wxid} if wxid else {})})

        chats = list(self.chats)
        if not chats:
            chats = self._discover_sessions()
        added = 0
        for name in dict.fromkeys(chats):
            if not name:
                continue
            try:
                with self._lock:
                    self.wx.AddListenChat(nickname=name, callback=self._on_message)
                added += 1
            except Exception as exc:  # 单个会话监听失败不影响其它会话
                print("[wxauto-sidecar] 监听会话 {!r} 失败：{}".format(name, exc), file=sys.stderr)
        if added == 0:
            print(
                "[wxauto-sidecar] 警告：尚未监听任何会话。请用 --chats \"张三,项目群\" 指定要监听的聊天名称。",
                file=sys.stderr,
            )

    def _discover_sessions(self):
        names = []
        try:
            with self._lock:
                sessions = self.wx.GetSession()
            for session in sessions or []:
                info = getattr(session, "info", None)
                if isinstance(info, dict):
                    name = info.get("name") or info.get("nickname")
                    if name:
                        names.append(str(name))
        except Exception as exc:
            print("[wxauto-sidecar] 读取会话列表失败：{}".format(exc), file=sys.stderr)
        return names

    def _on_message(self, msg, chat=None) -> None:
        try:
            self.hub.publish("message", convert_message(msg, chat))
        except Exception as exc:
            print("[wxauto-sidecar] 转换入站消息失败：{}".format(exc), file=sys.stderr)

    def stop(self) -> None:
        pass

    def info(self) -> dict:
        result = {"nickname": getattr(self.wx, "nickname", None) or "wechat"}
        wxid = getattr(self.wx, "wxid", None)
        if wxid:
            result["wxid"] = wxid
        return result

    def report_risk(self, type_: str = "other", message: str = "") -> None:
        """独立风险监测（如看门狗发现验证弹窗）才通过 SSE risk 上报。

        发送失败统一只通过 /messages 的 error.code 返回，避免同一次失败在核心侧被计为两次风控。
        """
        self.hub.publish("risk", {"type": type_, "message": message})

    def send(self, conversation_id: str, content: str) -> dict:
        if self.wx is None:
            raise SidecarSendError("offline", "微信客户端尚未初始化")
        try:
            with self._lock:
                result = self.wx.SendMsg(content, who=conversation_id)
        except Exception as exc:
            # 仅通过发送结果上报，不再同时发布 SSE risk（一次失败只对应一个信号）
            raise SidecarSendError(classify_exception(exc), str(exc))
        # WxResponse 的 is_success 为 False 时视为发送失败，按原始文案分类（可能为 risk）
        if result is False:
            raise SidecarSendError("transient", "wxauto 返回发送失败")
        is_success = getattr(result, "is_success", None)
        if is_success is False:
            message = str(getattr(result, "message", "wxauto 发送失败"))
            raise SidecarSendError(classify_text(message), message)
        return {"messageId": "wxauto_{}".format(uuid.uuid4().hex[:12])}


# --------------------------------------------------------------------------- #
# HTTP 服务
# --------------------------------------------------------------------------- #

class SidecarApp:
    def __init__(self, driver, api_key: str = "", host: str = "127.0.0.1", port: int = 8790) -> None:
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
        return header_value.strip() == "Bearer {}".format(self.api_key)

    def make_handler(self):
        app = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt, *args):  # 静默默认访问日志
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
                    body = {
                        "ok": True,
                        "version": PROTOCOL_VERSION,
                        "driver": app.driver.name,
                        "account": app.driver.info(),
                    }
                    self._send_json(200, body)
                    return
                if path == "/events":
                    if not self._check_auth():
                        return
                    self._serve_events()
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
                if path != "/messages":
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
                conversation_id = str(body.get("conversationId") or "").strip()
                content = str(body.get("content") or "")
                kind = body.get("kind") or "text"
                if not conversation_id or not content:
                    self._send_json(200, {"ok": False, "error": {"code": "invalid", "message": "conversationId 与 content 不能为空"}})
                    return
                if kind != "text":
                    self._send_json(200, {"ok": False, "error": {"code": "unsupported", "message": "仅支持发送文本消息"}})
                    return
                try:
                    result = app.driver.send(conversation_id, content)
                    self._send_json(200, {"ok": True, **(result or {})})
                except SidecarSendError as exc:
                    self._send_json(200, {"ok": False, "error": {"code": exc.code, "message": exc.message}})
                except Exception as exc:  # 驱动未预期异常：按 transient 上报，避免核心误判为成功
                    self._send_json(200, {"ok": False, "error": {"code": "transient", "message": str(exc)}})

        return Handler

    def start_background(self) -> None:
        self.driver.start()
        self.httpd = ThreadingHTTPServer((self.host, self.port), self.make_handler())
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        self._thread = threading.Thread(target=self.httpd.serve_forever, name="sidecar-http", daemon=True)
        self._thread.start()

    def serve_forever(self) -> None:
        self.start_background()
        print(
            "[wxauto-sidecar] 已启动：http://{}:{}  驱动={}  鉴权={}".format(
                self.host, self.port, self.driver.name, "已启用" if self.api_key else "未启用"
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


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="wx-bridge Sidecar Protocol v1 参考实现（wxauto / wxautox）")
    parser.add_argument("--driver", choices=["wxauto", "mock"], default="wxauto", help="驱动类型；mock 用于无微信环境的协议自测")
    parser.add_argument("--wxauto-module", choices=["wxauto", "wxautox"], default="wxauto", help="Python 模块名：wxauto（旧版开源/已安装）或 wxautox（v4）")
    parser.add_argument("--chats", default="", help="要监听的聊天名称，逗号分隔；留空则尝试自动读取当前会话列表")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址；核心服务在另一台机器时设为 0.0.0.0 或内网 IP")
    parser.add_argument("--port", type=int, default=8790)
    parser.add_argument("--api-key", default="", help="与 wx-bridge 账号配置中的 API Key 保持一致；留空表示不鉴权（仅建议本机使用）")
    parser.add_argument("--mock-greeting", action="store_true", help="mock 驱动启动后发布一条入站消息，用于验证 SSE")
    return parser.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    hub = EventHub()
    if args.driver == "mock":
        driver = MockDriver(hub)
        app = SidecarApp(driver, api_key=args.api_key, host=args.host, port=args.port)
        if args.mock_greeting:
            threading.Timer(0.8, driver.greet).start()
    else:
        chats = [c.strip() for c in args.chats.replace("，", ",").split(",") if c.strip()]
        driver = WxautoDriver(hub, module=args.wxauto_module, chats=chats)
        app = SidecarApp(driver, api_key=args.api_key, host=args.host, port=args.port)
    try:
        app.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
