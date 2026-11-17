"""胖墩儿图片文字识别。

使用 RapidOCR 的 ONNX Runtime CPU 引擎。模型随 wheel 分发，不依赖 PyTorch，
也不会在第一次老人拍照时临时下载数百 MB 的模型。
"""
import io
import logging

import numpy as np
from PIL import Image

logger = logging.getLogger("pangduner.ocr")
_engine = None


def _get_engine():
    """进程内只初始化一次小模型，避免每次请求重复占用内存。"""
    global _engine
    if _engine is not None:
        return _engine
    try:
        from rapidocr import RapidOCR
    except ImportError as exc:
        raise RuntimeError("RapidOCR 未安装，请安装 rapidocr 和 onnxruntime") from exc
    logger.info("正在加载 RapidOCR ONNX CPU 小模型")
    _engine = RapidOCR()
    logger.info("RapidOCR 模型加载完成")
    return _engine


def _result_lines(result) -> list[dict]:
    """兼容 RapidOCR 2.x 的 tuple 与 3.x 的 RapidOCROutput。"""
    if result is None:
        return []
    texts = getattr(result, "txts", None)
    scores = getattr(result, "scores", None)
    if texts is None and isinstance(result, tuple):
        rows = result[0] or []
        return [
            {"text": str(row[1]).strip(), "confidence": round(float(row[2]), 3)}
            for row in rows
            if len(row) >= 3 and str(row[1]).strip()
        ]
    texts = texts or []
    scores = scores or []
    return [
        {
            "text": str(value).strip(),
            "confidence": round(float(scores[index]), 3) if index < len(scores) else 0.0,
        }
        for index, value in enumerate(texts)
        if str(value).strip()
    ]


def extract_text(image_bytes: bytes) -> dict:
    """从 JPEG/PNG 等图片中提取中文、英文和数字。"""
    try:
        image = Image.open(io.BytesIO(image_bytes)).convert("RGB")
    except Exception as exc:
        logger.warning("图片解码失败: %s", exc)
        return {"text": "", "lines": [], "error": f"图片格式不支持 ({exc})"}

    width, height = image.size
    max_dimension = 2000
    if max(width, height) > max_dimension:
        scale = max_dimension / max(width, height)
        image = image.resize(
            (int(width * scale), int(height * scale)),
            Image.Resampling.LANCZOS,
        )

    try:
        result = _get_engine()(np.asarray(image))
        lines = _result_lines(result)
    except Exception as exc:
        logger.error("RapidOCR 识别失败: %s", exc, exc_info=True)
        return {"text": "", "lines": [], "error": "图片识别失败，要不换张清楚的试试？"}

    if not lines:
        return {"text": "", "lines": [], "error": "图片里没找到文字，换张清楚的试试？"}
    return {
        "text": "\n".join(line["text"] for line in lines),
        "lines": lines,
        "error": None,
    }
