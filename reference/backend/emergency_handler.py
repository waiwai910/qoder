"""
胖墩儿 AI 智能体 — 紧急呼救处理模块（最高优先级）
检测触发词 → 日志记录 → 安抚话术 → 外拨电话/短信（当前为模拟）
"""
import logging
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor

from mock_emergency_call import mock_make_call, mock_send_sms

logger = logging.getLogger("pangduner.emergency")

# 专用线程池，外拨通知不阻塞主服务
_notify_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="emergency")

EMERGENCY_KEYWORDS = [
    "救命", "来人", "来人啊", "快人来",
    "摔倒了", "摔倒", "跌倒了", "跌倒", "摔了",
    "不行了", "出事了", "不好了",
    "头晕", "有点晕", "晕得", "晕过去了",
    "难受得要命", "喘不上气", "透不过气",
    "动不了", "起不来", "站不起来",
    "流血", "受伤", "好疼", "疼死了",
]

EMERGENCY_GROUP_MAP = {
    "摔倒类": ["摔倒了", "摔倒", "跌倒了", "跌倒", "摔了", "起不来", "站不起来", "动不了"],
    "呼救类": ["救命", "来人", "来人啊", "快来人", "出事了", "不好了", "不行了"],
    "身体不适类": ["头晕", "有点晕", "晕得", "晕过去了", "难受得要命", "喘不上气", "透不过气", "流血", "受伤", "好疼", "疼死了"],
}


def detect_emergency(text: str) -> dict:
    """检测文本中是否包含紧急关键词。"""
    for kw in EMERGENCY_KEYWORDS:
        if kw in text:
            for cat, kws in EMERGENCY_GROUP_MAP.items():
                if kw in kws:
                    return {"is_emergency": True, "trigger_word": kw, "category": cat}
            return {"is_emergency": True, "trigger_word": kw, "category": "未知"}
    return {"is_emergency": False, "trigger_word": "", "category": ""}


def handle_emergency(user: dict, user_input: str, emergency: dict) -> dict:
    """紧急事件全流程处理。

    1. 生成安抚话术 + 屏幕红色警报（总是成功）
    2. 异步触发模拟电话 + 短信通知（不阻塞主服务）

    Returns:
        response dict
    """
    user_name = user.get("nickname") or user.get("username", "老人家")
    contact_name = user.get("emergency_contact_name", "")
    contact_phone = user.get("emergency_contact_phone", "")

    e_resp = _build_response(user_name, contact_name, contact_phone)

    if contact_phone:
        # 异步通知（当前为模拟，接入真实服务时替换 mock 模块即可）
        _notify_executor.submit(
            _trigger_emergency_notification,
            contact_phone,
            user_name,
            emergency.get("trigger_word", ""),
        )
        e_resp["call_status"] = "mock_calling"
        e_resp["sms_status"] = "mock_sending"
    else:
        logger.warning("用户未设置紧急联系人电话，仅屏幕提示")
        e_resp["call_status"] = "no_contact"
        e_resp["sms_status"] = "no_contact"

    return {
        "reply": e_resp["message"],
        "emotion": {
            "level": "emergency",
            "keywords": [emergency.get("trigger_word", "")],
            "has_emotion": True,
        },
        "emergency": e_resp,
        "is_emergency": True,
    }


def _build_response(user_name: str, contact_name: str, contact_phone: str) -> dict:
    """生成应急响应数据包（屏幕红色警报 + 语音播报）。"""
    contact_info = ""
    if contact_name and contact_phone:
        contact_info = f"你的紧急联系人是{contact_name}，电话是{contact_phone}。"
    elif contact_phone:
        contact_info = f"你的紧急联系电话是{contact_phone}。"

    message = (
        f"{user_name}，别着急，胖墩儿在这儿陪着你呢。"
        f"{contact_info} 你先慢慢坐下来，深呼吸，我帮你记下来了。"
    )
    alert = (
        f"⚠️  紧急提醒 ⚠️\n\n"
        f"请立即联系紧急联系人！\n\n"
        f"{contact_name}\n电话：{contact_phone}"
    )
    voice_text = (
        f"紧急提醒！{user_name}说了紧急的话。"
        f"紧急联系人是{contact_name}，电话是{contact_phone}。请立即联系！"
    )

    return {
        "message": message,
        "alert": alert,
        "contact_name": contact_name,
        "contact_phone": contact_phone,
        "voice_text": voice_text,
        "call_status": "disabled",
        "sms_status": "disabled",
        "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }


def _trigger_emergency_notification(phone_number: str, user_name: str, trigger_word: str):
    """触发紧急通知（当前为模拟电话 + 模拟短信）。

    在线程池中运行，不阻塞主服务。
    接入真实服务时，替换 mock_make_call / mock_send_sms 即可。
    """
    logger.info("开始模拟紧急通知 — 电话: %s, 老人: %s, 触发词: %s",
                phone_number, user_name, trigger_word)

    try:
        mock_make_call(phone_number, user_name, trigger_word)
    except Exception as e:
        logger.error("模拟电话异常: %s", e)

    try:
        mock_send_sms(phone_number, user_name, trigger_word)
    except Exception as e:
        logger.error("模拟短信异常: %s", e)
