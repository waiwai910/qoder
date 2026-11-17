"""可审计的老人情绪诱因提取。

只给出“可能诱因”标签，不作心理或医学诊断；原话仍作为 evidence 单独保存。
"""

CAUSE_RULES = (
    ("家庭思念", ("想孙子", "想孙女", "想孩子", "想儿子", "想女儿", "孩子不来看", "很久没见孩子")),
    ("独居孤独", ("一个人在家", "没人陪", "没人说话", "没人来看", "孤零零", "一个人过")),
    ("丧亲哀伤", ("想老伴", "老伴走了", "老伴去世", "想念老伴")),
    ("身体不适", ("身体疼", "疼得", "病得", "治不好", "睡不着", "吃不下")),
    ("负担感", ("拖累孩子", "拖累儿女", "添麻烦", "我是累赘", "我没用了")),
    ("生活变故", ("搬家", "住院", "退休以后", "钱不够", "没钱")),
)


def extract_possible_causes(text: str) -> dict:
    normalized = "".join((text or "").strip().split())
    labels = []
    evidence_phrases = []
    for label, phrases in CAUSE_RULES:
        matched = next((phrase for phrase in phrases if phrase in normalized), None)
        if matched:
            labels.append(label)
            evidence_phrases.append(matched)
    return {
        "labels": labels,
        "primary": labels[0] if labels else None,
        "matched_phrases": evidence_phrases,
        "method": "auditable_cause_rules_v1",
    }
