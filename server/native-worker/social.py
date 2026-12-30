# -*- coding: utf-8 -*-
"""wx-bridge 原生内核 社交扩展命令适配：联系人/好友申请/朋友圈/群组。

所有 argv 都由显式 action 白名单构造，绝不接受任意 CLI 透传。
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import tempfile

# Worker IPC 单行上限为 64 MiB；40 MiB 二进制经 Base64 编码后仍留有余量。
MAX_RETURN_BYTES = 40 * 1024 * 1024


class SocialActionError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code or "invalid"
        self.message = message or "社交操作失败"


def _text(payload, *keys, default=""):
    for key in keys:
        value = payload.get(key)
        if value is not None:
            return str(value).strip()
    return default


def _bool_value(value) -> str:
    return "true" if value is True else "false"


def _add_bool_arg(args, flag, value):
    if value is not None:
        args += [flag, _bool_value(bool(value))]


def _privacy_args(args, payload):
    for key, flag in (
        ("chatsOnly", "--chats-only"),
        ("hideMyPosts", "--hide-my-posts"),
        ("hideTheirPosts", "--hide-their-posts"),
    ):
        if key in payload and payload.get(key) is not None:
            _add_bool_arg(args, flag, payload.get(key))


def _idempotency(args, payload):
    key = _text(payload, "idempotencyKey", "idempotency_key")
    if key:
        args += ["--idempotency-key", key[:200]]


def _wait(args, seconds=30):
    args += ["--wait", str(int(seconds))]


def _detect_content_type(path: str) -> str:
    """朋友圈 media 临时文件无扩展名；按魔数判断真实 MIME，避免浏览器收到错误的 octet-stream。"""
    try:
        with open(path, "rb") as fh:
            head = fh.read(16)
    except OSError:
        head = b""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith(b"GIF8"):
        return "image/gif"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if len(head) >= 12 and head[4:8] == b"ftyp":
        return "video/quicktime" if head[8:12] == b"qt  " else "video/mp4"
    if head.startswith(b"PK\x03\x04"):
        return "application/zip"
    return _guess_content_type(path)


def _media_result(path: str, content_type: str = "application/octet-stream", filename: str = "") -> dict:
    with open(path, "rb") as fh:
        data = fh.read()
    if len(data) > MAX_RETURN_BYTES:
        raise SocialActionError("media_too_large", "媒体文件超过 {} 字节返回上限".format(MAX_RETURN_BYTES))
    out = {
        "media": {
            "contentBase64": base64.b64encode(data).decode("ascii"),
            "contentType": content_type,
            "size": len(data),
        }
    }
    if filename:
        out["media"]["filename"] = filename
    return out


def _guess_content_type(path: str) -> str:
    ext = os.path.splitext(path)[1].lower()
    return {
        ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
        ".gif": "image/gif", ".webp": "image/webp", ".mp4": "video/mp4",
        ".zip": "application/zip", ".json": "application/json",
        ".md": "text/markdown; charset=utf-8",
    }.get(ext, "application/octet-stream")


def _contacts(action: str, body: dict, driver) -> dict:
    if action == "list":
        # wx 4.15 的 `contacts list --search` 会接受参数但不过滤；`contacts find`
        # 才是真实的本地匹配（名字/备注/拼音/ID/标签/描述），并返回同样的 items 结构。
        if _text(body, "search"):
            return driver._run_json(["contacts", "find", _text(body, "search")], timeout=30)[0]
        args = ["contacts", "list", "--limit", str(int(body.get("limit") or 100))]
        if _text(body, "cursor"):
            args += ["--cursor", _text(body, "cursor")]
        return driver._run_json(args, timeout=30)[0]
    if action == "find":
        query = _text(body, "query")
        if not query:
            raise SocialActionError("invalid", "query 不能为空")
        return driver._run_json(["contacts", "find", query], timeout=30)[0]
    if action == "get":
        ident = _text(body, "id", "wxid")
        if not ident:
            raise SocialActionError("invalid", "联系人 ID 不能为空")
        return driver._run_json(["contacts", "get", ident], timeout=25)[0]
    if action == "remark-image":
        ident = _text(body, "id", "wxid")
        if not ident:
            raise SocialActionError("invalid", "联系人 ID 不能为空")
        fd, tmp = tempfile.mkstemp(prefix="wx-bridge-remark-image-", suffix=".bin")
        os.close(fd)
        os.unlink(tmp)
        try:
            driver._run_json(["contacts", "remark-image", "--output", tmp, ident], timeout=45)
            return _media_result(tmp, _detect_content_type(tmp), "remark-image.img")
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
    if action == "refresh":
        ident = _text(body, "id", "wxid")
        if not ident:
            raise SocialActionError("invalid", "联系人 ID 不能为空")
        args = ["contacts", "refresh", ident]
        _wait(args, 30)
        return driver._run_json(args, timeout=40)[0]
    if action == "sync":
        args = ["contacts", "sync"]
        _wait(args, 60)
        return driver._run_json(args, timeout=75)[0]
    if action == "search":
        query = _text(body, "query")
        if not query:
            raise SocialActionError("invalid", "query 不能为空")
        args = ["contacts", "search", query]
        if _text(body, "group"):
            args += ["--group", _text(body, "group")]
        return driver._run_json(args, timeout=35)[0]
    if action == "lookup":
        ids = body.get("ids")
        if not isinstance(ids, list) or not (1 <= len(ids) <= 2):
            raise SocialActionError("invalid", "ids 必须包含 1 到 2 个联系人 ID")
        args = ["contacts", "lookup"] + [str(i).strip() for i in ids if str(i).strip()]
        return driver._run_json(args, timeout=35)[0]
    if action == "set":
        ident = _text(body, "id", "wxid")
        if not ident:
            raise SocialActionError("invalid", "联系人 ID 不能为空")
        change_groups = 0
        if any(body.get(key) is not None for key in ("chatsOnly", "hideMyPosts", "hideTheirPosts")):
            change_groups += 1
        if ("remark" in body and body.get("remark") is not None) or body.get("clearRemark"):
            change_groups += 1
        if ("description" in body and body.get("description") is not None) or body.get("clearDescription"):
            change_groups += 1
        if _text(body, "remarkImage", "remarkImagePath", "remarkImageMediaPath") or body.get("clearRemarkImage"):
            change_groups += 1
        if ("starred" in body and body.get("starred") is not None):
            change_groups += 1
        if ("blocked" in body and body.get("blocked") is not None):
            change_groups += 1
        if body.get("clearLabels") or ("labels" in body and body.get("labels") is not None):
            change_groups += 1
        if change_groups == 0:
            raise SocialActionError("invalid", "至少提供一类联系人变更")
        if change_groups > 1:
            raise SocialActionError("invalid", "contacts set 一次只能修改一类设置；请拆分为多次调用（每次只改 privacy、remark、description、remark image、labels、star 或 block 中的一类）")
        args = ["contacts", "set", ident]
        _privacy_args(args, body)
        if "remark" in body and body.get("remark") is not None:
            args += ["--remark", str(body.get("remark"))]
        if body.get("clearRemark"):
            args += ["--clear-remark"]
        if "description" in body and body.get("description") is not None:
            args += ["--description", str(body.get("description"))]
        if body.get("clearDescription"):
            args += ["--clear-description"]
        remark_image = _text(body, "remarkImage", "remarkImagePath", "remarkImageMediaPath")
        if remark_image:
            args += ["--remark-image", remark_image]
        if body.get("clearRemarkImage"):
            args += ["--clear-remark-image"]
        if "starred" in body and body.get("starred") is not None:
            _add_bool_arg(args, "--starred", body.get("starred"))
        if "blocked" in body and body.get("blocked") is not None:
            _add_bool_arg(args, "--blocked", body.get("blocked"))
        if body.get("clearLabels"):
            args += ["--clear-labels"]
        elif "labels" in body and body.get("labels") is not None:
            labels = body.get("labels") or []
            args += ["--labels", ",".join(str(x) for x in labels)]
        _wait(args, 30)
        return driver._run_json(args, timeout=40)[0]
    if action == "remove":
        ident = _text(body, "id", "wxid")
        if not ident:
            raise SocialActionError("invalid", "联系人 ID 不能为空")
        args = ["contacts", "remove", ident]
        _wait(args, 30)
        return driver._run_json(args, timeout=40)[0]
    raise SocialActionError("unsupported", "不支持的联系人动作：{}".format(action))


def _contact_labels(action: str, body: dict, driver) -> dict:
    if action == "list":
        return driver._run_json(["contacts", "labels", "list"], timeout=20)[0]
    if action == "refresh":
        args = ["contacts", "labels", "refresh"]
        _wait(args, 30)
        return driver._run_json(args, timeout=40)[0]
    if action == "create":
        name = _text(body, "name")
        if not name:
            raise SocialActionError("invalid", "标签名称不能为空")
        args = ["contacts", "labels", "create", name]
        _wait(args, 25)
        return driver._run_json(args, timeout=35)[0]
    if action == "rename":
        ident = _text(body, "id")
        name = _text(body, "name")
        if not ident or not name:
            raise SocialActionError("invalid", "标签 ID 与名称不能为空")
        args = ["contacts", "labels", "rename", ident, name]
        _wait(args, 25)
        return driver._run_json(args, timeout=35)[0]
    if action == "delete":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "标签 ID 不能为空")
        args = ["contacts", "labels", "delete", ident]
        _wait(args, 25)
        return driver._run_json(args, timeout=35)[0]
    raise SocialActionError("unsupported", "不支持的联系人标签动作：{}".format(action))


def _friend_requests(action: str, body: dict, driver) -> dict:
    if action == "list":
        args = ["contacts", "requests", "list"]
        if _text(body, "direction"):
            args += ["--direction", _text(body, "direction")]
        if body.get("actionable") is True:
            args += ["--actionable"]
        if _text(body, "search"):
            args += ["--search", _text(body, "search")]
        args += ["--limit", str(int(body.get("limit") or 50))]
        if _text(body, "cursor"):
            args += ["--cursor", _text(body, "cursor")]
        return driver._run_json(args, timeout=30)[0]
    if action == "get":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "好友申请 ID 不能为空")
        return driver._run_json(["contacts", "requests", "get", ident], timeout=25)[0]
    if action == "accept":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "好友申请 ID 不能为空")
        if "expectedVersion" not in body or body.get("expectedVersion") in (None, ""):
            raise SocialActionError("invalid", "同意好友申请必须提供 expectedVersion")
        args = ["contacts", "requests", "accept", ident, "--expected-version", str(body.get("expectedVersion"))]
        _privacy_args(args, body)
        _idempotency(args, body)
        _wait(args, 30)
        return driver._run_json(args, timeout=40)[0]
    if action in ("reject", "delete-local", "ignore", "cancel"):
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "好友申请 ID 不能为空")
        if "expectedVersion" not in body or body.get("expectedVersion") in (None, ""):
            raise SocialActionError("invalid", "清理/忽略好友申请必须提供 expectedVersion")
        if action == "reject" and getattr(driver, "supports_friend_reject", lambda: False)():
            # 本地协议补丁：以原生 verifyuser opcode 4 真正提交拒绝。
            args = ["contacts", "requests", "reject", ident, "--expected-version", str(body.get("expectedVersion"))]
            _idempotency(args, body)
            _wait(args, 35)
            raw = driver._run_json(args, timeout=50)[0]
            operation = raw if isinstance(raw, dict) else {}
            inner = operation.get("result") if isinstance(operation.get("result"), dict) else {}
            outcome = str(inner.get("remoteOutcome") or "")
            state = str(operation.get("state") or "")
            if state == "failed" or outcome == "rejected":
                code = str(inner.get("code") or "contact_request_remote_rejected")
                raise SocialActionError(code, "微信协议拒绝了本次好友申请拒绝操作（remoteOutcome=rejected）")
            if state not in ("succeeded", "") or (outcome and outcome not in ("accepted",)):
                raise SocialActionError(
                    "contact_request_reject_uncertain",
                    "真实拒绝操作尚未确认（state={} remoteOutcome={}），请刷新好友申请状态".format(state or "unknown", outcome or "unknown"),
                )
            result = dict(inner) if inner else dict(operation)
            result.update({
                "state": state or "succeeded",
                "operationId": operation.get("id") or raw.get("id"),
                "action": "reject",
                "remoteApplied": True,
                "remoteRejected": True,
                "remoteCanceled": False,
                "localOnly": False,
                "serviceCode": inner.get("serviceCode"),
            })
            return result
        # 未安装 reject 扩展的旧版内核没有远端拒绝/撤回；回退与取消/忽略只在本地清理，绝不伪称远端成功。
        args = ["contacts", "requests", "delete", ident, "--expected-version", str(body.get("expectedVersion"))]
        result = driver._run_json(args, timeout=30)[0]
        result = dict(result)
        result["remoteApplied"] = False
        result["remoteRejected"] = False
        result["remoteCanceled"] = False
        result["localOnly"] = True
        result["action"] = action
        if action == "reject":
            result["fallbackReason"] = "native_core_reject_capability_missing_local_delete"
        return result
    if action == "send":
        recipient_ref = _text(body, "recipientRef")
        message = _text(body, "message")
        if not recipient_ref or not message:
            raise SocialActionError("invalid", "recipientRef 与 message 不能为空")
        args = ["contacts", "requests", "send", recipient_ref, "--message", message]
        _privacy_args(args, body)
        _idempotency(args, body)
        _wait(args, 30)
        return driver._run_json(args, timeout=40)[0]
    raise SocialActionError("unsupported", "不支持的好友申请动作：{}".format(action))


def _moments(action: str, body: dict, driver) -> dict:
    if action == "list":
        args = ["moments", "list", "--limit", str(int(body.get("limit") or 20))]
        for key, flag in (("author", "--author"), ("before", "--before")):
            if _text(body, key):
                args += [flag, _text(body, key)]
        if body.get("refresh"):
            args += ["--refresh"]
        if body.get("pinned"):
            args += ["--pinned"]
        return driver._run_json(args, timeout=40)[0]
    if action == "get":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "朋友圈帖子 ID 不能为空")
        args = ["moments", "get", ident]
        if body.get("refresh"):
            args += ["--refresh"]
        return driver._run_json(args, timeout=35)[0]
    if action == "status":
        return driver._run_json(["moments", "status"], timeout=20)[0]
    if action == "read":
        args = ["moments", "read"]
        if body.get("upTo") is not None:
            args += ["--up-to", str(int(body.get("upTo")))]
        return driver._run_json(args, timeout=25)[0]
    if action == "article":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "朋友圈帖子 ID 不能为空")
        return driver._run_json(["moments", "article", ident], timeout=45)[0]
    if action == "media":
        ident = _text(body, "id")
        index = body.get("index", 0)
        if not ident:
            raise SocialActionError("invalid", "朋友圈帖子 ID 不能为空")
        fd, tmp = tempfile.mkstemp(prefix="wx-bridge-moment-", suffix=".bin")
        os.close(fd)
        os.unlink(tmp)
        try:
            args = ["moments", "media", ident, str(int(index or 0)), "--output", tmp]
            if body.get("thumb"):
                args += ["--thumb"]
            driver._run_json(args, timeout=60)
            return _media_result(tmp, _detect_content_type(tmp), os.path.basename(tmp))
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
    if action == "download":
        ids = body.get("ids")
        if isinstance(ids, str):
            ids = [ids]
        if not isinstance(ids, list) or not ids:
            raise SocialActionError("invalid", "ids 不能为空")
        fmt = _text(body, "format", default="zip") or "zip"
        if fmt not in ("zip", "dir"):
            raise SocialActionError("invalid", "format 仅支持 zip 或 dir")
        tmp_root = tempfile.mkdtemp(prefix="wx-bridge-moments-")
        try:
            target = os.path.join(tmp_root, "moments.zip" if fmt == "zip" else "files")
            args = ["moments", "download"] + [str(x) for x in ids] + ["--output", target, "--format", fmt]
            if body.get("thumb"):
                args += ["--thumb"]
            if body.get("dryRun"):
                args += ["--dry-run"]
            payload = driver._run_json(args, timeout=120)[0]
            if body.get("dryRun"):
                return payload
            if fmt == "zip":
                return _media_result(target, "application/zip", "moments.zip")
            files = []
            total = 0
            for root, _dirs, names in os.walk(target):
                for name in names:
                    full = os.path.join(root, name)
                    rel = os.path.relpath(full, target)
                    with open(full, "rb") as handle:
                        data = handle.read()
                    total += len(data)
                    if total > MAX_RETURN_BYTES:
                        raise SocialActionError("media_too_large", "下载文件总大小超过返回上限")
                    files.append({"name": rel, "size": len(data), "contentBase64": base64.b64encode(data).decode("ascii")})
            return {"files": files, "result": payload}
        finally:
            shutil.rmtree(tmp_root, ignore_errors=True)
    if action in ("like", "unlike"):
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "朋友圈帖子 ID 不能为空")
        return driver._run_json(["moments", action, ident], timeout=30)[0]
    if action == "comment":
        ident = _text(body, "id")
        text = _text(body, "text")
        if not ident or not text:
            raise SocialActionError("invalid", "帖子 ID 与评论内容不能为空")
        args = ["moments", "comment", ident, text]
        if _text(body, "replyTo"):
            args += ["--reply-to", _text(body, "replyTo")]
        _idempotency(args, body)
        _wait(args, 45)
        return driver._run_json(args, timeout=60)[0]
    if action == "uncomment":
        ident = _text(body, "id")
        comment = _text(body, "commentId")
        if not ident or not comment:
            raise SocialActionError("invalid", "帖子 ID 与评论 ID 不能为空")
        return driver._run_json(["moments", "uncomment", ident, comment], timeout=30)[0]
    if action in ("delete", "pin", "unpin"):
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "朋友圈帖子 ID 不能为空")
        return driver._run_json(["moments", action, ident], timeout=40)[0]
    if action == "notices":
        args = ["moments", "notices", "--limit", str(int(body.get("limit") or 20))]
        if _text(body, "before"):
            args += ["--before", _text(body, "before")]
        if body.get("unread"):
            args += ["--unread"]
        return driver._run_json(args, timeout=30)[0]
    if action == "notices-read":
        return driver._run_json(["moments", "notices", "read"], timeout=30)[0]
    if action == "post":
        args = ["moments", "post"]
        for key, flag in (("text", "--text"), ("link", "--link"), ("article", "--article"),
                          ("title", "--title"), ("brandType", "--brand-type"),
                          ("photoCount", "--photo-count"), ("photoCover", "--photo-cover"),
                          ("cover", "--cover")):
            if body.get(key) is not None and str(body.get(key)) != "":
                args += [flag, str(body.get(key))]
        if body.get("onlyMe"):
            args += ["--only-me"]
        for key, flag in (("visibleTo", "--visible-to"), ("visibleToLabels", "--visible-to-label"),
                          ("hiddenFrom", "--hidden-from"), ("hiddenFromLabels", "--hidden-from-label"),
                          ("mentions", "--mention")):
            values = body.get(key) or []
            if isinstance(values, str):
                values = [values]
            for value in values:
                args += [flag, str(value)]
        images = body.get("images") or []
        if isinstance(images, str):
            images = [images]
        for image in images:
            args += ["--image", str(image)]
        if _text(body, "video"):
            args += ["--video", _text(body, "video")]
        card = body.get("card")
        if isinstance(card, dict):
            fd, tmp = tempfile.mkstemp(prefix="wx-bridge-card-", suffix=".json")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    json.dump(card, handle, ensure_ascii=False)
                args += ["--card", tmp]
                _idempotency(args, body)
                _wait(args, 90)
                return driver._run_json(args, timeout=110)[0]
            finally:
                if os.path.exists(tmp):
                    os.unlink(tmp)
        _idempotency(args, body)
        _wait(args, 90)
        return driver._run_json(args, timeout=110)[0]
    raise SocialActionError("unsupported", "不支持的朋友圈动作：{}".format(action))


def _groups(action: str, body: dict, driver) -> dict:
    if action == "list":
        # `groups list --search` 同样不可靠；搜索改走 `groups find`（同样的 items 结构）。
        if _text(body, "search"):
            return driver._run_json(["groups", "find", _text(body, "search")], timeout=30)[0]
        args = ["groups", "list", "--limit", str(int(body.get("limit") or 100))]
        if _text(body, "cursor"):
            args += ["--cursor", _text(body, "cursor")]
        return driver._run_json(args, timeout=30)[0]
    if action == "find":
        query = _text(body, "query")
        if not query:
            raise SocialActionError("invalid", "query 不能为空")
        return driver._run_json(["groups", "find", query], timeout=30)[0]
    if action == "lookup":
        ident = _text(body, "id", "room")
        if not ident:
            raise SocialActionError("invalid", "群 ID 不能为空")
        return driver._run_json(["groups", "lookup", ident], timeout=30)[0]
    if action == "get":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "群 ID 不能为空")
        return driver._run_json(["groups", "get", ident], timeout=25)[0]
    if action == "refresh":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "群 ID 不能为空")
        args = ["groups", "refresh", ident]
        _wait(args, 30)
        return driver._run_json(args, timeout=40)[0]
    if action == "sync":
        args = ["groups", "sync"]
        _wait(args, 60)
        return driver._run_json(args, timeout=75)[0]
    if action == "create":
        members = body.get("members") or []
        if isinstance(members, str):
            members = [members]
        members = [str(m).strip() for m in members if str(m).strip()]
        if not (2 <= len(members) <= 40):
            raise SocialActionError("invalid", "建群需要 2 到 40 个初始成员")
        args = ["groups", "create"] + members
        if _text(body, "name"):
            args += ["--name", _text(body, "name")]
        _idempotency(args, body)
        _wait(args, 45)
        return driver._run_json(args, timeout=60)[0]
    if action in ("rename", "my-name"):
        ident = _text(body, "id")
        name = _text(body, "name", "displayName")
        if not ident or not name:
            raise SocialActionError("invalid", "群 ID 与名称不能为空")
        args = ["groups", action, ident, name]
        if action == "rename":
            _idempotency(args, body)
        _wait(args, 30)
        return driver._run_json(args, timeout=45)[0]
    if action == "remark":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "群 ID 不能为空")
        args = ["groups", "remark", ident]
        if body.get("clear"):
            args += ["--clear"]
        elif "remark" in body and body.get("remark") is not None:
            args += [str(body.get("remark"))]
        _wait(args, 25)
        return driver._run_json(args, timeout=35)[0]
    if action == "leave":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "群 ID 不能为空")
        args = ["groups", "leave", ident]
        _idempotency(args, body)
        _wait(args, 30)
        return driver._run_json(args, timeout=40)[0]
    if action == "join-approval":
        ident = _text(body, "id")
        approval = _text(body, "approval")
        if not ident or approval not in ("on", "off"):
            raise SocialActionError("invalid", "群 ID 与 approval(on/off) 不能为空")
        args = ["groups", "join-approval", ident, approval]
        return driver._run_json(args, timeout=40)[0]
    if action in ("announce", "clear-announcement"):
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "群 ID 不能为空")
        args = ["groups", action, ident]
        if action == "announce":
            text = _text(body, "text")
            if not text:
                raise SocialActionError("invalid", "群公告内容不能为空")
            args.append(text)
            _idempotency(args, body)
        _wait(args, 30)
        return driver._run_json(args, timeout=45)[0]
    if action in ("admins-add", "admins-remove"):
        ident = _text(body, "id")
        member = _text(body, "member", "wxid")
        if not ident or not member:
            raise SocialActionError("invalid", "群 ID 与成员 ID 不能为空")
        sub = "add" if action.endswith("add") else "remove"
        args = ["groups", "admins", sub, ident, member]
        return driver._run_json(args, timeout=45)[0]
    if action in ("members-add", "members-remove"):
        ident = _text(body, "id")
        members = body.get("members") or []
        if isinstance(members, str):
            members = [members]
        members = [str(m).strip() for m in members if str(m).strip()]
        if not ident or not members:
            raise SocialActionError("invalid", "群 ID 与成员列表不能为空")
        sub = "add" if action.endswith("add") else "remove"
        args = ["groups", "members", sub, ident] + members
        _idempotency(args, body)
        _wait(args, 45)
        return driver._run_json(args, timeout=60)[0]
    if action == "members-list":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "群 ID 不能为空")
        args = ["groups", "members", "list", ident, "--limit", str(int(body.get("limit") or 100))]
        if _text(body, "search"):
            args += ["--search", _text(body, "search")]
        if _text(body, "cursor"):
            args += ["--cursor", _text(body, "cursor")]
        return driver._run_json(args, timeout=30)[0]
    if action == "members-get":
        ident = _text(body, "id")
        username = _text(body, "username", "member")
        if not ident or not username:
            raise SocialActionError("invalid", "群 ID 与成员 ID 不能为空")
        return driver._run_json(["groups", "members", "get", ident, username], timeout=30)[0]
    if action == "pins-list":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "群 ID 不能为空")
        return driver._run_json(["groups", "pins", "list", ident], timeout=30)[0]
    if action == "pins-add":
        ident = _text(body, "id")
        message_id = _text(body, "messageId")
        if not ident or not message_id:
            raise SocialActionError("invalid", "群 ID 与消息 ID 不能为空")
        args = ["groups", "pins", "add", ident, message_id]
        if body.get("replaceEarliest"):
            args += ["--replace-earliest"]
        return driver._run_json(args, timeout=40)[0]
    if action == "pins-remove":
        ident = _text(body, "id")
        pin_id = _text(body, "pinId")
        if not ident or not pin_id:
            raise SocialActionError("invalid", "群 ID 与置顶 ID 不能为空")
        return driver._run_json(["groups", "pins", "remove", ident, pin_id], timeout=30)[0]
    if action == "qr-code":
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "群 ID 不能为空")
        fd, tmp = tempfile.mkstemp(prefix="wx-bridge-group-qr-", suffix=".png")
        os.close(fd)
        os.unlink(tmp)
        try:
            driver._run_json(["groups", "qr-code", ident, "--output", tmp], timeout=45)
            return _media_result(tmp, _guess_content_type(tmp), "group-qr.png")
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
    if action in ("save-to-contacts", "remove-from-contacts"):
        ident = _text(body, "id")
        if not ident:
            raise SocialActionError("invalid", "群 ID 不能为空")
        return driver._run_json(["groups", action, ident], timeout=30)[0]
    raise SocialActionError("unsupported", "不支持的群组动作：{}".format(action))


HANDLERS = {
    "contacts": _contacts,
    "contact-labels": _contact_labels,
    "friend-requests": _friend_requests,
    "moments": _moments,
    "groups": _groups,
}


def execute_social(driver, domain: str, action: str, body: dict) -> dict:
    handler = HANDLERS.get(domain)
    if handler is None:
        raise SocialActionError("unsupported", "未知社交域：{}".format(domain))
    if not isinstance(body, dict):
        raise SocialActionError("invalid", "payload 必须是对象")
    return handler(action, body, driver)
