"""
胖墩儿 AI 智能体 — 情绪识别模块
基于关键词匹配 + 规则，覆盖老年人口语化表达
"""

# 情绪关键词库（轻度/中度/重度）
EMOTION_KEYWORDS = {
    "轻度": [
        "没劲", "无聊", "闷得慌", "没意思", "没精神",
        "不想动", "不太开心", "有点烦", "没胃口",
        "睡不着", "老忘事", "不中用", "没人说话",
    ],
    "中度": [
        "孤独", "难受", "没人管", "心烦", "太累了",
        "伤心", "难过", "害怕", "担心", "想哭",
        "心里堵", "没人理", "不想要了", "活够了",
    ],
    "重度": [
        "活着没意思", "不想活了", "死了算了", "活不下去",
        "活着干啥", "没盼头", "太遭罪", "熬不住",
        "撑不下去了", "真的累了",
    ],
}

# 情绪安抚策略
SOOTHE_PROMPTS = {
    "轻度": "（用户表达了轻微负面情绪，请在回应中多加入一点共情和关心，语气更温和些）",
    "中度": "（用户表达了明显的负面情绪，请以安抚为主，多倾听、少提问，表达理解和陪伴，不要说教）",
    "重度": "（用户表达了严重负面情绪，请立刻表达深切关心和陪伴，传递'我在这里陪着你'的温暖，不说任何大道理。建议老人跟身边人或儿女聊聊）",
}


def detect_emotion(text: str) -> dict:
    """
    检测文本中的情绪关键词，返回情绪分析结果。

    返回格式:
    {
        "level": "normal" | "轻度" | "中度" | "重度",
        "keywords": ["匹配到的关键词列表"],
        "soothe_prompt": "安抚提示词（非normal时有值）",
        "has_emotion": True/False
    }
    """
    matched = set()
    detected_level = "normal"

    for level in ["重度", "中度", "轻度"]:
        for kw in EMOTION_KEYWORDS[level]:
            if kw in text:
                matched.add(kw)

    if not matched:
        return {
            "level": "normal",
            "keywords": [],
            "soothe_prompt": "",
            "has_emotion": False,
        }

    # 取最高严重等级
    for level in ["重度", "中度", "轻度"]:
        level_kws = set(EMOTION_KEYWORDS[level])
        if matched & level_kws:
            detected_level = level
            break

    # 找出实际匹配到的属于最高等级的关键词
    result_keywords = [kw for kw in matched if kw in EMOTION_KEYWORDS[detected_level]]

    return {
        "level": detected_level,
        "keywords": result_keywords,
        "soothe_prompt": SOOTHE_PROMPTS.get(detected_level, ""),
        "has_emotion": True,
    }
