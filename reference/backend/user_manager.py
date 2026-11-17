"""
胖墩儿 AI 智能体 — 多用户档案管理
"""
import database as db


def login_or_register(username: str, nickname: str = "") -> dict:
    """
    登录：用户名存在则返回用户档案，不存在则自动注册。

    返回格式:
    {
        "user": {...},
        "is_new": True/False,
        "need_emergency_setup": True/False
    }
    """
    user = db.get_user_by_username(username)
    is_new = False

    if user is None:
        display_name = nickname or username
        user_id = db.create_user(username, nickname=display_name)
        if user_id is None:
            return {"error": "用户名创建失败，请换个名字试试"}
        user = db.get_user_by_id(user_id)
        is_new = True

    need_setup = not user.get("emergency_contact_name") or not user.get("emergency_contact_phone")

    return {
        "user": user,
        "is_new": is_new,
        "need_emergency_setup": need_setup,
    }


def get_user_profile(username: str) -> dict:
    """获取用户完整档案"""
    user = db.get_user_by_username(username)
    if not user:
        return {"error": "用户不存在"}

    history = db.get_conversation_history(user["id"], limit=50)
    emotion_logs = db.get_emotion_logs(user["id"], limit=10)
    emergency_logs = db.get_emergency_logs(user["id"], limit=5)

    return {
        "user": user,
        "recent_history": history,
        "recent_emotions": emotion_logs,
        "recent_emergencies": emergency_logs,
    }


def update_emergency_contact(username: str, name: str, phone: str) -> dict:
    """更新紧急联系人"""
    user = db.get_user_by_username(username)
    if not user:
        return {"error": "用户不存在"}

    db.update_user(user["id"], emergency_contact_name=name, emergency_contact_phone=phone)
    return {"success": True}


def update_user_profile(
    username: str,
    nickname: str = "",
    age_group: str = "",
    city: str = "",
    font_size: int | None = None,
) -> dict:
    """更新首次使用资料；不会改变用户身份标识。"""
    user = db.get_user_by_username(username)
    if not user:
        return {"error": "用户不存在"}

    kwargs = {
        "nickname": nickname.strip() or user.get("nickname", ""),
        "age_group": age_group.strip(),
        "city": city.strip(),
    }
    if font_size is not None:
        kwargs["font_size"] = max(18, min(40, font_size))
    db.update_user(user["id"], **kwargs)
    return {"success": True, "user": db.get_user_by_id(user["id"])}


def update_emergency_contacts(
    username: str,
    contact_1: dict,
    contact_2: dict | None = None,
) -> dict:
    """原子保存两位联系人；联系人 1 必填，联系人 2 可选。"""
    user = db.get_user_by_username(username)
    if not user:
        return {"error": "用户不存在"}

    contact_2 = contact_2 or {}
    db.update_user(
        user["id"],
        emergency_contact_name=contact_1.get("name", "").strip(),
        emergency_contact_relation=contact_1.get("relation", "").strip(),
        emergency_contact_phone=contact_1.get("phone", "").strip(),
        emergency_contact_2_name=contact_2.get("name", "").strip(),
        emergency_contact_2_relation=contact_2.get("relation", "").strip(),
        emergency_contact_2_phone=contact_2.get("phone", "").strip(),
    )
    return {"success": True, "user": db.get_user_by_id(user["id"])}


def update_user_settings(username: str, font_size: int = None, volume: float = None) -> dict:
    """更新用户偏好设置"""
    user = db.get_user_by_username(username)
    if not user:
        return {"error": "用户不存在"}

    kwargs = {}
    if font_size is not None:
        kwargs["font_size"] = max(18, min(40, font_size))
    if volume is not None:
        kwargs["volume"] = max(0.1, min(1.5, volume))

    if kwargs:
        db.update_user(user["id"], **kwargs)

    return {"success": True}


def find_user_by_voice_name(text: str) -> dict | None:
    """
    从语音识别文本中尝试匹配用户名。
    支持「我是xxx」「我叫xxx」「xxx登录」等句式。
    """
    import re
    candidates = db.list_users()
    if not candidates:
        return None

    # 尝试提取名字
    patterns = [
        r"我是(.+?)(?:登录|$)",
        r"我叫(.+?)(?:登录|$)",
        r"(.+?)登录",
    ]
    extracted = text
    for pat in patterns:
        m = re.search(pat, text)
        if m:
            extracted = m.group(1).strip()
            break

    # 精确匹配
    for c in candidates:
        if c["username"] == extracted or c.get("nickname") == extracted:
            return c

    # 模糊匹配
    for c in candidates:
        if extracted in c["username"] or (c.get("nickname") and extracted in c["nickname"]):
            return c

    return None
