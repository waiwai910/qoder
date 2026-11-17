"""
胖墩儿 AI 智能体 — FastAPI 主入口
"""
from fastapi import FastAPI, HTTPException, Request, UploadFile, File, Form
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from typing import Optional
import logging
import os
import re

# 日志配置
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(name)s] %(levelname)s: %(message)s",
    datefmt="%H:%M:%S",
)

from config import HOST, PORT
import database as db
from agent_engine import chat as agent_chat, explain_ocr_text
from analytics_client import start_outbox_worker
from user_manager import (
    login_or_register,
    get_user_profile,
    update_emergency_contact,
    update_emergency_contacts,
    update_user_profile,
    update_user_settings,
    find_user_by_voice_name,
)
from taxi_service import estimate_ride, generate_ride_link, reverse_geocode

logger = logging.getLogger("pangduner.main")

app = FastAPI(title="胖墩儿 AI 智能体", version="1.0.0")


@app.on_event("startup")
def start_reliable_analytics_delivery():
    start_outbox_worker()

# CORS — 允许前端跨域访问
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# HTML 不允许被浏览器自行缓存。
#
# 起因是一次真实故障：`frontend/` 早就换成了新页面，老人端 App 里却还是几天前的旧页，
# 「聊天页一直卡在登录页不动」。根因不在 App，也不在那份 HTML——Starlette 的
# `StaticFiles` 只发 `last-modified` / `etag`，**不发 `Cache-Control`**，而浏览器对
# 缺少 `Cache-Control` 的响应会按"启发式新鲜度"自行缓存（约为
# `(Date − Last-Modified)` 的 10%），WebView 那份旧 `chat.html` 就这么活了三天。
# 旧 `chat.html` 的登录守卫读不到登录态，把老人弹回 `index.html`，于是永远停在登录页。
#
# 只对 HTML 下手：它是入口文档，URL 上没有版本号，一旦被缓存就只能等它自己过期；
# 每次回源校验的代价很小——响应带 `ETag`，内容没变时就是一个 304。
# JS / CSS 靠 URL 上的 `?v=` 破缓存，不动它们，静态资源该有的缓存收益照旧。
@app.middleware("http")
async def revalidate_html(request: Request, call_next):
    response = await call_next(request)
    if response.headers.get("content-type", "").startswith("text/html"):
        response.headers["Cache-Control"] = "no-cache"
    return response


_PUBLIC_API_PATHS = {"/api/health", "/api/login", "/api/voice-login", "/api/asr"}


@app.middleware("http")
async def require_current_web_session(request: Request, call_next):
    """Web 账号只保留最后一次登录签发的会话。

    新设备登录会替换数据库中的 token；旧设备下一次请求立即收到 401。
    """
    path = request.url.path.rstrip("/") or "/"
    if request.method != "OPTIONS" and path.startswith("/api/") and path not in _PUBLIC_API_PATHS:
        authorization = request.headers.get("authorization", "")
        token = authorization[7:].strip() if authorization.lower().startswith("bearer ") else ""
        user = db.get_user_by_session(token) if token else None
        if user is None:
            return JSONResponse(
                status_code=401,
                content={"detail": "账号已在另一部设备登录，请重新登录"},
            )
        request.state.session_user = user
    return await call_next(request)


# ==================== 请求模型 ====================

class LoginRequest(BaseModel):
    username: str
    nickname: str = ""
    device_id: str = Field(min_length=8, max_length=128)


class ChatRequest(BaseModel):
    user_id: int
    message: str = Field(min_length=1, max_length=1000)
    # 只接收城市/区县级展示文字，不接收经纬度和详细门牌。
    location: str = Field(default="", max_length=80)


def _coarse_location_instruction(location: str) -> str:
    """将客户端位置收敛为不可执行的市/区县级上下文。"""
    clean = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9·\- ]", "", location).strip()
    parts = re.findall(
        r"[\u4e00-\u9fffA-Za-z0-9·\- ]{1,20}?(?:特别行政区|自治区|自治州|省|市|盟|区|县|旗)",
        clean,
    )
    coarse = "".join(part.strip() for part in parts[:3])[:80]
    if not coarse:
        return ""
    return (
        f"设备当前显示的粗略位置是“{coarse}”。这可能来自定位或用户手动设置，"
        "仅在回答当地天气、出行和生活问题时作为参考；不要声称知道具体街道、门牌或实时行踪。"
    )


class EmergencyContactRequest(BaseModel):
    username: str
    contact_name: str
    contact_phone: str


class ContactPayload(BaseModel):
    name: str = ""
    relation: str = ""
    phone: str = ""


class EmergencyContactsRequest(BaseModel):
    username: str
    contact_1: ContactPayload
    contact_2: Optional[ContactPayload] = None


class UserProfileRequest(BaseModel):
    username: str
    nickname: str = ""
    age_group: str = ""
    city: str = ""
    font_size: Optional[int] = Field(default=None, ge=18, le=40)


class SettingsRequest(BaseModel):
    username: str
    font_size: Optional[int] = None
    volume: Optional[float] = None


class VoiceLoginRequest(BaseModel):
    text: str
    device_id: str = Field(min_length=8, max_length=128)


class TaxiEstimateRequest(BaseModel):
    user_id: Optional[int] = None
    from_lng: str
    from_lat: str
    from_name: str
    to_lng: str
    to_lat: str
    to_name: str = Field(min_length=1, max_length=120)


class TaxiOrderRequest(BaseModel):
    user_id: Optional[int] = None
    from_lng: str
    from_lat: str
    from_name: str
    to_lng: str
    to_lat: str
    to_name: str = Field(min_length=1, max_length=120)
    product_category: str = ""


class LocationReverseRequest(BaseModel):
    lng: str
    lat: str


# ==================== API 路由 ====================

@app.get("/api/health")
def health():
    """健康检查"""
    return {"status": "ok", "agent": "胖墩儿"}


# --- 用户 ---

@app.post("/api/login")
def login(req: LoginRequest):
    """登录或自动注册"""
    result = login_or_register(req.username, req.nickname)
    if "error" in result:
        raise HTTPException(400, result["error"])
    result["session_token"] = db.issue_user_session(result["user"]["id"], req.device_id)
    return result


@app.get("/api/users")
def list_users():
    """列出所有用户"""
    return {"users": db.list_users()}


@app.get("/api/user/{username}")
def user_profile(username: str):
    """获取用户完整档案"""
    result = get_user_profile(username)
    if "error" in result:
        raise HTTPException(404, result["error"])
    return result


@app.post("/api/user/emergency-contact")
def set_emergency_contact(req: EmergencyContactRequest):
    """更新紧急联系人"""
    result = update_emergency_contact(req.username, req.contact_name, req.contact_phone)
    if "error" in result:
        raise HTTPException(404, result["error"])
    return result


@app.post("/api/user/emergency-contacts")
def set_emergency_contacts(req: EmergencyContactsRequest):
    """保存主联系人和可选的第二联系人。"""
    if not req.contact_1.name.strip() or not req.contact_1.phone.strip():
        raise HTTPException(400, "联系人 1 的姓名和手机号不能为空")
    result = update_emergency_contacts(
        req.username,
        req.contact_1.model_dump(),
        req.contact_2.model_dump() if req.contact_2 else None,
    )
    if "error" in result:
        raise HTTPException(404, result["error"])
    return result


@app.post("/api/user/profile")
def set_user_profile(req: UserProfileRequest):
    """保存老人首次使用资料。"""
    result = update_user_profile(
        req.username,
        nickname=req.nickname,
        age_group=req.age_group,
        city=req.city,
        font_size=req.font_size,
    )
    if "error" in result:
        raise HTTPException(404, result["error"])
    return result


@app.post("/api/user/settings")
def set_settings(req: SettingsRequest):
    """更新用户设置"""
    result = update_user_settings(req.username, req.font_size, req.volume)
    if "error" in result:
        raise HTTPException(404, result["error"])
    return result


@app.post("/api/voice-login")
def voice_login(req: VoiceLoginRequest):
    """语音登录"""
    user = find_user_by_voice_name(req.text)
    if user:
        result = login_or_register(user["username"])
        result["session_token"] = db.issue_user_session(user["id"], req.device_id)
        return result
    return {"error": "没找到你的名字，请在输入框里输入名字登录", "matched": False}


# --- 对话 ---

@app.post("/api/chat")
def chat_endpoint(req: ChatRequest):
    """核心对话接口"""
    if not req.message.strip():
        raise HTTPException(400, "消息不能为空")

    result = agent_chat(
        req.user_id,
        req.message.strip(),
        system_instruction=_coarse_location_instruction(req.location),
    )
    return result


# --- ASR & 语音对话 ---

@app.post("/api/asr")
async def asr_endpoint(audio: UploadFile = File(...)):
    """纯语音识别端点（不含对话），用于语音登录等场景。

    POST multipart/form-data:
      - audio: 音频文件 (WAV, 16kHz mono 推荐)
    """
    from asr_engine import transcribe

    if not audio.filename:
        raise HTTPException(400, "未收到音频文件")

    audio_bytes = await audio.read()
    if not audio_bytes or len(audio_bytes) < 100:
        raise HTTPException(400, "音频数据为空或太短")

    return transcribe(audio_bytes)


@app.post("/api/voice-chat")
async def voice_chat_endpoint(
    audio: UploadFile = File(...),
    user_id: int = Form(...),
    location: str = Form("", max_length=80),
):
    """语音对话端点：接收音频 → ASR → 完整对话管线 → 响应。

    POST multipart/form-data:
      - audio: 音频文件
      - user_id: 用户 ID
    """
    from asr_engine import transcribe

    if not audio.filename:
        raise HTTPException(400, "未收到音频文件")

    audio_bytes = await audio.read()
    if not audio_bytes or len(audio_bytes) < 100:
        raise HTTPException(400, "音频数据为空或太短")

    asr_result = transcribe(audio_bytes)

    if asr_result["error"]:
        return {
            "reply": asr_result["error"],
            "emotion": {"level": "normal", "keywords": [], "has_emotion": False},
            "emergency": None,
            "is_emergency": False,
            "asr_text": "",
            "asr_confidence": asr_result["confidence"],
            "asr_accent": asr_result.get("accent"),
            "asr_error": asr_result["error"],
        }

    text = asr_result["text"]
    if not text.strip():
        return {
            "reply": "胖墩儿没听清楚，你再说一遍好不好？\n\n（小提示：按住话筒按钮，说完一句话再松开）",
            "emotion": {"level": "normal", "keywords": [], "has_emotion": False},
            "emergency": None,
            "is_emergency": False,
            "asr_text": "",
            "asr_confidence": asr_result["confidence"],
            "asr_accent": asr_result.get("accent"),
            "asr_error": None,
        }

    logger.info(
        "Voice chat: user_id=%d, text='%s', confidence=%.2f, accent=%s",
        user_id, text, asr_result["confidence"], asr_result.get("accent"),
    )

    text = text.strip()
    if len(text) > 1000:
        raise HTTPException(400, "一次说得有点多，请分几次说，每次最多1000个字")

    chat_result = agent_chat(
        user_id,
        text,
        system_instruction=_coarse_location_instruction(location),
    )

    chat_result["asr_text"] = text
    chat_result["asr_confidence"] = asr_result["confidence"]
    chat_result["asr_accent"] = asr_result.get("accent")
    chat_result["asr_error"] = None

    return chat_result


@app.get("/api/chat/history")
def chat_history(user_id: int, limit: int = 20):
    """获取统一聊天历史（对话 + 紧急求助），按时间正序"""
    return {"history": db.get_chat_history(user_id, limit)}


@app.get("/api/history/{user_id}")
def conversation_history(user_id: int, limit: int = 50):
    """获取对话历史"""
    return {"history": db.get_conversation_history(user_id, limit)}


@app.get("/api/emotion-log/{user_id}")
def emotion_log(user_id: int, limit: int = 30):
    """获取情绪记录"""
    return {"logs": db.get_emotion_logs(user_id, limit)}


@app.get("/api/emergency-log/{user_id}")
def emergency_log(user_id: int, limit: int = 10):
    """获取应急记录"""
    return {"logs": db.get_emergency_logs(user_id, limit)}


# --- OCR 文字识别 ---

@app.post("/api/ocr")
async def ocr_endpoint(image: UploadFile = File(...)):
    """图片文字识别（不含对话）。

    POST multipart/form-data:
      - image: 图片文件（JPEG/PNG）
    """
    from ocr_engine import extract_text

    if not image.filename:
        raise HTTPException(400, "未收到图片文件")

    image_bytes = await image.read()
    if not image_bytes or len(image_bytes) < 100:
        raise HTTPException(400, "图片数据为空")

    return extract_text(image_bytes)


@app.post("/api/ocr-chat")
async def ocr_chat_endpoint(
    image: UploadFile = File(...),
    user_id: int = Form(...),
):
    """图片对话端点：接收图片 → OCR 识别 → 对话管线 → 胖墩儿用通俗语言解释。

    POST multipart/form-data:
      - image: 图片文件
      - user_id: 用户 ID

    响应包含 ocr_text（识别原文）和 reply（胖墩儿通俗解释）。
    """
    from ocr_engine import extract_text

    if not image.filename:
        raise HTTPException(400, "未收到图片文件")

    image_bytes = await image.read()
    if not image_bytes or len(image_bytes) < 100:
        raise HTTPException(400, "图片数据为空")

    ocr_result = extract_text(image_bytes)

    if ocr_result["error"]:
        return {
            "reply": ocr_result["error"],
            "emotion": {"level": "normal", "keywords": [], "has_emotion": False},
            "emergency": None,
            "is_emergency": False,
            "ocr_text": "",
            "ocr_error": ocr_result["error"],
        }

    text = ocr_result["text"]
    if not text.strip():
        return {
            "reply": "胖墩儿在这张图片里没找到文字，要不换张清楚的试试？",
            "emotion": {"level": "normal", "keywords": [], "has_emotion": False},
            "emergency": None,
            "is_emergency": False,
            "ocr_text": "",
            "ocr_error": None,
        }

    logger.info("OCR chat: user_id=%d, text_len=%d, lines=%d",
                user_id, len(text), len(ocr_result.get("lines", [])))

    # OCR 是工具输入，不是老人发言：不能进入情绪/心理风险判断，也不能保存成 user 消息。
    chat_result = explain_ocr_text(user_id, text)

    chat_result["ocr_text"] = text
    chat_result["ocr_lines"] = ocr_result.get("lines", [])
    chat_result["ocr_error"] = None

    return chat_result


# ==================== 位置服务 ====================

@app.post("/api/location/reverse")
def location_reverse(req: LocationReverseRequest):
    """反向地理编码：经纬度 → 城市/区"""
    result = reverse_geocode(req.lng, req.lat)
    if result.get("error"):
        raise HTTPException(502, result["error"])
    return result


# ==================== 打车服务 ====================

@app.post("/api/taxi/estimate")
def taxi_estimate(req: TaxiEstimateRequest):
    """查询可用车型与预估价格"""
    logger.info("taxi_estimate user_id=%s destination=%s", req.user_id, req.to_name)
    result = estimate_ride(
        req.from_lng, req.from_lat, req.from_name,
        req.to_lng, req.to_lat, req.to_name,
    )
    if result.get("error"):
        raise HTTPException(502, result["error"])
    return result


@app.post("/api/taxi/order")
def taxi_order(req: TaxiOrderRequest):
    """生成打车跳转链接（指定车型）"""
    logger.info(
        "taxi_order_link user_id=%s destination=%s product_category=%s",
        req.user_id, req.to_name, req.product_category,
    )
    result = generate_ride_link(
        req.from_lng, req.from_lat, req.from_name,
        req.to_lng, req.to_lat, req.to_name,
        req.product_category,
    )
    if result.get("error"):
        raise HTTPException(502, result["error"])
    return result


# --- 静态文件（前端）---
frontend_dir = os.path.join(os.path.dirname(os.path.dirname(__file__)), "frontend")
if os.path.isdir(frontend_dir):
    app.mount("/", StaticFiles(directory=frontend_dir, html=True), name="frontend")


# ==================== 启动 ====================
if __name__ == "__main__":
    import uvicorn
    print("=" * 50)
    print("  胖墩儿 AI 智能体 启动中...")
    print(f"  地址: http://{HOST}:{PORT}")
    print(f"  API文档: http://localhost:{PORT}/docs")
    print("=" * 50)
    uvicorn.run(app, host=HOST, port=PORT)
