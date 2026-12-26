# -*- coding: utf-8 -*-
"""wx-bridge 原生内核扩展协议域适配：个人资料/收藏/转账/小程序/账户操作。

所有 argv 均由显式 action 白名单构造，绝不接受任意 CLI 透传。读/写分离，
写操作的结果未知由核心 social_actions 审计与幂等保护，本模块不做自动重试。
"""

from __future__ import annotations

import os
import re
import tempfile

from social import SocialActionError, _detect_content_type, _media_result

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
    if action != "info":
        raise SocialActionError("unsupported", "miniprogram 目前只开放只读 info；下载包/解包不通过 HTTP 控制面返回")
    app_id = _string(_value(body, "appId", "id"), "appId", required=True, max_len=18)
    if not APP_ID_RE.match(app_id):
        raise SocialActionError("invalid", "appId 必须是 wx 加 16 位小写十六进制")
    return driver._run_json(["miniprogram", "info", app_id], timeout=45)[0]


# ----------------------------------------------------------------------- messages
def _messages(action: str, body: dict, driver) -> dict:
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
    "account-operations": _account_operations,
}

READ_ACTIONS = {
    "me": ("get", "qr"),
    "favorites": ("list", "get", "tags", "article", "media"),
    "transfers": ("list",),
    "miniprogram": ("info",),
    "messages": ("transcribe", "translate", "article", "reminders"),
    "account-operations": ("get",),
}


def capabilities() -> dict:
    return {
        "domains": {domain: list(actions) for domain, actions in READ_ACTIONS.items()},
        "writes": {
            "me": ["set", "qr-reset"],
            "favorites": ["add-text", "add-message", "remove", "star", "set-tags", "tags-rename", "tags-remove"],
            "messages": ["translate", "reminder-add", "reminder-remove"],
            "account-operations": ["cancel"],
        },
    }


def execute_native(driver, domain: str, action: str, body: dict) -> dict:
    handler = HANDLERS.get(domain)
    if handler is None:
        raise SocialActionError("unsupported", "未知原生协议域：{}".format(domain))
    if not isinstance(body, dict):
        raise SocialActionError("invalid", "payload 必须是对象")
    return handler(str(action or ""), body, driver)
