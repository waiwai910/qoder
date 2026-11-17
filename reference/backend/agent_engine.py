"""
胖墩儿 AI 智能体 — 核心引擎
对话管理 + LLM调用 + 上下文编排 + 情绪整合 + 知识检索
"""
import json
import logging
import os
import re
import time
import uuid
from openai import OpenAI
from config import (
    LLM_BASE_URL, LLM_API_KEY, LLM_MODEL,
    LLM_MAX_TOKENS, LLM_TEMPERATURE, LLM_TIMEOUT_SECONDS,
    PANGDUNER_SYSTEM_PROMPT, MAX_CONTEXT_MESSAGES,
    WEATHER_API_KEY, WEATHER_API_HOST, WEATHER_CITY_ID,
    AMAP_WEATHER_KEY, AMAP_WEATHER_CITY,
)
import database as db
from emotion_detector import detect_emotion
from emergency_handler import detect_emergency, handle_emergency
from psychological_risk import build_high_risk_response, detect_psychological_risk
from shadow_risk_model import predict_shadow_risk
from weather_service import detect_query_type, get_weather_context
from analytics_client import push_emotion_event, push_incident


logger = logging.getLogger("pangduner.agent")


_SHORT_REPLY_INSTRUCTION = (
    "请直接、完整地回答老人当前的问题。使用自然口语，不使用 Markdown 标题或加粗符号；"
    "控制在 250 个汉字以内，最多列 3 点。缺少年龄、爱好等关键信息时先问一个简短问题，"
    "不要擅自推测。"
)


def _looks_incomplete(reply: str) -> bool:
    """识别即使非空也明显没有生成完的回复，避免污染历史记录。"""
    text = reply.rstrip()
    if not text:
        return True
    if re.search(r"(?:\*\*|__|```|[-*+]\s*)$", text):
        return True
    if text.endswith(("：", ":", "，", ",", "、", "；", ";", "（", "(", "【", "[")):
        return True
    if text.count("**") % 2 or text.count("```") % 2:
        return True
    return False


def _call_llm(messages: list[dict], request_id: str, purpose: str = "chat") -> str:
    """调用模型并校验完成状态；截断或残缺时只重试一次。"""
    client = OpenAI(base_url=LLM_BASE_URL, api_key=LLM_API_KEY, timeout=LLM_TIMEOUT_SECONDS)
    last_reason = "unknown"
    started = time.monotonic()
    for attempt in range(1, 3):
        attempt_messages = list(messages)
        if attempt == 2:
            attempt_messages.insert(-1, {
                "role": "system",
                "content": "上一次回复不完整。请重新从头回答，不要续写残句。" + _SHORT_REPLY_INSTRUCTION,
            })
        response = client.chat.completions.create(
            model=LLM_MODEL,
            messages=attempt_messages,
            max_tokens=LLM_MAX_TOKENS,
            temperature=LLM_TEMPERATURE,
        )
        choice = response.choices[0]
        reply = (choice.message.content or "").strip()
        finish_reason = getattr(choice, "finish_reason", None) or "unknown"
        usage = getattr(response, "usage", None)
        completion_tokens = getattr(usage, "completion_tokens", None)
        incomplete = finish_reason != "stop" or _looks_incomplete(reply)
        logger.info(
            "llm_request request_id=%s purpose=%s attempt=%s finish_reason=%s "
            "completion_tokens=%s response_chars=%s elapsed_ms=%s incomplete=%s",
            request_id, purpose, attempt, finish_reason, completion_tokens,
            len(reply), int((time.monotonic() - started) * 1000), incomplete,
        )
        if reply and not incomplete:
            return reply
        last_reason = finish_reason
    raise ValueError(f"模型连续返回不完整回复（finish_reason={last_reason}）")


# ============================================================
# 知识检索模块 — 按需从领域 JSON 中检索相关问答
# ============================================================

_DATASET_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "dataset")

# 子目录列表：加载知识库时会递归扫描这些目录（当前根目录文件已全覆盖，留空备用）
_DATASET_SUBDIRS: list[str] = []

# 非标准文件名映射：领域名 → 文件相对路径（用于文件名不匹配 {category}.json 的情况）
_CATEGORY_FILE_MAP = {
    "兴趣爱好": "老年人兴趣爱好_钓鱼与养花微调数据集/07_RAG兴趣知识库/老年人钓鱼与养花_RAG知识库.json",
    "养生健康": "老年人养生健康知识微调数据集/08_RAG健康知识库/老年人养生健康_RAG知识库_240条.json",
    "健康之路": "老年人健康之路_全量训练与RAG扩展数据集/05_RAG知识库/RAG_细粒度切分_3463条.json",
}

# 领域 → 触发关键词（命中任一关键词 → 检索该领域文件）
_CATEGORY_TRIGGERS = {
    "心血管健康": [
        "血压", "高血压", "血管", "心脏", "心梗", "心衰", "中风", "脑梗", "脑出血",
        "血脂", "胆固醇", "甘油三酯", "斑块", "动脉", "冠心病", "瓣膜", "血栓",
        "胸闷", "心悸", "降压药", "他汀", "阿司匹林", "起搏器",
    ],
    "癌症防治": [
        "癌", "肿瘤", "肺结节", "化疗", "放疗", "靶向", "活检",
        "乳腺", "食管", "胃镜", "肠镜", "肝癌", "肺癌", "膀胱", "前列腺",
        "PSA", "肿瘤标志物", "基因检测", "转移", "复发",
    ],
    "中医与饮食养生": [
        "中医", "中药", "上火", "体虚", "补肾", "养肝", "健脾", "养心", "润肺",
        "茶饮", "食疗", "穴位", "按摩", "经络", "针灸",
        "枸杞", "菊花", "姜", "陈皮", "山药", "黄芪", "当归", "党参",
        "养生", "调理", "进补", "清火", "祛湿", "泡脚", "药膳",
        "春天", "夏天", "秋天", "冬天", "换季", "时令", "清明",
        "醋", "藿香", "正气水", "丹参", "中成药",
        "睡眠", "失眠", "睡不着", "入睡", "醒了", "多梦",
    ],
    "老年常见病": [
        "关节", "膝盖", "骨", "骨质疏松", "骨折", "腰疼", "腿疼",
        "痴呆", "记性", "忘事", "阿尔茨海默", "认知",
        "耳鸣", "眼睛", "视力", "白内障", "老花", "干眼",
        "结核", "低烧", "盗汗",
        "头痛", "偏头痛", "眩晕", "颈椎",
        "带状疱疹", "淋巴", "免疫力", "抵抗力",
        "老年人", "肌少", "老年科",
        "骨科", "关节",
    ],
    "京剧": [
        "戏", "京剧", "戏曲", "唱戏", "听戏", "看戏", "戏班",
        "梅兰芳", "程砚秋", "孟小冬", "马连良", "谭富英", "荀慧生", "尚小云",
        "生旦净末丑", "青衣", "老生", "花脸", "票友", "京胡", "锣鼓",
        "红灯记", "沙家浜", "智取", "样板戏", "贵妃醉酒", "霸王别姬",
        "昆曲", "梨园", "堂会",
    ],
    # ── 以下为 2026-08-05 新增领域 ──
    "养生健康": [
        # 安全用药
        "吃药", "药方", "说明书", "副作用", "处方", "停药", "药量",
        "忘吃药", "吃错药", "过期药", "胶囊", "药片", "药水", "药膏",
        "医嘱", "遵医嘱", "换药", "配药", "拿药",
        # 家庭药箱
        "药箱", "备药", "存药", "药品储存", "急救箱",
        # 用药误区
        "保健品", "偏方", "秘方", "假药", "祖传",
        # 糖尿病
        "血糖", "糖尿病", "胰岛素", "控糖", "低血糖", "降糖",
        "糖化", "测血糖", "打胰岛素", "糖友",
        # 健康沟通
        "不舒服", "看病", "挂号", "体检", "复查",
    ],
    "兴趣爱好": [
        # 钓鱼
        "钓鱼", "鱼竿", "鱼线", "鱼漂", "浮漂", "鱼饵", "打窝",
        "钓竿", "抄网", "调漂", "抛竿", "海钓", "手竿",
        # 养花
        "养花", "花盆", "土壤", "换盆", "浇水", "施肥", "绿植",
        "盆栽", "兰花", "月季", "多肉", "君子兰", "种花", "花土",
    ],
    "健康之路": [
        # 饮食营养
        "营养", "蛋白质", "维生素", "补钙", "钙片", "肉类", "蔬菜",
        "水果", "吃素", "粗粮", "膳食", "清淡", "食谱",
        # 日常保健
        "运动", "锻炼", "散步", "走路", "步", "跑步", "太极", "广场舞",
        "健身", "活动", "久坐", "晒太阳", "戒烟", "戒酒", "喝酒",
        # 就医与风险
        "体检", "复查", "挂号", "看病", "急诊", "症状", "发烧",
        "咳嗽", "拉肚子", "便秘", "头晕", "乏力", "消瘦",
        # 养生 (与中医差异化：侧重日常行为而非中医理论)
        "养生", "食疗", "保健", "长寿", "延缓衰老", "衰老", "抗氧化",
    ],
}

# 缓存：避免每次请求都读文件
_knowledge_cache: dict[str, list[dict]] = {}


def _find_dataset_file(category: str) -> str | None:
    """在映射表、根目录和子目录中查找知识库 JSON 文件。"""
    # 1. 先查非标准文件名映射
    if category in _CATEGORY_FILE_MAP:
        mapped = os.path.join(_DATASET_DIR, _CATEGORY_FILE_MAP[category])
        if os.path.isfile(mapped):
            return mapped

    # 2. 查根目录
    root_path = os.path.join(_DATASET_DIR, f"{category}.json")
    if os.path.isfile(root_path):
        return root_path

    # 3. 查子目录
    for subdir in _DATASET_SUBDIRS:
        sub_path = os.path.join(_DATASET_DIR, subdir, f"{category}.json")
        if os.path.isfile(sub_path):
            return sub_path

    return None


def _clean_input(text: str) -> str:
    """去除原始输入中的标注前缀（如"原始口语：""材料：""老人讲到："），
    以及转录分隔符 '/'，使文本更适合做语义匹配。"""
    import re
    text = re.sub(r'^(原始口语|材料|老人讲到|老人说)[：:]\s*', '', text)
    text = text.replace(' / ', ' ').replace('/', ' ')
    return text.strip()


def _normalize_entry(entry: dict) -> dict | None:
    """检测单条数据的格式，统一转换为 {user, assistant}。

    支持的格式（按检测顺序）：
      - conversation: {conversation: [{user, assistant}]}
      - dialog_list 展开后的单条: {question, answer}
      - 任务/指令格式: {任务: {输入, 输出}} 或 {task: {input, output}}
      - 扁平指令格式: {instruction, input, output}
    无法识别时返回 None。
    """
    # Format 1: {conversation: [{user, assistant}]}（现有格式）
    if "conversation" in entry:
        conv = entry["conversation"]
        if isinstance(conv, list) and len(conv) > 0:
            return {
                "user": conv[0].get("user", ""),
                "assistant": conv[0].get("assistant", ""),
            }

    # Format 2: {question, answer}（dialog_list 展开后）
    if "question" in entry and "answer" in entry:
        return {"user": entry["question"], "assistant": entry["answer"]}

    # Format 3: {任务: {输入, 输出}} 或 {task: {input, output}}
    task = entry.get("任务") or entry.get("task")
    if isinstance(task, dict):
        user = task.get("输入") or task.get("input", "")
        assistant = task.get("输出") or task.get("output", "")
        if user and assistant:
            return {"user": _clean_input(user), "assistant": assistant}

    # Format 4: {instruction, input, output}（扁平指令格式）
    if "input" in entry and "output" in entry:
        return {"user": _clean_input(entry["input"]), "assistant": entry["output"]}

    # Format 5: {标题, 知识内容, 标签}（兴趣 RAG 知识库）
    if "标题" in entry and "知识内容" in entry:
        # 标题太短不利于 bigram 匹配，拼接标题+标签+知识内容前段增大匹配面
        title = entry["标题"]
        tags = " ".join(entry.get("标签", []))
        content_head = entry["知识内容"][:80]
        return {"user": f"{title} {tags} {content_head}", "assistant": entry["知识内容"]}

    # Format 6: {主题, 内容, 适用问题, 关键词}（养生健康 RAG 知识库）
    if "主题" in entry and "内容" in entry:
        # 用主题+适用问题+关键词+内容前段增大匹配面
        topic = entry["主题"]
        questions = " ".join(entry.get("适用问题", []))
        keywords = " ".join(entry.get("关键词", []))
        content_head = entry["内容"][:80]
        return {"user": f"{topic} {questions} {keywords} {content_head}", "assistant": entry["内容"]}

    # Format 7: {知识编号, 领域, 主题, 知识内容, 检索标签}（健康之路 RAG 细粒度库）
    if "知识内容" in entry and "检索标签" in entry:
        topic = entry.get("主题", "")
        tags = " ".join(entry.get("检索标签", []))
        content_head = entry["知识内容"][:80]
        return {"user": f"{topic} {tags} {content_head}", "assistant": entry["知识内容"]}

    return None


def _load_category(category: str) -> list[dict]:
    """加载一个领域 JSON，自动检测格式并统一为 [{user, assistant}, ...]，结果缓存。"""
    if category in _knowledge_cache:
        return _knowledge_cache[category]

    filepath = _find_dataset_file(category)
    if filepath is None:
        print(f"[胖墩儿] 知识库文件未找到: {category}")
        return []

    try:
        with open(filepath, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:
        print(f"[胖墩儿] 加载知识库失败 {category}: {e}")
        return []

    entries: list[dict] = []
    for item in data:
        # 如果顶层有 dialog_list，先展开（Format B: 京剧.json 等）
        if "dialog_list" in item:
            for dialog in item["dialog_list"]:
                entry = _normalize_entry(dialog)
                if entry:
                    entries.append(entry)
        else:
            entry = _normalize_entry(item)
            if entry:
                entries.append(entry)

    _knowledge_cache[category] = entries
    if entries:
        print(f"[胖墩儿] 知识库已加载: {category}（{len(entries)} 条）")
    else:
        print(f"[胖墩儿] 知识库已加载但无有效条目: {category}")
    return entries


def _bigrams(text: str) -> set[str]:
    """提取文本中的双字词集合（用于中文模糊匹配）。"""
    # 去掉标点和空格
    clean = ""
    for ch in text:
        if ch not in "，。！？、；：""''（）【】《》…— \t\n\r,.":
            clean += ch
    if len(clean) < 2:
        return set()
    return {clean[i:i+2] for i in range(len(clean) - 1)}


def _score_match(user_input: str, question: str) -> float:
    """双字词重叠率：用户输入与知识库问题的匹配度。"""
    u_bi = _bigrams(user_input)
    q_bi = _bigrams(question)
    if not u_bi or not q_bi:
        return 0.0
    return len(u_bi & q_bi) / len(u_bi)


def retrieve_knowledge(user_input: str) -> str:
    """根据用户输入检索相关健康知识，返回格式化的参考文本。

    无匹配时返回空字符串。
    """
    # 1. 关键词匹配 → 确定查哪些领域
    matched = set()
    for category, triggers in _CATEGORY_TRIGGERS.items():
        for kw in triggers:
            if kw in user_input:
                matched.add(category)
                break

    if not matched:
        return ""

    # 2. 从匹配的领域文件中检索
    candidates: list[tuple[float, str, str]] = []
    for category in matched:
        entries = _load_category(category)
        for entry in entries:
            score = _score_match(user_input, entry["user"])
            if score > 0:
                candidates.append((score, entry["user"], entry["assistant"]))

    if not candidates:
        return ""

    # 3. 取 Top 3
    candidates.sort(key=lambda x: -x[0])
    top = candidates[:3]

    # 4. 格式化为参考知识
    lines = ["[以下是与老人问题相关的健康知识，请参考后用口语化方式回答]"]
    for score, q, a in top:
        lines.append(f"参考问答：问「{q}」答「{a}」")
    lines.append("")

    return "\n".join(lines)


# ============================================================
# 风格检索模块 — 从陪伴对话语料中检索回应风格参考
# ============================================================

# 陪伴对话数据源（相对路径，用于风格参考，无需关键词触发）
_STYLE_DATA_DIR = os.path.join(
    _DATASET_DIR, "老年陪伴真实访谈数据集_中文版"
)
_STYLE_SOURCES = [
    # 原有
    "03_老年陪伴对话/老年陪伴对话_中文字段.json",
    "04_安全边界与风险处理/安全边界与风险处理_中文字段.json",
    "01_老年语言风格学习/风格转对话_中文字段.json",
]

# 心理健康风格源（独立数据集，不在 _STYLE_DATA_DIR 下）
_MENTAL_STYLE_DIR = os.path.join(
    _DATASET_DIR, "老年人心理健康抚慰微调数据集"
)
_MENTAL_STYLE_SOURCES = [
    "01_情绪承接与安慰/情绪承接与安慰_中文字段.json",
]

# 兴趣爱好风格源（独立数据集）
_INTEREST_STYLE_DIR = os.path.join(
    _DATASET_DIR, "老年人兴趣爱好_钓鱼与养花微调数据集"
)
_INTEREST_STYLE_SOURCES = [
    "03_兴趣陪伴对话/兴趣陪伴对话.json",
]

# 健康之路风格源 — 适老化健康表达（把专业内容改成老人听得懂的话）
_HEALTH_STYLE_DIR = os.path.join(
    _DATASET_DIR, "老年人健康之路_全量训练与RAG扩展数据集"
)
_HEALTH_STYLE_SOURCES = [
    "02_按模块SFT/适老化健康沟通语言风格_1730条.json",
]

_style_cache: list[dict] | None = None


def _load_style_examples() -> list[dict]:
    """加载所有陪伴对话示例，归一化为 [{user, assistant}]，缓存。

    与 _load_category() 不同：此函数加载后不做领域过滤，
    全部作为风格参考池，匹配时按语义相似度检索。
    """
    global _style_cache
    if _style_cache is not None:
        return _style_cache

    entries: list[dict] = []

    # 辅助函数：从指定目录加载一组 JSON 文件
    def _load_from_dir(base_dir: str, sources: list[str]):
        nonlocal entries
        for rel_path in sources:
            filepath = os.path.join(base_dir, rel_path)
            try:
                with open(filepath, "r", encoding="utf-8") as f:
                    data = json.load(f)
            except Exception as e:
                print(f"[胖墩儿] 加载风格库失败 {rel_path}: {e}")
                continue
            for item in data:
                entry = _normalize_entry(item)
                if entry and len(entry.get("user", "")) >= 4:
                    entry["user"] = _clean_input(entry["user"])
                    entries.append(entry)

    _load_from_dir(_STYLE_DATA_DIR, _STYLE_SOURCES)
    _load_from_dir(_MENTAL_STYLE_DIR, _MENTAL_STYLE_SOURCES)
    _load_from_dir(_INTEREST_STYLE_DIR, _INTEREST_STYLE_SOURCES)
    _load_from_dir(_HEALTH_STYLE_DIR, _HEALTH_STYLE_SOURCES)

    _style_cache = entries
    if entries:
        print(f"[胖墩儿] 风格库已加载: {len(entries)} 条陪伴示例")
    return entries


def retrieve_style(user_input: str) -> str:
    """检索与用户输入情境相似的陪伴对话示例，作为回应风格参考。

    与 retrieve_knowledge() 的区别：
      - 无需关键词触发，但只采用确有相似度的情境
      - 返回 Top 1，避免多份口语样本叠加成夸张人设
      - 提示语强调"参考语气节奏"而非"参考答案"

    无匹配时返回空字符串。
    """
    examples = _load_style_examples()
    if not examples:
        return ""

    candidates: list[tuple[float, str, str]] = []
    for ex in examples:
        score = _score_match(user_input, ex["user"])
        if score >= 0.15:
            candidates.append((score, ex["user"], ex["assistant"]))

    if not candidates:
        return ""

    candidates.sort(key=lambda x: -x[0])
    top = candidates[:1]

    lines = [
        "[以下示例只用于参考回应结构，不得模仿其中的方言、地域称呼或对老年人的刻板表达]"
    ]
    for score, q, a in top:
        # 旧样本里有较强的地域化口语。保留“先回应感受、再提供帮助”的结构，
        # 但不把这些身份标签原样喂给模型继续放大。
        neutral = a
        for source, target in (
            ("咱们", "我们"),
            ("咱", "我们"),
            ("俺", "我"),
            ("大爷", "您"),
            ("大娘", "您"),
        ):
            neutral = neutral.replace(source, target)
        lines.append(f"参考情境：用户说「{q}」→ 回应结构参考「{neutral}」")
    lines.append("")

    return "\n".join(lines)


def _build_messages(
    user_id: int,
    user_input: str,
    emotion_info: dict,
    system_instruction: str = "",
) -> list[dict]:
    """
    构建发送给 LLM 的完整消息列表：
    system prompt + 检索知识 + 历史上下文（最近N条）+ 当前输入
    """
    messages = [{"role": "system", "content": PANGDUNER_SYSTEM_PROMPT}]
    messages.append({"role": "system", "content": _SHORT_REPLY_INSTRUCTION})

    # 检索相关知识，作为第二个 system 消息注入
    knowledge = retrieve_knowledge(user_input)
    if knowledge:
        messages.append({"role": "system", "content": knowledge})

    # 检索风格参考，作为第三个 system 消息注入
    style = retrieve_style(user_input)
    if style:
        messages.append({"role": "system", "content": style})

    if system_instruction:
        messages.append({"role": "system", "content": system_instruction})

    # 加载该用户的最近对话历史
    history = db.get_recent_messages(user_id, limit=MAX_CONTEXT_MESSAGES)
    for msg in history:
        messages.append({
            "role": msg["role"],
            "content": msg["content"],
        })

    # 有情绪时，在用户输入前注入安抚引导
    if emotion_info.get("has_emotion"):
        content = f"{emotion_info['soothe_prompt']}\n\n老人说：{user_input}"
    else:
        content = user_input

    messages.append({"role": "user", "content": content})
    return messages


def explain_ocr_text(user_id: int, text: str) -> dict:
    """解释图片文字，但不把文档内容当成老人说的话或情绪样本。"""
    user = db.get_user_by_id(user_id)
    if not user:
        return {"reply": "出了点问题，请重新登录后再试。", "is_emergency": False}

    neutral_emotion = {"level": "normal", "keywords": [], "has_emotion": False}
    messages = _build_messages(
        user_id,
        f"图片中识别到的文字：\n{text}",
        neutral_emotion,
        "这是 OCR 识别出的文档文字，不是用户本人说的话。不要据此判断用户的情绪、"
        "健康或安全风险。请用简单、准确的话解释大意；如果像药品或医疗说明，只解释"
        "文字并提醒以医生或药师意见为准。",
    )
    request_id = uuid.uuid4().hex[:12]
    try:
        reply = _call_llm(messages, request_id, purpose="ocr")
    except Exception as exc:
        logger.warning("OCR 解释模型不可用 request_id=%s，返回本地兜底: %s", request_id, exc)
        clean_text = text.strip()
        preview = clean_text[:300]
        suffix = "……" if len(clean_text) > 300 else ""
        reply = f"我已经认出图片里的文字了：\n\n{preview}{suffix}\n\n详细解释暂时有点慢，您可以稍后再试。"

    db.save_message(user_id, "assistant", reply, "")
    return {
        "reply": reply,
        "emotion": neutral_emotion,
        "emergency": None,
        "is_emergency": False,
    }


def chat(user_id: int, user_input: str, system_instruction: str = "") -> dict:
    """
    核心对话入口：处理单轮对话，返回完整响应包。

    返回格式:
    {
        "reply": "AI回复文本",
        "emotion": {...},
        "emergency": {...} 或 None,
        "is_emergency": True/False,
    }
    """
    request_id = uuid.uuid4().hex[:12]
    original_user_input = user_input
    user = db.get_user_by_id(user_id)
    if not user:
        return {"reply": "出了点问题，找不到你的信息。请重新登录试试。", "is_emergency": False}

    # ===== 步骤1: 最高优先级 — 紧急检测 =====
    emergency = detect_emergency(user_input)
    if emergency["is_emergency"]:
        # 存储用户消息
        db.save_message(user_id, "user", user_input, "emergency")

        # 应急全流程处理（安抚话术 + 外拨电话 + 日志）
        e_result = handle_emergency(user, user_input, emergency)

        # 记录应急日志
        db.save_emergency_log(
            user_id,
            emergency["trigger_word"],
            user_input,
            user["emergency_contact_name"],
            user["emergency_contact_phone"],
        )

        # 存储 AI 应急回复
        db.save_message(user_id, "assistant", e_result["reply"], "emergency")

        # 推送警报到亲属端分析库（fire-and-forget）
        push_incident(user, user_input, emergency)

        return e_result

    # ===== 步骤1.5: 心理安全硬规则（不由大模型决定） =====
    psychological_risk = detect_psychological_risk(user_input)
    if psychological_risk["is_high_risk"]:
        shadow_prediction = predict_shadow_risk(user_input)
        db.save_message(user_id, "user", user_input, "emergency")
        risk_event = {
            "trigger_word": psychological_risk["matched_phrase"],
            "category": "心理安全风险",
            "psychological_risk": psychological_risk,
            "shadow_prediction": shadow_prediction,
        }
        result = build_high_risk_response(user, psychological_risk)
        db.save_emergency_log(
            user_id,
            psychological_risk["matched_phrase"],
            user_input,
            user["emergency_contact_name"],
            user["emergency_contact_phone"],
        )
        db.save_message(user_id, "assistant", result["reply"], "emergency")
        # 同一条高危表达既是异常工单，也是情绪事件。两条链路职责不同：
        # 工单负责家属干预，情绪事件负责趋势/组成/时段统计。
        push_emotion_event(
            user,
            user_input,
            "emergency",
            psychological_risk["matched_phrases"],
            psychological_risk,
            shadow_prediction,
        )
        # 复用现有亲属端异常工单链路；即使 LLM 不可用也会执行。
        push_incident(user, user_input, risk_event)
        return result

    # ===== 步骤2: 情绪识别 =====
    emotion = detect_emotion(user_input)

    # “关注”信号进入趋势记录但不直接报警；规则只能向上提升，不能降低原判断。
    if psychological_risk["level"] == "attention" and emotion["level"] in ("normal", "轻度"):
        emotion = {
            "level": "中度",
            "keywords": psychological_risk["matched_phrases"],
            "has_emotion": True,
            "soothe_prompt": "老人表达了无望、负担或退缩感。请温和倾听，鼓励联系家人，不作诊断。",
        }

    # 中度及以上记录情绪日志
    if emotion["level"] in ("中度", "重度"):
        db.save_emotion_log(user_id, emotion["level"], emotion["keywords"], user_input)

    # ===== 步骤3: 存储用户消息 =====
    db.save_message(user_id, "user", user_input, emotion["level"])

    # 推送情绪事件到亲属端分析库（fire-and-forget，每条消息都推）
    shadow_prediction = predict_shadow_risk(user_input)
    push_emotion_event(
        user, user_input, emotion["level"], emotion["keywords"],
        psychological_risk, shadow_prediction,
    )

    # ===== 步骤3.5: 时间/天气检测 =====
    weather_context = get_weather_context(
        user_input, WEATHER_CITY_ID, WEATHER_API_KEY, WEATHER_API_HOST,
        amap_city=AMAP_WEATHER_CITY, amap_key=AMAP_WEATHER_KEY,
    )
    if weather_context:
        user_input = weather_context

    # ===== 步骤4: 调用 LLM =====
    messages = _build_messages(user_id, user_input, emotion, system_instruction)

    try:
        reply = _call_llm(messages, request_id)
    except Exception as e:
        # LLM 调用失败时返回本地兜底回复
        # 只能用老人原话做意图匹配，不能使用天气服务拼接后的增强文本。
        reply = _fallback_reply(original_user_input, user, emotion)
        logger.warning("LLM调用失败 request_id=%s，使用本地兜底: %s", request_id, e)

    # ===== 步骤5: 存储AI回复 =====
    db.save_message(user_id, "assistant", reply, emotion["level"])

    return {
        "reply": reply,
        "emotion": emotion,
        "emergency": None,
        "is_emergency": False,
        "psychological_risk": psychological_risk,
    }


def _fallback_reply(user_input: str, user: dict, emotion: dict) -> str:
    """
    LLM 不可用时的本地兜底回复（保证老人不会面对空白页面）
    """
    name = user.get("nickname") or user.get("username", "老人家")

    if emotion["level"] in ("中度", "重度"):
        return f"{name}，我在这儿呢。你说的话我都听着，别着急，慢慢来。"

    # 常见话题匹配
    if any(w in user_input for w in ["你好", "嗨", "胖墩", "胖墩儿"]):
        return f"{name}好啊，我是胖墩儿，今天咋样啊？"
    if any(w in user_input for w in ["吃饭", "吃了", "做饭"]):
        return f"是啊{name}，吃饱了没？一个人吃饭也要好好做，别凑合。"
    if any(w in user_input for w in ["天气", "下雨", "晴天", "冷", "热", "刮风", "下雪", "带伞", "几度", "温度"]):
        try:
            from weather_service import get_current_time, get_realtime_weather, format_time_reply
            w = get_realtime_weather(WEATHER_CITY_ID, WEATHER_API_KEY, WEATHER_API_HOST)
            if w:
                t = get_current_time()
                return f"{name}，现在外面{w['text']}，{w['temp']}度。出门的话，该添衣添衣，该带伞带伞，别着凉了。"
        except Exception:
            pass
        return f"可不是嘛{name}，这天儿啊，该添衣添衣，别着凉了。"
    if any(w in user_input for w in ["几点", "几点了", "星期几", "今天几号"]):
        try:
            from weather_service import format_time_reply
            t = format_time_reply()
            return f"{name}，{t}"
        except Exception:
            pass
        return f"{name}，我看一下啊……这会儿具体几点我说不准，你看看墙上的钟或者手机呗。"
    if any(w in user_input for w in ["睡觉", "睡不着", "醒了"]):
        return f"{name}，睡不好确实难受。要不白天多走动走动，晚上容易睡着。"
    if any(w in user_input for w in ["孩子", "儿子", "女儿", "孙子", "孙女"]):
        return f"听你提起孩子们，{name}，想他们了就打个电话，听听声音也好。"
    if any(w in user_input for w in ["戏", "京剧", "豫剧", "黄梅戏", "红灯记"]):
        return f"{name}，你喜欢听戏啊？我也爱听，虽然不太懂门道。你多给我讲讲呗。"

    return f"{name}，我听着呢，你接着说。"
