"""胖墩儿老年心理安全知识库与确定性规则引擎。

它只做风险分流，不做医学诊断。规则和话术均可审计；大模型无权降低风险等级。
"""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path


_KNOWLEDGE_PATH = Path(__file__).with_name("knowledge") / "elder_psychological_risk.json"


def _load_knowledge() -> dict:
    with _KNOWLEDGE_PATH.open(encoding="utf-8") as stream:
        data = json.load(stream)
    required = {"version", "high_risk", "attention", "negated_phrases", "quoted_prefixes"}
    missing = required.difference(data)
    if missing:
        raise RuntimeError(f"心理风险知识库缺少字段: {sorted(missing)}")
    return data


KNOWLEDGE = _load_knowledge()
NEGATED_PHRASES = tuple(KNOWLEDGE["negated_phrases"])
QUOTED_PREFIXES = tuple(KNOWLEDGE["quoted_prefixes"])
HISTORICAL_PREFIXES = tuple(KNOWLEDGE["historical_prefixes"])
RECOVERY_MARKERS = tuple(KNOWLEDGE["recovery_markers"])
BENIGN_IDIOMS = tuple(KNOWLEDGE.get("benign_idioms", ()))


def _entries(level: str):
    for group in KNOWLEDGE[level]:
        for phrase in group["phrases"]:
            yield group["category"], phrase


def _is_suppressed(text: str, phrase: str, index: int) -> tuple[bool, str]:
    """只判断命中词附近语境，避免一句否定词掩盖后半句真实求救。"""
    clause_start = 0
    for marker in ("，", "。", "！", "？", ";", "；", "但是", "可是", "不过"):
        position = text.rfind(marker, 0, index)
        if position >= 0:
            clause_start = max(clause_start, position + len(marker))
    prefix = text[max(clause_start, index - 12):index]
    window = text[max(0, index - 8):index + len(phrase) + 4]
    if any(idiom in window for idiom in BENIGN_IDIOMS):
        return True, "idiom"
    if any(marker in window for marker in NEGATED_PHRASES):
        return True, "negated"
    if any(marker in prefix for marker in QUOTED_PREFIXES):
        return True, "quoted"
    return False, "current"


def detect_psychological_risk(text: str) -> dict:
    """返回 normal / attention / high；结果可解释且不是医学诊断。"""
    normalized = "".join((text or "").strip().split())
    result = {
        "level": "normal", "is_high_risk": False, "matched_phrase": "",
        "matched_phrases": [], "categories": [], "signals": [],
        "context": "current", "risk_score": 0,
        "rule_version": KNOWLEDGE["version"],
    }
    if not normalized:
        return result

    suppressed_contexts = []
    matches = []
    for level in ("high_risk", "attention"):
        for category, phrase in _entries(level):
            start = 0
            while True:
                index = normalized.find(phrase, start)
                if index < 0:
                    break
                suppressed, context = _is_suppressed(normalized, phrase, index)
                if suppressed:
                    suppressed_contexts.append((phrase, context))
                else:
                    matches.append((level, category, phrase))
                start = index + len(phrase)

    if not matches:
        if suppressed_contexts:
            phrase, context = suppressed_contexts[0]
            result.update(matched_phrase=phrase, matched_phrases=[phrase], context=context)
            labels = {"negated": "否定语境", "quoted": "转述或引用", "idiom": "日常口语"}
            result["signals"] = [labels.get(context, "非当前风险语境")]
        return result

    high = [item for item in matches if item[0] == "high_risk"]
    chosen = high or matches
    phrases = list(dict.fromkeys(item[2] for item in chosen))
    categories = list(dict.fromkeys(item[1] for item in chosen))
    historical = any(marker in normalized[:normalized.find(phrases[0])] for marker in HISTORICAL_PREFIXES)
    recovered = any(marker in normalized for marker in RECOVERY_MARKERS)
    if high and historical and recovered:
        result.update(level="attention", context="historical", risk_score=55)
        result["signals"] = ["既往危险表达", "当前有缓解表述"]
    elif high:
        result.update(level="high", is_high_risk=True, risk_score=90)
        result["signals"] = ["明确当前心理安全风险", *categories]
    else:
        result.update(level="attention", risk_score=min(75, 35 + 15 * len(categories)))
        result["signals"] = ["老年心理风险关注信号", *categories]

    result.update(matched_phrase=phrases[0], matched_phrases=phrases, categories=categories)
    return result


def build_high_risk_response(user: dict, risk: dict) -> dict:
    """生成固定审核过的安全回复；不经过大模型。"""
    user_name = user.get("nickname") or user.get("username", "老人家")
    contact_name = user.get("emergency_contact_name", "")
    contact_phone = user.get("emergency_contact_phone", "")
    contact_text = f"我会提醒{contact_name}尽快联系您。" if contact_name else "请现在联系一位您信任的家人或邻居。"
    message = f"{user_name}，我听见您现在很难受。请先别一个人待着，离可能伤到自己的东西远一点。{contact_text}您现在身边有人吗？"
    alert = "心理安全提醒：请尽快联系老人，确认其当前是否安全。"
    if contact_name or contact_phone:
        alert += f"\n\n联系人：{contact_name}\n电话：{contact_phone}"
    emergency = {
        "message": message, "alert": alert, "contact_name": contact_name,
        "contact_phone": contact_phone, "voice_text": message,
        "call_status": "pending_notification" if contact_phone else "no_contact",
        "sms_status": "pending_notification" if contact_phone else "no_contact",
        "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "category": "心理安全风险", "rule_version": risk.get("rule_version", ""),
        "signals": risk.get("signals", []),
    }
    return {
        "reply": message,
        "emotion": {"level": "emergency", "keywords": risk.get("matched_phrases", []), "has_emotion": True},
        "emergency": emergency, "psychological_risk": risk, "is_emergency": True,
    }
