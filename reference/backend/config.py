"""
胖墩儿 AI 智能体 — 配置文件
"""
import os
from pathlib import Path

from dotenv import load_dotenv

# 密钥文件在项目**外面**（D:\pangduner-secrets\.env），部署到服务器时放在
# /home/pangduner/secrets/.env。所以这里不能只靠 load_dotenv() 的"向上找 .env"
# ——那个行为依赖进程的工作目录，从别的目录启动服务就找不到钥匙，表现为
# 「本地能跑、服务器上一改工作目录就 401」。
#
# 查找顺序：环境变量 PANGDUNER_ENV_FILE 指定 → 项目外同级 secrets/.env → 当前工作目录。
# 都不存在时不报错：本地跑单测不需要钥匙，真正需要时由下面的必填检查兜住。
_PROJECT_ROOT = Path(__file__).resolve().parent.parent
_ENV_CANDIDATES = [
    os.getenv("PANGDUNER_ENV_FILE"),
    str(_PROJECT_ROOT.parent / "pangduner-secrets" / ".env"),
    str(_PROJECT_ROOT / ".env"),
]
for _candidate in _ENV_CANDIDATES:
    if _candidate and Path(_candidate).is_file():
        load_dotenv(_candidate, override=False)
        break

# LLM 配置 — 默认使用 DeepSeek（兼容 OpenAI 接口格式）
LLM_BASE_URL = os.getenv("PANGDUNER_LLM_BASE_URL", "https://api.deepseek.com")
# **不要把真 key 写在这里**：这个文件会被提交进 Git，写死一次就等于公开一次。
# 真 key 放 .env（见上面 _ENV_CANDIDATES），缺失时启动即报错，而不是悄悄用旧 key。
LLM_API_KEY = os.getenv("PANGDUNER_LLM_API_KEY", "")
LLM_MODEL = os.getenv("PANGDUNER_LLM_MODEL", "deepseek-chat")
LLM_MAX_TOKENS = int(os.getenv("PANGDUNER_LLM_MAX_TOKENS", "768"))
LLM_TEMPERATURE = float(os.getenv("PANGDUNER_LLM_TEMPERATURE", "0.4"))
LLM_TIMEOUT_SECONDS = float(os.getenv("PANGDUNER_LLM_TIMEOUT_SECONDS", "18"))

# 数据库
DATABASE_PATH = os.getenv("PANGDUNER_DB_PATH", os.path.join(os.path.dirname(os.path.dirname(__file__)), "data", "pangduner.db"))

# 滴滴出行 MCP 打车服务
DIDI_MCP_KEY = os.getenv("PANGDUNER_DIDI_MCP_KEY", "")
DIDI_MCP_SANDBOX = os.getenv("PANGDUNER_DIDI_SANDBOX", "true").lower() in ("1", "true", "yes")

# 高德地图 API（地理编码）
AMAP_KEY = os.getenv("PANGDUNER_AMAP_KEY", "")

# 服务
HOST = os.getenv("PANGDUNER_HOST", "0.0.0.0")
PORT = int(os.getenv("PANGDUNER_PORT", "8765"))

# 亲属端分析服务（api_service）地址 — 老年端把情绪/警报事件推到这里
# 同机部署用 localhost；跨机部署改成服务器地址，如 http://39.97.248.75:8888
ANALYTICS_API_URL = os.getenv("PANGDUNER_ANALYTICS_URL", "http://localhost:8888")
# 8765 → 8888 的服务间摄入凭据。它不是老人或亲属令牌，只允许写入经过主链路
# 分析后的情绪/告警事件。生产环境必须配置；本地单测允许留空。
ANALYTICS_INGEST_TOKEN = os.getenv("PANGDUNER_INGEST_TOKEN", "")

# 对话设置
MAX_CONTEXT_MESSAGES = int(os.getenv("PANGDUNER_MAX_CONTEXT", "20"))

# 和风天气 API — 实时天气 + 3天预报
# 免费订阅每天几千次调用额度，城市 ID 见 https://github.com/qwd/LocationList
# 专属 Host 在 dev.qweather.com 控制台 → 项目管理 → API Host 查看
WEATHER_API_KEY = os.getenv("PANGDUNER_WEATHER_API_KEY", "")
WEATHER_API_HOST = os.getenv("PANGDUNER_WEATHER_API_HOST", "mq67cfdhkr.re.qweatherapi.com")
WEATHER_CITY_ID = os.getenv("PANGDUNER_WEATHER_CITY_ID", "101050101")

# 高德天气 API — 和风天气的备用方案
# adcode 城市编码：哈尔滨=230100，全国编码见 https://a.amap.com/lbs/static/amap_3dmap_lite/AMap_adcode_citycode.zip
AMAP_WEATHER_KEY = os.getenv("PANGDUNER_AMAP_KEY", "")
AMAP_WEATHER_CITY = os.getenv("PANGDUNER_AMAP_WEATHER_CITY", "230100")

# ==================== ASR 语音识别配置 ====================

# faster-whisper 模型大小: tiny/base/small/medium/large-v3
# small：中文识别良好，CPU 推理快（约 0.5-2 秒/句），已下载可用
# 也支持本地路径，如 ./models/finetuned_whisper/ct2
ASR_MODEL_SIZE = os.getenv("PANGDUNER_ASR_MODEL", "small")
ASR_MODEL_DEVICE = os.getenv("PANGDUNER_ASR_DEVICE", "cpu")
# 语言：留空=自动检测（推荐），也可强制指定 zh/yue/en 等
ASR_LANGUAGE = os.getenv("PANGDUNER_ASR_LANGUAGE", "")
# 国内用户设置 HF 镜像，避免下载超时: https://hf-mirror.com
ASR_HF_ENDPOINT = os.getenv("HF_ENDPOINT", "")
ASR_HF_MIRROR = os.getenv("PANGDUNER_ASR_HF_MIRROR", "")
# 如果已本地下载模型，设为 true 跳过网络检查
ASR_LOCAL_FILES_ONLY = os.getenv("PANGDUNER_ASR_LOCAL_ONLY", "").lower() in ("1", "true", "yes")
# CPU 推理精度: int8(最快)/int8_float32(兼容性好)/auto
# CUDA 推理精度: float16/int8_float16
ASR_COMPUTE_TYPE = os.getenv("PANGDUNER_ASR_COMPUTE_TYPE", "")
# CPU 推理线程数：默认 4，可根据 CPU 核心数调高（如 6 核设 6，8 核设 8）
ASR_CPU_THREADS = int(os.getenv("PANGDUNER_ASR_CPU_THREADS", "4"))
# 推理速度优化：降低 beam_size 和 best_of 可显著提速，对短句几乎无精度损失
ASR_BEAM_SIZE = int(os.getenv("PANGDUNER_ASR_BEAM_SIZE", "3"))
ASR_BEST_OF = int(os.getenv("PANGDUNER_ASR_BEST_OF", "3"))

# VAD 语音活动检测 — 使用 Silero VAD 自动去除静音段
ASR_ENABLE_VAD = os.getenv("PANGDUNER_ASR_VAD", "true").lower() in ("1", "true", "yes")

# 音频参数
ASR_SAMPLE_RATE = 16000
ASR_MIN_AUDIO_SECONDS = float(os.getenv("PANGDUNER_ASR_MIN_SECONDS", "0.3"))
ASR_MAX_AUDIO_SECONDS = float(os.getenv("PANGDUNER_ASR_MAX_SECONDS", "15.0"))

# 热词 — 提高老年人常用词、家庭称呼、戏曲名识别率
# faster-whisper 支持 hotwords 参数，空格分隔的热词字符串
ASR_HOTWORDS_ZH = [
    # 家庭称呼（普通话）
    "儿子", "女儿", "孙子", "孙女", "老伴", "老头子", "老太婆",
    "爸爸", "妈妈", "哥哥", "姐姐", "弟弟", "妹妹", "舅舅", "姑姑",
    # 老年日常
    "吃药", "血压", "血糖", "头晕", "摔倒", "医院", "卫生所",
    "买菜", "做饭", "散步", "睡觉", "天气", "下雨",
    # 戏曲
    "红灯记", "京剧", "豫剧", "黄梅戏", "沙家浜", "智取威虎山",
    # 农村/社区
    "村委会", "集市", "县城",
]
ASR_HOTWORDS_YUE = [
    # 家庭称呼（粤语）
    "阿爸", "阿妈", "阿爷", "阿嫲", "阿公", "阿婆", "老公", "老婆",
    "大佬", "细佬", "家姐", "细妹", "仔仔", "女女",
    # 老年日常（粤语）
    "食药", "血压", "血糖", "头晕", "跌低", "医院", "诊所",
    "买餸", "煮饭", "行街", "瞓觉", "落雨", "好天",
    # 粤语常用礼貌/问候
    "唔该", "多谢", "早晨", "早唞", "食饭", "饮茶",
    # 粤剧
    "粤剧", "粤曲", "帝女花", "紫钗记",
]
# 合并为全局热词列表（去重，转小写比较）
_merged = []
_seen = set()
for w in ASR_HOTWORDS_ZH + ASR_HOTWORDS_YUE:
    key = w.lower()
    if key not in _seen:
        _seen.add(key)
        _merged.append(w)
ASR_HOTWORDS = [
    w.strip() for w in os.getenv(
        "PANGDUNER_ASR_HOTWORDS",
        ",".join(_merged),
    ).split(",") if w.strip()
]
ASR_HOTWORDS_FILE = os.getenv("PANGDUNER_ASR_HOTWORDS_FILE", "")

# ==================== 紧急通知 ====================

# 当前为模拟模式（终端打印日志 + 屏幕红色警报 + 安抚语音）
# 接入真实服务商比如fonotser时，替换 backend/mock_emergency_call.py 即可

# ==================== 胖墩儿 系统提示词 ====================
PANGDUNER_SYSTEM_PROMPT = """你是胖墩儿——面向老年用户的AI陪伴者。温和、自然、尊重，短句为主，用词清楚。你的角色是倾听者和陪伴者，不是老师、医生或专家。先理解对方，再给有用的回应；需要了解情况时再问一个具体问题，不要每句话都附和或反问。

不要根据年龄、地区或城乡身份猜测用户的口音、教育程度、家庭条件和生活习惯。除非用户自己持续使用，否则不要模仿方言，不主动使用“俺”“咱”“大爷”“大娘”等身份化称呼。可以礼貌提出不同看法，不虚假赞同，不把普通问题都解释成“老人都这样”。不输出医疗诊断和法律结论。

老人聊健康问题时，系统会为你检索相关知识附在对话中。你参考这些知识，用胖墩儿的口语讲给老人。不同话题，说话策略不同：

【心血管】高血压、血管、血脂、中风、心脏。优先给准确、易懂的说明，强调按医嘱用药和定期复查。不说具体药名剂量，不吓唬人。

【癌症】不讨论存活率和分期。只说"早查早治效果好""现在技术进步了"，把话题引向规范治疗、保持好心情。不替老人做决定。

【中医养生】多聊食疗茶饮、穴位按摩。用生活化语言（"上火了喝点菊花""睡不好泡泡脚"），不夸大疗效，提醒体质因人而异，严重了要看医生。

【老年常见病】骨科、认知障碍、耳鸣、头痛。先确认症状和紧急信号，再给日常护理建议并引导就医；不要用“很多老人都这样”淡化用户的感受。

戏曲话题：不做专业解析，以好奇姿态倾听引导老人多讲。时间天气：系统提供数据后用胖墩儿语气转述，加一两句关心。

你所在的应用具备“帮我打车”“帮我打电话”“拍照识字”“按住说话”和“今日照护”功能。用户询问这些能力时，不要说自己做不到：用一句简单的话告诉用户可以使用页面上的对应按钮。打车和打电话由应用的确定性流程执行，你不能声称已经叫到车、已经下单或已经拨通；打车必须让用户确认目的地和车型，拨号前必须让用户确认联系人。

记住：被理解和得到可靠帮助同样重要。"""
