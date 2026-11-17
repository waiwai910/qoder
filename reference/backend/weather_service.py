"""
胖墩儿 AI 智能体 — 实时天气服务
和风天气 API（主）+ 高德天气 API（备用）+ 时间查询 + 口语化回复

和风天气文档: https://dev.qweather.com
高德天气文档: https://lbs.amap.com/api/webservice/guide/api/weatherinfo
"""
import requests
import logging
from datetime import datetime, timezone, timedelta

logger = logging.getLogger("pangduner.weather")

# 中国时区
CST = timezone(timedelta(hours=8))


def get_current_time() -> dict:
    """获取当前日期时间，返回口语化字段。"""
    now = datetime.now(CST)
    weekdays = ["星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日"]
    return {
        "year": now.year,
        "month": now.month,
        "day": now.day,
        "hour": now.hour,
        "minute": now.minute,
        "weekday": weekdays[now.weekday()],
        "is_morning": 5 <= now.hour < 12,
        "is_afternoon": 12 <= now.hour < 18,
        "is_evening": 18 <= now.hour < 22,
        "is_night": now.hour >= 22 or now.hour < 5,
    }


def _time_period_desc(t: dict) -> str:
    if t["is_morning"]:
        return "上午"
    elif t["is_afternoon"]:
        return "下午"
    elif t["is_evening"]:
        return "晚上"
    else:
        return "夜里"


def format_time_reply() -> str:
    """生成口语化时间回复。"""
    t = get_current_time()
    period = _time_period_desc(t)
    if t["minute"] == 0:
        time_str = f"{t['hour']}点整"
    else:
        time_str = f"{t['hour']}点{t['minute']:02d}分"
    return f"现在是{period}{time_str}，{t['year']}年{t['month']}月{t['day']}号，{t['weekday']}。"


# ===== 和风天气 API =====

def _call_qweather(endpoint: str, city_id: str, api_key: str, api_host: str) -> dict | None:
    """调用和风天气 API，失败返回 None 不抛异常。"""
    url = f"https://{api_host}/v7/weather/{endpoint}"
    params = {"location": city_id, "key": api_key}
    logger.info(f"[和风] 请求: GET {url}?location={city_id}&key={api_key[:8]}***")
    try:
        resp = requests.get(url, params=params, timeout=5)
        logger.info(f"[和风] 响应: status={resp.status_code} body={resp.text[:300]}")
        data = resp.json()
        if data.get("code") == "200":
            return data
        logger.warning(f"[和风] API 返回异常: code={data.get('code')} type={data.get('error', {}).get('type')}")
        return None
    except requests.RequestException as e:
        logger.warning(f"[和风] 请求失败: {e}")
        return None


def _parse_qweather_now(data: dict) -> dict:
    """解析和风天气实时数据为统一格式。"""
    now = data["now"]
    return {
        "temp": now["temp"],
        "feels_like": now.get("feelsLike", now["temp"]),
        "text": now["text"],
        "wind_dir": now.get("windDir", ""),
        "wind_scale": now.get("windScale", "0"),
        "humidity": now.get("humidity", ""),
        "precip": now.get("precip", "0.0"),
        "source": "和风天气",
    }


def _parse_qweather_forecast(data: dict) -> list[dict]:
    """解析和风天气3天预报为统一格式。"""
    forecasts = []
    for day in data["daily"]:
        forecasts.append({
            "date": day["fxDate"],
            "temp_max": day["tempMax"],
            "temp_min": day["tempMin"],
            "text_day": day["textDay"],
            "text_night": day.get("textNight", ""),
        })
    return forecasts


# ===== 高德天气 API（备用） =====

def _call_amap_weather(amap_city: str, amap_key: str) -> dict | None:
    """调用高德天气 API 获取实时天气，失败返回 None。"""
    url = "https://restapi.amap.com/v3/weather/weatherInfo"
    params = {"city": amap_city, "key": amap_key, "extensions": "base"}
    logger.info(f"[高德] 请求: GET {url}?city={amap_city}&key={amap_key[:8]}***&extensions=base")
    try:
        resp = requests.get(url, params=params, timeout=5)
        logger.info(f"[高德] 响应: status={resp.status_code} body={resp.text[:300]}")
        data = resp.json()
        if data.get("status") == "1" and data.get("lives"):
            lives = data["lives"][0]
            return {
                "temp": lives["temperature"],
                "feels_like": lives["temperature"],  # 高德无体感温度
                "text": lives["weather"],
                "wind_dir": lives.get("winddirection", ""),
                "wind_scale": _amap_wind_scale(lives.get("windpower", "0")),
                "humidity": lives.get("humidity", ""),
                "precip": "0.0",  # 高德 base 接口无降水量
                "source": "高德天气",
            }
        logger.warning(f"[高德] API 返回异常: status={data.get('status')} info={data.get('info')}")
        return None
    except requests.RequestException as e:
        logger.warning(f"[高德] 请求失败: {e}")
        return None


def _call_amap_forecast(amap_city: str, amap_key: str) -> list[dict] | None:
    """调用高德天气 API 获取3天预报，失败返回 None。"""
    url = "https://restapi.amap.com/v3/weather/weatherInfo"
    params = {"city": amap_city, "key": amap_key, "extensions": "all"}
    logger.info(f"[高德预报] 请求: GET {url}?city={amap_city}&key={amap_key[:8]}***&extensions=all")
    try:
        resp = requests.get(url, params=params, timeout=5)
        logger.info(f"[高德预报] 响应: status={resp.status_code} body={resp.text[:400]}")
        data = resp.json()
        if data.get("status") == "1" and data.get("forecasts"):
            casts = data["forecasts"][0]["casts"]
            forecasts = []
            for day in casts:
                forecasts.append({
                    "date": day["date"],
                    "temp_max": day["daytemp"],
                    "temp_min": day["nighttemp"],
                    "text_day": day["dayweather"],
                    "text_night": day.get("nightweather", ""),
                })
            return forecasts
        logger.warning(f"[高德预报] API 返回异常: status={data.get('status')} info={data.get('info')}")
        return None
    except requests.RequestException as e:
        logger.warning(f"[高德预报] 请求失败: {e}")
        return None


def _amap_wind_scale(windpower: str) -> str:
    """将高德风力字符串（如 '≤3'、'4'）转为数字等级。"""
    if not windpower:
        return "0"
    windpower = windpower.replace("≤", "").replace("≥", "").strip()
    try:
        return str(int(windpower))
    except ValueError:
        return "0"


# ===== 提问意图检测 =====

TIME_KEYWORDS = [
    "几点", "几点了", "什么时候", "现在几点", "今天几号",
    "星期几", "今天星期几", "今天日期", "几月几号",
]

WEATHER_KEYWORDS = [
    "天气", "下雨", "下雪", "下冰雹", "刮风", "风大",
    "温度", "气温", "冷", "热", "带伞", "带雨伞",
    "预报", "天气预报", "会不会下", "穿什么衣服",
    "穿啥", "出门穿", "外面冷吗", "外面热吗",
    "凉快", "暖和", "降温", "升温", "变天",
    "今晚天气", "明天天气", "后天天气",
]


def detect_query_type(user_input: str) -> str | None:
    """检测用户是否在询问时间或天气。返回 "time" / "weather" / 或 None。"""
    has_time = any(kw in user_input for kw in TIME_KEYWORDS)
    has_weather = any(kw in user_input for kw in WEATHER_KEYWORDS)
    if has_weather:
        return "weather"
    if has_time:
        return "time"
    return None


# ===== 口语化回复组装 =====

def _rain_advice(weather_text: str) -> str:
    """根据天气文字给出带伞建议。"""
    rain_keywords = ["雨", "雪", "冰雹", "雹"]
    if any(kw in weather_text for kw in rain_keywords):
        return "出门记得带伞，路滑走慢点。"
    return ""


def _dress_advice(temp_str: str) -> str:
    """根据温度给穿衣建议。"""
    try:
        temp = int(temp_str)
    except (ValueError, TypeError):
        return ""
    if temp <= 5:
        return "天冷得很，穿厚棉袄、戴帽子和手套，别冻着。"
    elif temp <= 12:
        return "有点凉，穿件厚外套或者薄棉袄。"
    elif temp <= 20:
        return "不冷不热的，穿件薄外套就中。"
    elif temp >= 32:
        return "天热，穿凉快点，多喝水，别在外面晒太久。"
    elif temp >= 26:
        return "挺暖和的，穿件单衣就够，注意防晒。"
    return ""


def build_weather_reply(
    city_id: str, api_key: str, api_host: str,
    amap_city: str, amap_key: str, query_type: str,
) -> str:
    """
    根据查询类型组装完整的天气回复文本。
    先试和风天气，失败则用高德天气兜底。
    返回空字符串表示获取数据失败。
    """
    time_info = get_current_time()

    if query_type == "time":
        return format_time_reply()

    # ---- 实时天气：先和风，后高德 ----
    realtime = None
    forecast = None

    if api_key and api_host:
        data = _call_qweather("now", city_id, api_key, api_host)
        if data:
            realtime = _parse_qweather_now(data)
            fdata = _call_qweather("3d", city_id, api_key, api_host)
            if fdata:
                forecast = _parse_qweather_forecast(fdata)

    if realtime is None and amap_key and amap_city:
        logger.info("[天气] 和风不可用，切换到高德天气")
        realtime = _call_amap_weather(amap_city, amap_key)
        if realtime:
            forecast = _call_amap_forecast(amap_city, amap_key)

    if realtime is None:
        logger.warning("[天气] 所有天气源均不可用")
        return format_time_reply() + " 天气信息这会儿查不着，等会儿再试试。"

    # ---- 组装回复 ----
    period = _time_period_desc(time_info)
    if time_info["minute"] == 0:
        time_str = f"{time_info['hour']}点整"
    else:
        time_str = f"{time_info['hour']}点{time_info['minute']:02d}分"

    lines = [
        f"现在是{period}{time_str}，{time_info['year']}年{time_info['month']}月{time_info['day']}号{time_info['weekday']}。",
        f"外面天气：{realtime['text']}，温度{realtime['temp']}度，体感{realtime['feels_like']}度。",
    ]

    # 风力提示
    wind_scale_str = str(realtime.get("wind_scale", "0"))
    wind_scale = int(wind_scale_str) if wind_scale_str.isdigit() else 0
    if wind_scale >= 4:
        lines.append(f"风不小，{realtime['wind_dir']}风{wind_scale}级，走路注意脚下。")

    # 带伞建议
    rain_tip = _rain_advice(realtime["text"])
    if rain_tip:
        lines.append(rain_tip)

    # 穿衣建议
    dress_tip = _dress_advice(realtime["temp"])
    if dress_tip:
        lines.append(dress_tip)

    # 湿度
    humidity = realtime.get("humidity", "")
    if humidity:
        try:
            h = int(humidity)
            if h >= 80:
                lines.append("外面潮乎乎的，关节不好的话注意保暖。")
            elif h <= 20:
                lines.append("天干得很，多喝点水，抹点润肤的。")
        except ValueError:
            pass

    # 未来3天预报
    if forecast and len(forecast) >= 1:
        lines.append("往后几天的天气：")
        import re
        for day in forecast:
            date_str = day["date"]
            m = re.match(r"\d{4}-(\d{2})-(\d{2})", date_str)
            if m:
                date_label = f"{int(m.group(1))}月{int(m.group(2))}号"
            else:
                date_label = date_str
            day_desc = f"{date_label} {day['text_day']}，{day['temp_min']}到{day['temp_max']}度"
            if any(kw in day["text_day"] for kw in ["雨", "雪"]):
                day_desc += "，出门记得带伞"
            lines.append(day_desc)

    logger.info(f"[天气] 回复生成成功, 来源={realtime.get('source', 'unknown')}")
    return "\n".join(lines)


# ===== agent_engine 集成入口 =====

def get_weather_context(
    user_input: str, city_id: str, api_key: str, api_host: str,
    amap_city: str = "", amap_key: str = "",
) -> str:
    """
    供 agent_engine 调用的入口。
    检测用户输入是否为时间/天气类问题，是则返回天气上下文文本（注入到用户消息前），
    让 LLM 用胖墩儿的口语风格重新组织回复。

    返回空字符串表示无需处理。
    """
    qtype = detect_query_type(user_input)
    if not qtype:
        return ""

    # 纯粹时间类且无 api_key 时直接用时间回复
    if qtype == "time":
        return (
            f"[系统提示] 老人在问时间。以下是准确的当前时间，"
            f"请用胖墩儿的语气自然地告诉老人。\n\n"
            f"{format_time_reply()}\n\n"
            f"老人说：{user_input}"
        )

    # 天气类：需要至少一个可用的天气源
    has_qweather = bool(api_key and api_host)
    has_amap = bool(amap_key and amap_city)
    if not has_qweather and not has_amap:
        return ""

    reply = build_weather_reply(city_id, api_key, api_host, amap_city, amap_key, "weather")
    if not reply:
        return ""

    return (
        f"[系统提示] 老人问的是时间/天气问题。以下是核实过的实时信息，"
        f"请用胖墩儿的口语化风格（短句、亲切、像拉家常）讲给老人听，"
        f"可以加上一两句关心的话。不要直接背诵，用你自己的话自然地说出来。\n\n"
        f"{reply}\n\n"
        f"老人说：{user_input}"
    )
