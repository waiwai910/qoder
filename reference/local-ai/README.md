# 本地 ASR / OCR 参考实现

这两份源码来自完整产品线，用于证明弱网或私有化部署的技术储备，不参与当前 Qoder Sites 在线运行时。

- `asr_engine.py`：基于 faster-whisper / CTranslate2，包含模型懒加载、CPU/CUDA 量化选择、VAD、热词、时长限制和重采样。
- `ocr_engine.py`：基于 RapidOCR + ONNX Runtime，在 CPU 上完成图片文字提取。

源码只读取配置变量，不包含模型权重、训练资料、密钥或真实环境配置。在线网页为了控制体积与冷启动时间，使用 DashScope ASR/OCR；原生 APK 负责离线提醒，本地识别实现作为私有化方案保留。

