"""实验性字符 n-gram 风险分类器，仅旁路记录，严禁参与告警决策。"""
from __future__ import annotations

import json
import math
from collections import Counter, defaultdict
from pathlib import Path


MODEL_NAME = "char-ngram-nb-v0"
_CASES = Path(__file__).with_name("evaluation") / "psychological_risk_cases.json"


def _features(text: str) -> list[str]:
    clean = "".join((text or "").strip().split())
    return [clean[i:i + 2] for i in range(max(0, len(clean) - 1))]


def _train():
    cases = json.loads(_CASES.read_text(encoding="utf-8"))
    counts = defaultdict(Counter)
    totals = Counter()
    documents = Counter()
    vocabulary = set()
    for case in cases:
        label = case["expected"]
        documents[label] += 1
        for feature in _features(case["text"]):
            counts[label][feature] += 1
            totals[label] += 1
            vocabulary.add(feature)
    return counts, totals, documents, vocabulary, len(cases)


_COUNTS, _TOTALS, _DOCUMENTS, _VOCABULARY, _DOCUMENT_COUNT = _train()


def predict_shadow_risk(text: str) -> dict:
    """返回实验预测；调用方只能存档比较，不能据此通知家属。"""
    features = _features(text)
    scores = {}
    vocab_size = max(1, len(_VOCABULARY))
    for label in ("normal", "attention", "high"):
        score = math.log((_DOCUMENTS[label] + 1) / (_DOCUMENT_COUNT + 3))
        denominator = _TOTALS[label] + vocab_size
        for feature in features:
            score += math.log((_COUNTS[label][feature] + 1) / denominator)
        scores[label] = score
    peak = max(scores.values())
    probabilities = {key: math.exp(value - peak) for key, value in scores.items()}
    total = sum(probabilities.values())
    probabilities = {key: value / total for key, value in probabilities.items()}
    predicted = max(probabilities, key=probabilities.get)
    return {
        "model": MODEL_NAME,
        "predicted_level": predicted,
        "confidence": round(probabilities[predicted], 4),
        "authoritative": False,
    }
