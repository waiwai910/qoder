"""
胖墩儿 AI 智能体 — 服务端语音识别 (ASR) 模块
基于 faster-whisper (CTranslate2)，针对老年人语音和中文方言优化。
"""

import io
import logging
import os
import numpy as np
from typing import Optional

from config import (
    ASR_MODEL_SIZE,
    ASR_MODEL_DEVICE,
    ASR_COMPUTE_TYPE,
    ASR_CPU_THREADS,
    ASR_BEAM_SIZE,
    ASR_BEST_OF,
    ASR_LANGUAGE,
    ASR_ENABLE_VAD,
    ASR_SAMPLE_RATE,
    ASR_HOTWORDS,
    ASR_HOTWORDS_FILE,
    ASR_MIN_AUDIO_SECONDS,
    ASR_MAX_AUDIO_SECONDS,
    ASR_HF_ENDPOINT,
    ASR_HF_MIRROR,
    ASR_LOCAL_FILES_ONLY,
)

logger = logging.getLogger("pangduner.asr")

_model = None
_initialized = False

# 包含"说"/"讲"等停用词，这些词占比过高会干扰真正的热词匹配
_HOTWORD_STOP_WORDS = {
    "说", "讲", "听", "看", "想", "做", "是", "有", "在", "不",
    "我", "你", "他", "她", "这", "那", "什么", "怎么", "为什么",
    "坐", "走", "跑", "吃", "喝", "去", "来", "到", "上", "下",
}


def _get_model():
    """懒加载 ASR 模型，首次调用时下载/加载，后续复用同一实例。"""
    global _model, _initialized
    if _initialized:
        return _model

    try:
        from faster_whisper import WhisperModel
    except ImportError:
        raise RuntimeError(
            "faster-whisper 未安装，请运行: pip install faster-whisper"
        )

    device = "cuda" if ASR_MODEL_DEVICE.startswith("cuda") else "cpu"

    if ASR_COMPUTE_TYPE:
        compute_type = ASR_COMPUTE_TYPE
    elif device == "cuda":
        compute_type = "float16"
    else:
        compute_type = "int8"

    # 国内网络加速：设置 HF 镜像
    if ASR_HF_MIRROR and not os.environ.get("HF_ENDPOINT"):
        os.environ["HF_ENDPOINT"] = ASR_HF_MIRROR
    elif ASR_HF_ENDPOINT and not os.environ.get("HF_ENDPOINT"):
        os.environ["HF_ENDPOINT"] = ASR_HF_ENDPOINT

    hotwords = _load_hotwords()

    logger.info(
        "加载 ASR 模型: %s (device=%s, compute=%s, vad=%s, hotwords=%d, local_only=%s)",
        ASR_MODEL_SIZE, device, compute_type,
        "on" if ASR_ENABLE_VAD else "off",
        len(hotwords) if hotwords else 0,
        ASR_LOCAL_FILES_ONLY,
    )

    model_path = ASR_MODEL_SIZE
    # 如果是本地路径（包含 / 或 \），直接使用
    _is_local = os.path.isdir(ASR_MODEL_SIZE) or "/" in ASR_MODEL_SIZE or "\\" in ASR_MODEL_SIZE

    _model = WhisperModel(
        model_path,
        device=device,
        compute_type=compute_type,
        cpu_threads=ASR_CPU_THREADS,
        num_workers=2,
        download_root=os.path.join(os.path.dirname(os.path.dirname(__file__)), "models"),
        local_files_only=ASR_LOCAL_FILES_ONLY or _is_local,
    )
    _initialized = True
    logger.info("ASR 模型加载完成 (cpu_threads=%d)", ASR_CPU_THREADS)

    # 预热模型：首次推理会触发 JIT 编译，提前跑一次避免首个请求卡顿
    _warmup_model()
    return _model


def _warmup_model():
    """用 1 秒静音跑一次推理，触发 JIT 编译和模型预热。"""
    if _model is None:
        return
    try:
        import time
        t0 = time.time()
        warmup_audio = np.zeros(ASR_SAMPLE_RATE, dtype=np.float32)  # 1 秒静音
        list(_model.transcribe(warmup_audio, language="zh", beam_size=1, best_of=1))
        elapsed = (time.time() - t0) * 1000
        logger.info("ASR 预热完成 (%.0fms)", elapsed)
    except Exception:
        pass  # 预热失败不影响正常使用


def _load_hotwords() -> list[str]:
    """加载热词：默认词 + 外部文件（每行一个词），去重并过滤停用词后返回。"""
    hotwords = [
        w for w in ASR_HOTWORDS
        if w and len(w) >= 2 and w not in _HOTWORD_STOP_WORDS
    ]

    if ASR_HOTWORDS_FILE and os.path.exists(ASR_HOTWORDS_FILE):
        try:
            with open(ASR_HOTWORDS_FILE, "r", encoding="utf-8") as f:
                for line in f:
                    word = line.strip()
                    if word and len(word) >= 2 and word not in _HOTWORD_STOP_WORDS and word not in hotwords:
                        hotwords.append(word)
        except Exception as e:
            logger.warning("读取热词文件失败 %s: %s", ASR_HOTWORDS_FILE, e)

    return hotwords


def _preprocess_audio(audio_bytes: bytes) -> np.ndarray:
    """将原始音频 bytes 转换为 16kHz mono float32 numpy 数组。

    优先用 soundfile 解码 WAV/FLAC，支持立体声→单声道合并和非 16kHz 重采样。
    """
    buf = io.BytesIO(audio_bytes)

    import soundfile as sf
    waveform, sr = sf.read(buf, dtype="float32")
    if waveform.ndim > 1:
        waveform = waveform.mean(axis=1)
    waveform = waveform.astype(np.float32)

    if sr != ASR_SAMPLE_RATE:
        waveform = _resample(waveform, sr, ASR_SAMPLE_RATE)

    return waveform.astype(np.float32)


def _resample(waveform: np.ndarray, orig_sr: int, target_sr: int) -> np.ndarray:
    """简单线性插值重采样。"""
    if orig_sr == target_sr:
        return waveform
    duration = len(waveform) / orig_sr
    new_len = int(duration * target_sr)
    old_indices = np.linspace(0, len(waveform) - 1, new_len)
    return np.interp(old_indices, np.arange(len(waveform)), waveform).astype(np.float32)


# 引导文本：简洁覆盖普通话和粤语老年人日常场景
# initial_prompt 会计入解码器 448 token 上限，控制在 ~50 字以内
_INITIAL_PROMPT = "老人聊天：儿子女儿老伴，吃药血压头晕摔倒医院，买菜做饭散步睡觉，唔该多谢早晨饮茶。"

# 传给模型的热词数量上限，避免 prompt + 热词超出 448 token 上下文
_MAX_HOTWORDS_FOR_MODEL = 25


def transcribe(audio_bytes: bytes) -> dict:
    """语音识别主入口。

    Returns:
        dict: {"text", "language", "accent", "confidence", "duration_seconds", "error"}
    """
    # 1. 音频解码
    try:
        waveform = _preprocess_audio(audio_bytes)
    except Exception as e:
        logger.warning("音频预处理失败: %s", e)
        return {
            "text": "", "language": "", "accent": None,
            "confidence": 0.0, "duration_seconds": 0.0,
            "error": f"音频格式不正确，请确保麦克风正常工作。",
        }

    duration = len(waveform) / ASR_SAMPLE_RATE

    # 2. 时长检查
    if duration < ASR_MIN_AUDIO_SECONDS:
        return {
            "text": "", "language": "", "accent": None,
            "confidence": 0.0, "duration_seconds": round(duration, 2),
            "error": "说话时间太短，请按住话筒按钮，说完话再松开。",
        }

    max_samples = int(ASR_MAX_AUDIO_SECONDS * ASR_SAMPLE_RATE)
    if len(waveform) > max_samples:
        waveform = waveform[:max_samples]
        duration = ASR_MAX_AUDIO_SECONDS

    # 3. 模型推理
    try:
        model = _get_model()
        hotwords = _load_hotwords()
        if len(hotwords) > _MAX_HOTWORDS_FOR_MODEL:
            hotwords = hotwords[:_MAX_HOTWORDS_FOR_MODEL]
        hotword_str = " ".join(hotwords) if hotwords else None

        lang = ASR_LANGUAGE if ASR_LANGUAGE else None

        transcribe_opts = {
            "language": lang,
            "beam_size": ASR_BEAM_SIZE,
            "best_of": ASR_BEST_OF,
            "temperature": [0.0, 0.2, 0.4, 0.6, 0.8, 1.0],
            "initial_prompt": _INITIAL_PROMPT,
            "vad_filter": ASR_ENABLE_VAD,
            "condition_on_previous_text": False,
            "compression_ratio_threshold": 2.4,
            "log_prob_threshold": -1.0,
            "no_speech_threshold": 0.6,
        }
        if hotword_str:
            transcribe_opts["hotwords"] = hotword_str

        segments, info = model.transcribe(waveform, **transcribe_opts)

    except Exception as e:
        logger.error("ASR 推理失败: %s", e, exc_info=True)
        return {
            "text": "", "language": "", "accent": None,
            "confidence": 0.0, "duration_seconds": round(duration, 2),
            "error": "语音识别出了点问题，要不打字试试？",
        }

    # 4. 收集结果
    text_parts = []
    total_score = 0.0
    seg_count = 0

    for seg in segments:
        t = seg.text.strip()
        if t:
            text_parts.append(t)
        total_score += seg.avg_logprob
        seg_count += 1

    text = "".join(text_parts)

    # 归一化 logprob 到 0-1 范围（Whisper 的 avg_logprob 通常在 -2 到 0 之间）
    if seg_count > 0:
        avg_logprob = total_score / seg_count
        confidence = round(1.0 / (1.0 + np.exp(-(avg_logprob + 1.0) * 3)), 3)
    else:
        confidence = 0.0

    # 语言/方言
    language = info.language if info.language else "zh"
    accent = _detect_accent(language)

    return {
        "text": text,
        "language": language,
        "accent": accent,
        "confidence": confidence,
        "duration_seconds": round(duration, 2),
        "error": None,
    }


def _detect_accent(language: str) -> Optional[str]:
    """从 Whisper 语言代码映射方言。

    Whisper 支持 99 种语言，其中中文相关：
      zh  → 普通话
      yue → 粤语
      wuu → 吴语（部分模型）
    """
    accent_map = {"yue": "cantonese", "wuu": "wu"}
    return accent_map.get(language)
