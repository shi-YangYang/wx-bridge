# -*- coding: utf-8 -*-
"""wx-bridge 原生内核扩展协议域适配：个人资料/收藏/转账/小程序/消息/会话/表情/通话/账户操作。

所有 argv 均由显式 action 白名单构造，绝不接受任意 CLI 透传。读/写分离，
写操作的结果未知由核心 social_actions 审计与幂等保护，本模块不做自动重试。
"""

from __future__ import annotations

import base64
import os
import re
import shutil
import tempfile

from social import MAX_RETURN_BYTES, SocialActionError, _detect_content_type, _media_result, _idempotency, _wait

APP_ID_RE = re.compile(r"^wx[0-9a-f]{16}$")
TAG_RE = re.compile(r"^[A-Za-z0-9_.:/@+\-]{1,128}$")
MAX_TEXT = 4096


def _value(body: dict, *keys):
    for key in keys:
        if key in body:
            return body.get(key)
    return None


def _string(value, label: str, *, required: bool = False, max_len: int = MAX_TEXT) -> str:
    if value is None:
        if required:
            raise SocialActionError("invalid", "{} 不能为空".format(label))
        return ""
    if not isinstance(value, str):
        raise SocialActionError("invalid", "{} 必须是字符串".format(label))
    text = value.strip()
    if "\x00" in text:
        raise SocialActionError("invalid", "{} 含有非法字符".format(label))
    if required and not text:
        raise SocialActionError("invalid", "{} 不能为空".format(label))
    if len(text) > max_len:
        raise SocialActionError("invalid", "{} 超过长度上限 {}".format(label, max_len))
    return text


def _ident(value, label: str = "id") -> str:
    text = _string(value, label, required=True, max_len=200)
    if text.startswith("-") or any(ch.isspace() for ch in text):
        raise SocialActionError("invalid", "{} 格式不合法".format(label))
    return text


def _integer(value, label: str, *, minimum: int | None = None, maximum: int | None = None, default: int | None = None) -> int:
    if value is None:
        if default is not None:
            return default
        raise SocialActionError("invalid", "{} 不能为空".format(label))
    if isinstance(value, bool) or not isinstance(value, int):
        raise SocialActionError("invalid", "{} 必须是整数".format(label))
    if minimum is not None and value < minimum:
        raise SocialActionError("invalid", "{} 不能小于 {}".format(label, minimum))
    if maximum is not None and value > maximum:
        raise SocialActionError("invalid", "{} 不能大于 {}".format(label, maximum))
    return value


def _path(value, label: str = "path", *, must_exist: bool = True) -> str:
    text = _string(value, label, required=True, max_len=4096)
    if "\x00" in text or "\n" in text or "\r" in text:
        raise SocialActionError("invalid", "{} 含有非法字符".format(label))
    if not os.path.isabs(text):
        raise SocialActionError("invalid", "{} 必须是绝对路径".format(label))
    if must_exist and not os.path.isfile(text):
        raise SocialActionError("invalid", "{} 指向的文件不存在".format(label))
    return text


def _job_options(args: list[str], body: dict, *, default_wait: int = 30) -> None:
    if body.get("detach") is True:
        args.append("--detach")
        return
    wait = _integer(body.get("wait"), "wait", minimum=0, maximum=300, default=default_wait)
    _wait(args, wait)


def _collect_directory(root: str) -> list[dict]:
    files: list[dict] = []
    total = 0
    for current, dirs, names in os.walk(root, followlinks=False):
        dirs[:] = sorted(name for name in dirs if not os.path.islink(os.path.join(current, name)))
        for name in sorted(names):
            full = os.path.join(current, name)
            if os.path.islink(full):
                continue
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            with open(full, "rb") as handle:
                data = handle.read()
            total += len(data)
            if total > MAX_RETURN_BYTES:
                raise SocialActionError("media_too_large", "下载文件总大小超过 {} 字节返回上限".format(MAX_RETURN_BYTES))
            files.append({
                "name": rel,
                "size": len(data),
                "contentBase64": base64.b64encode(data).decode("ascii"),
            })
    return files


_MIME_EXTENSIONS = {
    "image/gif": "gif",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/x-wxgf": "wxgf",
}


def _string_list(value, label: str, *, max_items: int = 20, max_len: int = 64) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise SocialActionError("invalid", "{} 必须是数组".format(label))
    if len(value) > max_items:
        raise SocialActionError("invalid", "{} 最多 {} 项".format(label, max_items))
    out = []
    seen = set()
    for item in value:
        text = _string(item, label, required=True, max_len=max_len)
        if text in seen:
            continue
        seen.add(text)
        out.append(text)
    return out


def _wait(args: list[str], seconds: int = 30) -> None:
    args.append("--wait={}".format(int(seconds)))


def _style(body: dict) -> str:
    style = _string(body.get("style"), "style", max_len=16) or "classic"
    if style not in ("classic", "colorful"):
        raise SocialActionError("invalid", "style 只能是 classic 或 colorful")
    return style


# --------------------------------------------------------------------------- me
def _me(action: str, body: dict, driver) -> dict:
    if action == "get":
        args = ["me", "get"]
        if body.get("refresh") is True:
            args.append("--refresh")
        return driver._run_json(args, timeout=30)[0]
    if action in ("avatar-get", "cover-get"):
        kind = "avatar" if action == "avatar-get" else "cover"
        with tempfile.TemporaryDirectory(prefix="wx-bridge-me-{}-".format(kind)) as tmp_dir:
            target = os.path.join(tmp_dir, kind)
            driver._run_json(["me", kind, "get", "--output", target], timeout=45)
            if not os.path.isfile(target):
                raise SocialActionError("transient", "wx 未产生{}输出文件".format("头像" if kind == "avatar" else "封面"))
            media = _media_result(target, _detect_content_type(target), "{}.img".format(kind))
            media["result"] = {}
            return media
    if action in ("avatar-set", "cover-set"):
        kind = "avatar" if action == "avatar-set" else "cover"
        source = _path(_value(body, "path", "filePath", "mediaPath"), "path")
        if body.get("clearOffset") is True and kind == "cover" and _value(body, "offset") is not None:
            raise SocialActionError("invalid", "offset 与 clearOffset 不能同时使用")
        args = ["me", kind, "set", source]
        if kind == "cover" and _value(body, "offset") is not None:
            offset = body.get("offset")
            if isinstance(offset, bool) or not isinstance(offset, (int, float)):
                raise SocialActionError("invalid", "offset 必须是 -1.0 到 1.0 的数字")
            if not -1.0 <= float(offset) <= 1.0:
                raise SocialActionError("invalid", "offset 必须是 -1.0 到 1.0 的数字")
            args += ["--offset", str(float(offset))]
        return driver._run_json(args, timeout=90)[0]
    if action == "set":
        args = ["me", "set"]
        fields = 0
        if "nickname" in body and body.get("nickname") is not None:
            nickname = _string(body.get("nickname"), "nickname", required=True, max_len=64)
            args.append("--nickname={}".format(nickname))
            fields += 1
        if "gender" in body and body.get("gender") is not None:
            gender = _string(body.get("gender"), "gender", required=True, max_len=16)
            if gender not in ("male", "female"):
                raise SocialActionError("invalid", "gender 只能是 male 或 female")
            args.append("--gender={}".format(gender))
            fields += 1
        if "signature" in body and body.get("signature") is not None:
            signature = _string(body.get("signature"), "signature", max_len=512)
            args.append("--signature={}".format(signature))
            fields += 1
        if body.get("clearSignature") is True:
            args.append("--clear-signature")
            fields += 1
        if body.get("clearRegion") is True:
            args.append("--clear-region")
            fields += 1
        region_added = False
        for key, flag in (("country", "--country"), ("province", "--province"), ("city", "--city")):
            if key in body and body.get(key) is not None:
                args.append("{}={}".format(flag, _string(body.get(key), key, required=True, max_len=64)))
                region_added = True
        if region_added:
            fields += 1
        if fields == 0:
            raise SocialActionError("invalid", "至少提供一个可更新的资料字段")
        if body.get("clearSignature") is True and "signature" in body and body.get("signature") is not None:
            raise SocialActionError("invalid", "signature 与 clearSignature 不能同时使用")
        if body.get("clearRegion") is True and region_added:
            raise SocialActionError("invalid", "地区字段与 clearRegion 不能同时使用")
        return driver._run_json(args, timeout=45)[0]
    if action == "qr":
        return driver._run_json(["me", "qr-code", "--style={}".format(_style(body))], timeout=30)[0]
    if action == "qr-reset":
        return driver._run_json(["me", "qr-code", "reset", "--style={}".format(_style(body))], timeout=45)[0]
    raise SocialActionError("unsupported", "me 不支持动作：{}".format(action))


# ---------------------------------------------------------------------- favorites
def _favorites(action: str, body: dict, driver) -> dict:
    if action == "list":
        args = ["favorites", "list"]
        limit = body.get("limit", 50)
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 200:
            raise SocialActionError("invalid", "limit 必须是 1-200 的整数")
        args.append("--limit={}".format(limit))
        if _value(body, "type") is not None:
            kind = _string(body.get("type"), "type", required=True, max_len=32)
            if not re.match(r"^[a-z_]{1,32}$", kind):
                raise SocialActionError("invalid", "type 格式不合法")
            args.append("--type={}".format(kind))
        if _value(body, "tag") is not None:
            args.append("--tag={}".format(_string(body.get("tag"), "tag", required=True, max_len=64)))
        if _value(body, "cursor") is not None:
            args.append("--cursor={}".format(_string(body.get("cursor"), "cursor", required=True, max_len=256)))
        return driver._run_json(args, timeout=30)[0]
    if action == "get":
        return driver._run_json(["favorites", "get", _ident(_value(body, "id"))], timeout=30)[0]
    if action == "download":
        raw = body.get("ids")
        if raw is None and _value(body, "id", "favoriteId") is not None:
            raw = [_value(body, "id", "favoriteId")]
        if isinstance(raw, str):
            raw = [raw]
        ids = _string_list(raw, "ids", max_items=100, max_len=200)
        if not ids:
            raise SocialActionError("invalid", "ids 不能为空")
        for ident in ids:
            if ident.startswith("-") or any(ch.isspace() for ch in ident):
                raise SocialActionError("invalid", "收藏 ID 格式不合法")
        fmt = _string(body.get("format"), "format", max_len=8) or "zip"
        if fmt not in ("zip", "dir"):
            raise SocialActionError("invalid", "format 仅支持 zip 或 dir")
        with tempfile.TemporaryDirectory(prefix="wx-bridge-favorites-download-") as tmp_root:
            target = os.path.join(tmp_root, "favorites.zip" if fmt == "zip" else "files")
            args = ["favorites", "download"] + ids + ["--output", target, "--format", fmt]
            if body.get("standard") is True:
                args.append("--standard")
            if body.get("cachedOnly") is True:
                args.append("--cached-only")
            if body.get("dryRun") is True:
                args.append("--dry-run")
            else:
                wait = _integer(body.get("wait"), "wait", minimum=0, maximum=300, default=60)
                _wait(args, wait)
            payload = driver._run_json(args, timeout=300)[0]
            if body.get("dryRun") is True:
                return payload
            if fmt == "zip":
                result = _media_result(target, "application/zip", "favorites.zip")
                result["result"] = payload
                return result
            return {"files": _collect_directory(target), "result": payload}
    if action == "tags":
        return driver._run_json(["favorites", "tags", "list"], timeout=30)[0]
    if action == "article":
        return driver._run_json(["favorites", "article", _ident(_value(body, "id"))], timeout=60)[0]
    if action == "add-text":
        text = _string(body.get("text"), "text", required=True, max_len=4000)
        return driver._run_json(["favorites", "add", "--text", text], timeout=45)[0]
    if action == "add-message":
        message_id = _ident(_value(body, "messageId", "id"), "messageId")
        return driver._run_json(["favorites", "add", message_id], timeout=60)[0]
    if action == "add-note":
        note = _string(_value(body, "note", "text"), "note", max_len=20000)
        images = _string_list(body.get("images"), "images", max_items=20, max_len=4096)
        videos = _string_list(body.get("videos"), "videos", max_items=20, max_len=4096)
        files = _string_list(body.get("files"), "files", max_items=20, max_len=4096)
        from_messages = _string_list(_value(body, "fromMessages", "messageIds"), "fromMessages", max_items=20, max_len=200)
        if not (note or images or videos or files or from_messages):
            raise SocialActionError("invalid", "note、images、videos、files、fromMessages 至少提供一项")
        args = ["favorites", "add"]
        if note:
            args += ["--note", note]
        for key, value, flag in (("images", images, "--image"), ("videos", videos, "--video"), ("files", files, "--file")):
            for item in value:
                args += [flag, _path(item, key)]
        for message_id in from_messages:
            args += ["--from-message", _ident(message_id, "fromMessages")]
        return driver._run_json(args, timeout=300)[0]
    if action == "edit-note":
        favorite_id = _ident(_value(body, "id", "favoriteId"), "id")
        note_value = _value(body, "note", "text")
        note = "" if note_value is None else _string(note_value, "note", max_len=20000)
        images = _string_list(body.get("images"), "images", max_items=20, max_len=4096)
        videos = _string_list(body.get("videos"), "videos", max_items=20, max_len=4096)
        files = _string_list(body.get("files"), "files", max_items=20, max_len=4096)
        from_messages = _string_list(_value(body, "fromMessages", "messageIds"), "fromMessages", max_items=20, max_len=200)
        keep = _string_list(body.get("keep"), "keep", max_items=100, max_len=200)
        if not (note_value is not None or images or videos or files or from_messages or keep):
            raise SocialActionError("invalid", "note、media、fromMessages、keep 至少提供一项")
        args = ["favorites", "set", favorite_id]
        if note_value is not None:
            args += ["--note", note]
        for key, value, flag in (("images", images, "--image"), ("videos", videos, "--video"), ("files", files, "--file")):
            for item in value:
                args += [flag, _path(item, key)]
        for message_id in from_messages:
            args += ["--from-message", _ident(message_id, "fromMessages")]
        for data_id in keep:
            args += ["--keep", data_id]
        return driver._run_json(args, timeout=300)[0]
    if action == "media":
        fav_id = _ident(_value(body, "id", "favoriteId"), "id")
        fd, tmp = tempfile.mkstemp(prefix="wx-bridge-favorite-", suffix=".bin")
        os.close(fd)
        os.unlink(tmp)
        try:
            args = ["favorites", "media", fav_id, "--output", tmp]
            if _value(body, "item", "dataId") is not None:
                args.append("--item={}".format(_string(body.get("item", body.get("dataId")), "item", required=True, max_len=200)))
            if _value(body, "quality") is not None:
                quality = _string(body.get("quality"), "quality", required=True, max_len=16)
                if quality not in ("best", "thumbnail", "original"):
                    raise SocialActionError("invalid", "quality 只能是 best、thumbnail 或 original")
                args.append("--quality={}".format(quality))
            if body.get("cachedOnly") is True:
                args.append("--cached-only")
            driver._run_json(args, timeout=90)
            return _media_result(tmp, _detect_content_type(tmp), os.path.basename(tmp))
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
    if action == "remove":
        raw = body.get("ids")
        if raw is None and "id" in body:
            raw = [body.get("id")]
        ids = _string_list(raw, "ids", max_items=20, max_len=200)
        if not ids:
            raise SocialActionError("invalid", "ids 不能为空")
        for ident in ids:
            if ident.startswith("-") or any(ch.isspace() for ch in ident):
                raise SocialActionError("invalid", "收藏 ID 格式不合法")
        return driver._run_json(["favorites", "remove"] + ids, timeout=90)[0]
    if action == "star":
        if "starred" not in body or not isinstance(body.get("starred"), bool):
            raise SocialActionError("invalid", "starred 必须是 true 或 false")
        args = ["favorites", "set", _ident(_value(body, "id")), "--starred={}".format("true" if body["starred"] else "false")]
        return driver._run_json(args, timeout=60)[0]
    if action == "set-tags":
        args = ["favorites", "set", _ident(_value(body, "id"))]
        add_tags = _string_list(body.get("addTags"), "addTags", max_items=20, max_len=28)
        remove_tags = _string_list(body.get("removeTags"), "removeTags", max_items=20, max_len=28)
        if not add_tags and not remove_tags:
            raise SocialActionError("invalid", "addTags 与 removeTags 至少提供一项")
        for tag in add_tags:
            args.append("--add-tag={}".format(tag))
        for tag in remove_tags:
            args.append("--remove-tag={}".format(tag))
        return driver._run_json(args, timeout=90)[0]
    if action == "tags-rename":
        tag_id = _ident(_value(body, "tagId", "id"), "tagId")
        name = _string(body.get("name"), "name", required=True, max_len=28)
        return driver._run_json(["favorites", "tags", "rename", tag_id, name], timeout=45)[0]
    if action == "tags-remove":
        tag_id = _ident(_value(body, "tagId", "id"), "tagId")
        return driver._run_json(["favorites", "tags", "remove", tag_id], timeout=45)[0]
    raise SocialActionError("unsupported", "favorites 不支持动作：{}".format(action))


# ---------------------------------------------------------------------- transfers
def _transfers(action: str, body: dict, driver) -> dict:
    if action != "list":
        raise SocialActionError("unsupported", "transfers 仅支持只读 list；转账收款/拒收需显式支付确认，未开放自动动作")
    args = ["transfers", "list"]
    if _value(body, "direction") is not None:
        direction = _string(body.get("direction"), "direction", required=True, max_len=16)
        if direction not in ("sent", "received"):
            raise SocialActionError("invalid", "direction 只能是 sent 或 received")
        args.append("--direction={}".format(direction))
    return driver._run_json(args, timeout=30)[0]


# -------------------------------------------------------------------- miniprogram
def _miniprogram(action: str, body: dict, driver) -> dict:
    app_id = _string(_value(body, "appId", "id"), "appId", required=True, max_len=18)
    if not APP_ID_RE.match(app_id):
        raise SocialActionError("invalid", "appId 必须是 wx 加 16 位小写十六进制")
    if action == "info":
        return driver._run_json(["miniprogram", "info", app_id], timeout=45)[0]
    if action != "fetch":
        raise SocialActionError("unsupported", "miniprogram 不支持动作：{}".format(action))
    unpack = body.get("unpack") is True
    with tempfile.TemporaryDirectory(prefix="wx-bridge-miniprogram-") as tmp_root:
        target = os.path.join(tmp_root, "unpacked" if unpack else "package.wxapkg")
        args = ["miniprogram", "fetch", app_id, "--unpack" if unpack else "--output", target]
        payload = driver._run_json(args, timeout=120)[0]
        if unpack:
            return {"files": _collect_directory(target), "result": payload}
        result = _media_result(target, "application/octet-stream", "package.wxapkg")
        result["media"]["contentType"] = "application/octet-stream"
        result["result"] = payload
        return result


# ----------------------------------------------------------------------- messages
def _messages(action: str, body: dict, driver) -> dict:
    if action == "download":
        raw = body.get("messageIds")
        if raw is None:
            raw = body.get("ids")
        if isinstance(raw, str):
            raw = [raw]
        ids = _string_list(raw, "messageIds", max_items=100, max_len=200)
        if not ids:
            raise SocialActionError("invalid", "messageIds 不能为空")
        for ident in ids:
            if ident.startswith("-") or any(ch.isspace() for ch in ident):
                raise SocialActionError("invalid", "消息 ID 格式不合法")
        fmt = _string(body.get("format"), "format", max_len=8) or "zip"
        if fmt not in ("zip", "dir"):
            raise SocialActionError("invalid", "format 仅支持 zip 或 dir")
        with tempfile.TemporaryDirectory(prefix="wx-bridge-messages-download-") as tmp_root:
            target = os.path.join(tmp_root, "messages.zip" if fmt == "zip" else "files")
            args = ["messages", "download"] + ids
            from_chat = _value(body, "fromChat", "from")
            if from_chat is not None:
                args += ["--from", _string(from_chat, "fromChat", required=True, max_len=200)]
            for key, flag in (("standard", "--standard"), ("cachedOnly", "--cached-only"), ("dryRun", "--dry-run")):
                if body.get(key) is True:
                    args.append(flag)
            args += ["--output", target, "--format", fmt]
            if body.get("dryRun") is not True:
                wait = _integer(body.get("wait"), "wait", minimum=0, maximum=300, default=60)
                _wait(args, wait)
            payload = driver._run_json(args, timeout=300)[0]
            if body.get("dryRun") is True:
                return payload
            if fmt == "zip":
                result = _media_result(target, "application/zip", "messages.zip")
                result["result"] = payload
                return result
            return {"files": _collect_directory(target), "result": payload}
    if action == "sync":
        return driver._run_json(["messages", "sync"], timeout=90)[0]
    if action == "download-detach":
        raw = body.get("messageIds")
        if raw is None:
            raw = body.get("ids")
        if isinstance(raw, str):
            raw = [raw]
        ids = _string_list(raw, "messageIds", max_items=100, max_len=200)
        if not ids:
            raise SocialActionError("invalid", "messageIds 不能为空")
        for ident in ids:
            if ident.startswith("-") or any(ch.isspace() for ch in ident):
                raise SocialActionError("invalid", "消息 ID 格式不合法")
        args = ["messages", "download"] + ids
        from_chat = _value(body, "fromChat", "from")
        if from_chat is not None:
            args += ["--from", _string(from_chat, "fromChat", required=True, max_len=200)]
        if body.get("standard") is True:
            args.append("--standard")
        if body.get("cachedOnly") is True:
            args.append("--cached-only")
        args.append("--detach")
        return driver._run_json(args, timeout=45)[0]
    if action == "downloads-get":
        bundle_id = _ident(_value(body, "id", "bundleId", "downloadId"), "id")
        return driver._run_json(["messages", "downloads", "get", bundle_id], timeout=35)[0]
    if action == "downloads-cancel":
        bundle_id = _ident(_value(body, "id", "bundleId", "downloadId"), "id")
        return driver._run_json(["messages", "downloads", "cancel", bundle_id], timeout=60)[0]
    if action == "downloads-save":
        bundle_id = _ident(_value(body, "id", "bundleId", "downloadId"), "id")
        fmt = _string(body.get("format"), "format", max_len=8) or "zip"
        if fmt not in ("zip", "dir"):
            raise SocialActionError("invalid", "format 仅支持 zip 或 dir")
        with tempfile.TemporaryDirectory(prefix="wx-bridge-downloads-save-") as tmp_root:
            target = os.path.join(tmp_root, "bundle" if fmt == "zip" else "files")
            args = ["messages", "downloads", "save", bundle_id, "--output", target, "--format", fmt]
            payload = driver._run_json(args, timeout=180)[0]
            if fmt == "dir":
                return {"files": _collect_directory(target), "result": payload}
            content_type = _detect_content_type(target)
            suggested = payload.get("suggestedFilename") if isinstance(payload, dict) else None
            filename = suggested if isinstance(suggested, str) and suggested.strip() else "message-download.bin"
            result = _media_result(target, content_type, filename)
            result["result"] = payload
            return result
    if action in ("sends-get", "sends-cancel"):
        send_id = _ident(_value(body, "id", "sendId"), "id")
        return driver._run_json(["messages", "sends", "get" if action == "sends-get" else "cancel", send_id], timeout=60)[0]
    if action == "send-status":
        send_id = _ident(_value(body, "id", "sendId"), "id")
        return driver._run_json(["messages", "send-status", send_id], timeout=60)[0]
    if action == "sends-lookup":
        key = _string(_value(body, "idempotencyKey", "key"), "idempotencyKey", required=True, max_len=200)
        return driver._run_json(["messages", "sends", "lookup", "--idempotency-key", key], timeout=60)[0]
    if action in ("voice-get", "voice-cancel", "voice-retry"):
        job_id = _ident(_value(body, "id", "jobId"), "id")
        sub = action[len("voice-"):]
        args = ["messages", "voice", sub, job_id]
        if sub == "retry" and body.get("reuseCompletedUpload") is True:
            args.append("--reuse-completed-upload")
        return driver._run_json(args, timeout=60)[0]
    if action == "red-packet-show":
        message_id = _ident(_value(body, "id", "messageId"), "id")
        args = ["messages", "red-packet", "show", message_id]
        if body.get("detail") is True:
            args.append("--detail")
        if _value(body, "offset") is not None:
            args += ["--offset", str(_integer(body.get("offset"), "offset", minimum=0, maximum=1000000))]
        if _value(body, "beforeTimestamp") is not None:
            args += ["--before-timestamp", _string(body.get("beforeTimestamp"), "beforeTimestamp", required=True, max_len=200)]
        if _value(body, "offset") is not None and _value(body, "beforeTimestamp") is None:
            raise SocialActionError("invalid", "offset 与 beforeTimestamp 必须同时提供")
        if _value(body, "limit") is not None:
            args += ["--limit", str(_integer(body.get("limit"), "limit", minimum=1, maximum=50))]
        return driver._run_json(args, timeout=45)[0]
    if action in ("red-packet-open", "transfer-accept", "transfer-refuse"):
        message_id = _ident(_value(body, "id", "messageId"), "id")
        if action == "red-packet-open":
            args = ["messages", "red-packet", "open", message_id]
        else:
            args = ["messages", "transfer", "accept" if action == "transfer-accept" else "refuse", message_id]
        return driver._run_json(args, timeout=60)[0]
    if action == "transcribe":
        message_id = _ident(_value(body, "id", "messageId"), "id")
        return driver._run_json(["messages", "transcribe", message_id], timeout=60)[0]
    if action == "translate":
        message_id = _ident(_value(body, "id", "messageId"), "id")
        if body.get("clear") is True and _value(body, "to") is not None:
            raise SocialActionError("invalid", "to 与 clear 不能同时使用")
        if body.get("clear") is not True and _value(body, "to") is None:
            raise SocialActionError("invalid", "翻译需要提供 to 语言，或使用 clear 清除翻译")
        args = ["messages", "translate", message_id]
        if body.get("clear") is True:
            args.append("--clear")
        else:
            lang = _string(body.get("to"), "to", required=True, max_len=24)
            if not re.match(r"^[A-Za-z][A-Za-z_-]{1,23}$", lang):
                raise SocialActionError("invalid", "to 语言代码格式不合法")
            args.append("--to={}".format(lang))
        return driver._run_json(args, timeout=60)[0]
    if action == "article":
        message_id = _ident(_value(body, "id", "messageId"), "id")
        return driver._run_json(["messages", "article", message_id], timeout=60)[0]
    if action == "reminders":
        return driver._run_json(["messages", "reminders", "list"], timeout=30)[0]
    if action == "reminder-add":
        message_id = _ident(_value(body, "id", "messageId"), "id")
        at = _string(_value(body, "at", "time"), "at", required=True, max_len=64)
        if "\x00" in at or "\n" in at or "\r" in at or at.startswith("-"):
            raise SocialActionError("invalid", "at 时间格式不合法")
        return driver._run_json(["messages", "reminders", "add", message_id, "--at", at], timeout=45)[0]
    if action == "reminder-remove":
        reminder_id = _ident(_value(body, "id", "reminderId"), "id")
        return driver._run_json(["messages", "reminders", "remove", reminder_id], timeout=30)[0]
    raise SocialActionError("unsupported", "messages 不支持动作：{}".format(action))


# ------------------------------------------------------------------------- chats
def _chats(action: str, body: dict, driver) -> dict:
    if action == "list":
        args = ["chats", "list"]
        if _value(body, "limit") is not None:
            args += ["--limit", str(_integer(body.get("limit"), "limit", minimum=1, maximum=200))]
        cursor = _string(body.get("cursor"), "cursor", max_len=256)
        if cursor:
            args += ["--cursor", cursor]
        if _value(body, "kind") is not None:
            kind = _string(body.get("kind"), "kind", required=True, max_len=16)
            if kind not in ("direct", "group", "system"):
                raise SocialActionError("invalid", "kind 只能是 direct、group 或 system")
            args += ["--kind", kind]
        if _value(body, "folded") is not None:
            if not isinstance(body.get("folded"), bool):
                raise SocialActionError("invalid", "folded 必须是布尔值")
            args += ["--folded", "true" if body.get("folded") else "false"]
        return driver._run_json(args, timeout=35)[0]
    if action == "find":
        query = _string(body.get("query"), "query", required=True, max_len=200)
        args = ["chats", "find", query]
        if _value(body, "kind") is not None:
            kind = _string(body.get("kind"), "kind", required=True, max_len=16)
            if kind not in ("direct", "group", "system"):
                raise SocialActionError("invalid", "kind 只能是 direct、group 或 system")
            args += ["--kind", kind]
        return driver._run_json(args, timeout=35)[0]
    if action == "typing":
        chat_id = _ident(_value(body, "id", "conversationId"), "id")
        if body.get("stop") is True and _value(body, "mode") is not None:
            raise SocialActionError("invalid", "stop 与 mode 不能同时使用")
        args = ["chats", "typing", chat_id]
        if body.get("stop") is True:
            args.append("--stop")
        elif _value(body, "mode") is not None:
            mode = _string(body.get("mode"), "mode", required=True, max_len=16)
            if mode not in ("typing", "recording"):
                raise SocialActionError("invalid", "mode 只能是 typing 或 recording")
            args += ["--mode", mode]
        return driver._run_json(args, timeout=30)[0]
    if action in ("fold", "unfold"):
        chat_id = _ident(_value(body, "id", "conversationId"), "id")
        args = ["chats", action, chat_id]
        _job_options(args, body)
        return driver._run_json(args, timeout=60)[0]
    raise SocialActionError("unsupported", "chats 不支持动作：{}".format(action))


# ----------------------------------------------------------------------- stickers
def _sticker_job(args: list[str], body: dict, driver, timeout: float = 90) -> dict:
    _idempotency(args, body)
    _job_options(args, body)
    return driver._run_json(args, timeout=timeout)[0]


def _stickers(action: str, body: dict, driver) -> dict:
    if action == "list":
        return driver._run_json(["stickers", "list"], timeout=30)[0]
    if action == "show":
        return driver._run_json(["stickers", "show", _ident(_value(body, "id"))], timeout=30)[0]
    if action == "prepare":
        source = _path(_value(body, "path", "file", "filePath"), "path")
        args = ["stickers", "prepare", source]
        if body.get("fit") is True:
            args.append("--fit")
        if _value(body, "maxEdge") is not None:
            args += ["--max-edge", str(_integer(body.get("maxEdge"), "maxEdge", minimum=16, maximum=1024))]
        if _value(body, "fps") is not None:
            args += ["--fps", str(_integer(body.get("fps"), "fps", minimum=1, maximum=30))]
        start = body.get("start")
        duration = body.get("duration")
        if (start is None) != (duration is None):
            raise SocialActionError("invalid", "start 与 duration 必须同时提供")
        if start is not None:
            for label, value, maximum in (("start", start, None), ("duration", duration, 10.0)):
                if isinstance(value, bool) or not isinstance(value, (int, float)) or float(value) < 0:
                    raise SocialActionError("invalid", "{} 必须是非负数字".format(label))
                if maximum is not None and float(value) > maximum:
                    raise SocialActionError("invalid", "{} 不能大于 {}".format(label, maximum))
            args += ["--start", str(float(start)), "--duration", str(float(duration))]
        return _sticker_job(args, body, driver, timeout=180)
    if action == "add":
        source_value = _value(body, "path", "file", "filePath")
        prepared = _string(body.get("prepared"), "prepared", max_len=200)
        message = _string(body.get("message", body.get("messageId")), "message", max_len=200)
        asset = _string(body.get("asset", body.get("assetId")), "asset", max_len=200)
        if message and not asset or asset and not message:
            raise SocialActionError("invalid", "message 与 asset 必须同时提供")
        source_count = sum([
            source_value is not None,
            bool(prepared),
            bool(message and asset),
        ])
        if source_count != 1:
            raise SocialActionError("invalid", "path、prepared、message+asset 必须且只能提供一组")
        args = ["stickers", "add"]
        has_local_file = source_value is not None
        if has_local_file:
            args.append(_path(source_value, "path"))
        if prepared:
            args += ["--prepared", prepared]
        if message:
            args += ["--message", message, "--asset", asset]
        if body.get("fit") is True:
            args.append("--fit")
        if _value(body, "maxEdge") is not None:
            args += ["--max-edge", str(_integer(body.get("maxEdge"), "maxEdge", minimum=16, maximum=1024))]
        if _value(body, "fps") is not None:
            args += ["--fps", str(_integer(body.get("fps"), "fps", minimum=1, maximum=30))]
        return _sticker_job(args, body, driver, timeout=180)
    if action == "remove":
        args = ["stickers", "remove", _ident(_value(body, "id"))]
        return _sticker_job(args, body, driver)
    if action == "move":
        target = _ident(_value(body, "id"))
        after = _ident(_value(body, "after")) if _value(body, "after") is not None else None
        first = body.get("first") is True
        last = body.get("last") is True
        if sum([after is not None, first, last]) != 1:
            raise SocialActionError("invalid", "after、first、last 必须且只能提供一个")
        args = ["stickers", "move", target]
        if after is not None:
            args += ["--after", after]
        elif first:
            args.append("--first")
        else:
            args.append("--last")
        return _sticker_job(args, body, driver)
    if action == "sync":
        scope = _string(body.get("scope"), "scope", max_len=16) or "all"
        if scope not in ("saved", "added", "all"):
            raise SocialActionError("invalid", "scope 只能是 saved、added 或 all")
        args = ["stickers", "sync", "--scope", scope]
        return _sticker_job(args, body, driver, timeout=120)
    if action == "download":
        sticker_id = _ident(_value(body, "id", "stickerId"))
        shown = driver._run_json(["stickers", "show", sticker_id], timeout=30)[0]
        original = shown.get("original") if isinstance(shown, dict) else None
        mime = ""
        if isinstance(original, dict):
            mime = _string(original.get("contentType"), "contentType", max_len=64).split(";", 1)[0].strip()
            if not mime:
                filename = _string(original.get("filename"), "filename", max_len=512)
                extension = os.path.splitext(filename)[1].lower().lstrip(".")
                mime = {
                    "gif": "image/gif", "png": "image/png", "jpg": "image/jpeg",
                    "jpeg": "image/jpeg", "webp": "image/webp", "wxgf": "image/x-wxgf",
                }.get(extension, "")
        if not mime and isinstance(shown, dict):
            mime = _string(shown.get("contentType"), "contentType", max_len=64).split(";", 1)[0].strip()
        extension = _MIME_EXTENSIONS.get(mime.lower())
        if not extension:
            raise SocialActionError("transient", "无法确定表情原始格式（contentType={}）".format(mime or "未知"))
        with tempfile.TemporaryDirectory(prefix="wx-bridge-sticker-download-") as tmp_dir:
            target = os.path.join(tmp_dir, "sticker.{}".format(extension))
            args = ["stickers", "download", sticker_id, "--output", target]
            if body.get("resume") is True:
                args.append("--resume")
            _idempotency(args, body)
            _job_options(args, body, default_wait=60)
            payload = driver._run_json(args, timeout=120)[0]
            result = _media_result(target, mime, "sticker.{}".format(extension))
            result["result"] = payload
            return result
    if action.startswith("packs-"):
        sub = action[len("packs-"):]
        if sub == "list":
            return driver._run_json(["stickers", "packs", "list"], timeout=30)[0]
        if sub == "browse":
            args = ["stickers", "packs", "browse"]
            cursor = _string(body.get("cursor"), "cursor", max_len=512)
            if cursor:
                args += ["--cursor", cursor]
            return driver._run_json(args, timeout=35)[0]
        if sub == "show":
            return driver._run_json(["stickers", "packs", "show", _ident(_value(body, "id", "packId"))], timeout=35)[0]
        if sub == "items":
            args = ["stickers", "packs", "items", _ident(_value(body, "id", "packId"))]
            language = _string(body.get("language"), "language", max_len=16)
            if language:
                if language.startswith("-") or not re.match(r"^[A-Za-z0-9_-]{2,16}$", language):
                    raise SocialActionError("invalid", "language 格式不合法")
                args += ["--language", language]
            return driver._run_json(args, timeout=35)[0]
        if sub in ("add", "remove"):
            pack_id = _ident(_value(body, "id", "packId"))
            args = ["stickers", "packs", sub, pack_id]
            return _sticker_job(args, body, driver, timeout=120)
        if sub == "download":
            pack_id = _ident(_value(body, "id", "packId"))
            with tempfile.TemporaryDirectory(prefix="wx-bridge-sticker-pack-") as tmp_root:
                target = os.path.join(tmp_root, "pack")
                args = ["stickers", "packs", "download", pack_id, "--output", target]
                if body.get("resume") is True:
                    args.append("--resume")
                _idempotency(args, body)
                _job_options(args, body, default_wait=60)
                payload = driver._run_json(args, timeout=180)[0]
                return {"files": _collect_directory(target), "result": payload}
        raise SocialActionError("unsupported", "stickers 不支持动作：{}".format(action))
    raise SocialActionError("unsupported", "stickers 不支持动作：{}".format(action))


# -------------------------------------------------------------------------- calls
def _calls(action: str, body: dict, driver) -> dict:
    if action == "status":
        return driver._run_json(["calls", "status"], timeout=25)[0]
    if action == "devices":
        return driver._run_json(["calls", "devices"], timeout=25, use_account=False)[0]
    raise SocialActionError(
        "unsupported",
        "calls 仅开放只读 status / devices；拨号、接听、监听、会议与通话会话需要持续的本地音频/视频设备与长连接，不属于一次性控制面动作",
    )


# --------------------------------------------------------------------- media jobs
def _media_jobs(action: str, body: dict, driver) -> dict:
    if action == "repair-writeback":
        args = ["media-jobs", "repair-writeback"]
        if _value(body, "limit") is not None:
            args += ["--limit", str(_integer(body.get("limit"), "limit", minimum=1, maximum=100))]
        _job_options(args, body)
        return driver._run_json(args, timeout=70)[0]
    if action not in ("get", "cancel", "retry"):
        raise SocialActionError("unsupported", "media-jobs 不支持动作：{}".format(action))
    job_id = _ident(_value(body, "id", "jobId"), "id")
    args = ["media-jobs", action, job_id]
    if action == "retry" and body.get("reuseCompletedUpload") is True:
        args.append("--reuse-completed-upload")
    return driver._run_json(args, timeout=60)[0]


# ------------------------------------------------------------- account-operations
def _account_operations(action: str, body: dict, driver) -> dict:
    if action not in ("get", "cancel"):
        raise SocialActionError("unsupported", "account-operations 不支持动作：{}".format(action))
    op_id = _ident(_value(body, "id", "operationId"), "id")
    return driver._run_json(["account-operations", action, op_id], timeout=45)[0]


HANDLERS = {
    "me": _me,
    "favorites": _favorites,
    "transfers": _transfers,
    "miniprogram": _miniprogram,
    "messages": _messages,
    "chats": _chats,
    "stickers": _stickers,
    "calls": _calls,
    "media-jobs": _media_jobs,
    "account-operations": _account_operations,
}

READ_ACTIONS = {
    "me": ("get", "qr", "avatar-get", "cover-get"),
    "favorites": ("list", "get", "tags", "article", "media", "download"),
    "transfers": ("list",),
    "miniprogram": ("info", "fetch"),
    "messages": ("transcribe", "article", "reminders", "download", "sync", "sends-get", "send-status", "sends-lookup", "red-packet-show", "downloads-get", "downloads-save", "voice-get"),
    "chats": ("list", "find"),
    "stickers": ("list", "show", "download", "packs-list", "packs-browse", "packs-show", "packs-items", "packs-download"),
    "calls": ("status", "devices"),
    "media-jobs": ("get",),
    "account-operations": ("get",),
}


def capabilities() -> dict:
    return {
        "domains": {domain: list(actions) for domain, actions in READ_ACTIONS.items()},
        "writes": {
            "me": ["set", "qr-reset", "avatar-set", "cover-set"],
            "favorites": ["add-text", "add-message", "add-note", "edit-note", "remove", "star", "set-tags", "tags-rename", "tags-remove"],
            "messages": ["translate", "reminder-add", "reminder-remove", "download-detach", "downloads-cancel", "sends-cancel", "red-packet-open", "transfer-accept", "transfer-refuse", "voice-cancel", "voice-retry"],
            "chats": ["typing", "fold", "unfold"],
            "stickers": ["prepare", "add", "remove", "move", "sync", "packs-add", "packs-remove"],
            "media-jobs": ["cancel", "retry", "repair-writeback"],
            "account-operations": ["cancel"],
        },
    }


def execute_native(driver, domain: str, action: str, body: dict) -> dict:
    handler = HANDLERS.get(domain)
    if handler is None:
        raise SocialActionError("unsupported", "未知原生协议域：{}".format(domain))
    if not isinstance(body, dict):
        raise SocialActionError("invalid", "payload 必须是对象")
    clean_action = str(action or "")
    result = handler(clean_action, body, driver)
    if not isinstance(result, dict) or clean_action in READ_ACTIONS.get(domain, ()):
        return result
    state = str(result.get("state") or "").strip().lower()
    outcome = str(result.get("outcome") or "").strip().lower()
    if not outcome:
        favorite = result.get("favorite")
        if isinstance(favorite, dict):
            outcome = str(favorite.get("outcome") or "").strip().lower()
    if state in ("needs_review", "partial") or outcome in ("unknown", "unconfirmed", "partial"):
        op_id = str(result.get("id") or result.get("operationId") or "").strip()
        message = "wx 操作结果未知或仅部分完成，请先核对原生内核状态（state={} outcome={}）".format(
            state or "未知", outcome or "未知",
        )
        if op_id:
            message += "（operationId: {}）".format(op_id[:120])
        raise SocialActionError("outcome_unknown", message)
    if state == "refused" or outcome == "refused":
        message = str(result.get("refusal") or result.get("errorMessage") or "wx 操作被拒绝（outcome=refused）")
        raise SocialActionError("refused", message[:800])
    return result
