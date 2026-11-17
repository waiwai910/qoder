"""
胖墩儿 AI 智能体 — 紧急联络模拟模块
当接入真实电话/短信服务商时，替换此模块即可。
"""
import time
import random
from datetime import datetime


def mock_make_call(phone_number: str, user_name: str, trigger_word: str) -> dict:
    """模拟外拨紧急电话。

    Args:
        phone_number: 紧急联系人手机号
        user_name: 老人称呼
        trigger_word: 触发词

    Returns:
        {"success": True, "method": "call", "call_id": "mock-xxx"}
    """
    call_id = f"mock-call-{int(time.time() * 1000)}-{random.randint(0, 9999)}"
    now = datetime.now().strftime("%H:%M:%S")

    print(f"\n{'='*60}")
    print(f"  【模拟】正在呼叫紧急联系人")
    print(f"  {'─'*40}")
    print(f"  时间：{now}")
    print(f"  方式：语音电话")
    print(f"  号码：{phone_number}")
    print(f"  老人：{user_name}")
    print(f"  触发词：{trigger_word}")
    print(f"  接通后播放：胖墩儿紧急提醒，您的家人发出了危险求救信号，请尽快查看或联系。")
    print(f"  通话ID：{call_id}")
    print(f"{'='*60}\n")

    return {"success": True, "method": "call", "call_id": call_id}


def mock_send_sms(phone_number: str, user_name: str, trigger_word: str) -> dict:
    """模拟发送紧急短信。

    Args:
        phone_number: 紧急联系人手机号
        user_name: 老人称呼
        trigger_word: 触发词

    Returns:
        {"success": True, "method": "sms", "sms_id": "mock-xxx"}
    """
    sms_id = f"mock-sms-{int(time.time() * 1000)}-{random.randint(0, 9999)}"
    now = datetime.now().strftime("%H:%M:%S")

    print(f"\n{'='*60}")
    print(f"  【模拟】正在发送紧急短信")
    print(f"  {'─'*40}")
    print(f"  时间：{now}")
    print(f"  方式：短信")
    print(f"  号码：{phone_number}")
    print(f"  老人：{user_name}")
    print(f"  触发词：{trigger_word}")
    print(f"  短信内容：胖墩儿紧急提醒：{user_name}发出了危险求救（触发词：{trigger_word}），请尽快查看或联系。")
    print(f"  短信ID：{sms_id}")
    print(f"{'='*60}\n")

    return {"success": True, "method": "sms", "sms_id": sms_id}
