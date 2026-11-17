# -*- coding: utf-8 -*-
"""
胖墩儿 AI 智能体 — 滴滴打车服务模块
对接 DiDi MCP Server (Beta) + 高德地图地理编码。
"""

import json
import logging
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode

from config import DIDI_MCP_KEY, DIDI_MCP_SANDBOX, AMAP_KEY

logger = logging.getLogger("pangduner.taxi")

DIDI_MCP_BASE = "https://mcp.didichuxing.com/mcp-servers"
DIDI_MCP_SANDBOX_BASE = "https://mcp.didichuxing.com/mcp-servers-sandbox"
AMAP_GEO_URL = "https://restapi.amap.com/v3/geocode/geo"
AMAP_REGEO_URL = "https://restapi.amap.com/v3/geocode/regeo"

CATEGORY_NAMES = {
    "1": "快车",
    "8": "专车",
    "17": "豪华车",
    "193": "优享",
    "201": "特惠快车",
    "202": "特快快车",
    "301": "出租车",
}


def _mcp_url():
    base = DIDI_MCP_SANDBOX_BASE if DIDI_MCP_SANDBOX else DIDI_MCP_BASE
    return f"{base}?key={DIDI_MCP_KEY}"


def _call_mcp(method: str, arguments: dict) -> dict:
    payload = {
        "jsonrpc": "2.0",
        "method": "tools/call",
        "id": 1,
        "params": {"name": method, "arguments": arguments},
    }
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = Request(
        _mcp_url(), data=body,
        headers={"Content-Type": "application/json; charset=utf-8", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except URLError as e:
        logger.error("DiDi MCP request failed: %s", e)
        return {"error": f"DiDi service request failed: {e.reason}"}
    except Exception as e:
        logger.error("DiDi MCP exception: %s", e)
        return {"error": f"DiDi service exception: {str(e)}"}

    if "error" in data:
        err = data["error"]
        logger.error("DiDi MCP returned error: %s", err)
        return {"error": err.get("message", str(err))}

    return data.get("result", data)


def _amap_request(endpoint: str, params: dict) -> dict:
    """Call Amap Web Service and preserve its business-level error details."""
    if not AMAP_KEY:
        raise RuntimeError("高德地图 Key 未配置")

    query = urlencode({"key": AMAP_KEY, "output": "JSON", **params})
    url = f"{endpoint}?{query}"
    req = Request(url, headers={"Accept": "application/json", "User-Agent": "Pangduner/1.0"})
    try:
        with urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except HTTPError as exc:
        raise RuntimeError(f"高德地图网络请求失败（HTTP {exc.code}）") from exc
    except URLError as exc:
        raise RuntimeError(f"无法连接高德地图：{exc.reason}") from exc
    except json.JSONDecodeError as exc:
        raise RuntimeError("高德地图返回了无法识别的数据") from exc

    if str(data.get("status")) != "1":
        info = data.get("info") or "未知错误"
        infocode = data.get("infocode") or "unknown"
        raise RuntimeError(f"高德地图返回错误：{info}（{infocode}）")
    return data


def _amap_geocode(address: str, city: str = "") -> dict:
    """Amap forward geocode: address name -> {lng, lat}."""
    if not address:
        return {}
    try:
        params = {"address": address}
        if city:
            params["city"] = city
        data = _amap_request(AMAP_GEO_URL, params)
        geocodes = data.get("geocodes", [])
        if geocodes and geocodes[0].get("location"):
            loc = geocodes[0]["location"].split(",")
            return {"lng": loc[0], "lat": loc[1]}
        logger.warning("Amap geocode returned no result for address: %s", address)
    except Exception as e:
        logger.warning("Amap geocode failed (%s): %s", address, e)
    return {}


def _amap_regeo(lng: str, lat: str) -> dict:
    """Amap reverse geocode: {lng, lat} -> {city, district, address}."""
    if not lng or not lat:
        return {"city": "", "district": "", "address": "", "error": "missing coords"}
    try:
        data = _amap_request(AMAP_REGEO_URL, {
            "location": f"{lng},{lat}",
            "extensions": "base",
            "radius": "1000",
        })
        regeo = data.get("regeocode", {})
        if not regeo:
            return {"city": "", "district": "", "address": "", "error": "高德地图没有返回地名"}
        comp = regeo.get("addressComponent", {})
        city = comp.get("city") or comp.get("province") or ""
        district = comp.get("district", "")
        if isinstance(city, list):
            city = "".join(city)
        if isinstance(district, list):
            district = "".join(district)
        address = regeo.get("formatted_address", "")
        return {"city": city, "district": district, "address": address, "error": None}
    except Exception as e:
        logger.warning("Amap regeo failed: %s", e)
        return {"city": "", "district": "", "address": "", "error": str(e)}


# ==================== public API ====================


def reverse_geocode(lng: str, lat: str) -> dict:
    """Lat/lng -> city + district (for frontend location bar)."""
    return _amap_regeo(lng, lat)


def estimate_ride(from_lng: str, from_lat: str, from_name: str,
                  to_lng: str, to_lat: str, to_name: str) -> dict:
    """Query available ride types. Auto-geocodes destination if coords missing."""
    if (not to_lng or not to_lat) and to_name:
        geo = _amap_geocode(to_name)
        if geo:
            to_lng = geo["lng"]
            to_lat = geo["lat"]
        else:
            return {"products": [], "error": f"Cannot find location for: {to_name}"}

    result = _call_mcp("taxi_estimate", {
        "from_lng": from_lng, "from_lat": from_lat, "from_name": from_name,
        "to_lng": to_lng, "to_lat": to_lat, "to_name": to_name,
    })

    if isinstance(result, dict) and result.get("error"):
        return {"products": [], "error": result["error"]}

    return {"products": _extract_products(result), "error": None}


def generate_ride_link(from_lng: str, from_lat: str, from_name: str,
                       to_lng: str, to_lat: str, to_name: str,
                       product_category: str) -> dict:
    """Generate ride app/miniprogram link. Auto-geocodes destination if coords missing."""
    if (not to_lng or not to_lat) and to_name:
        geo = _amap_geocode(to_name)
        if geo:
            to_lng = geo["lng"]
            to_lat = geo["lat"]
        else:
            return {"app_link": "", "miniprogram_link": "", "browser_link": "", "error": f"Cannot find location for: {to_name}"}

    result = _call_mcp("taxi_generate_ride_app_link", {
        "from_lng": from_lng, "from_lat": from_lat, "from_name": from_name,
        "to_lng": to_lng, "to_lat": to_lat, "to_name": to_name,
        "product_category": product_category,
    })

    if isinstance(result, dict) and result.get("error"):
        return {"app_link": "", "miniprogram_link": "", "browser_link": "", "error": result["error"]}

    sc = result.get("structuredContent", {})
    app_link = sc.get("appLink", "")
    return {
        "app_link": app_link,
        # 滴滴返回的 appLink 是 v.didi.cn 短链，移动浏览器会再跳到
        # OneTravel://。部分 Android WebView/浏览器会在这一步留下白屏，
        # 因此把最终协议一并交给原生端直接唤起滴滴。
        "deep_link": _resolve_didi_deep_link(app_link),
        "miniprogram_link": sc.get("miniprogramLink", ""),
        "browser_link": sc.get("browserLink", ""),
        "error": None,
    }


def _resolve_didi_deep_link(app_link: str) -> str:
    """Read the first trusted DiDi redirect without following its custom scheme."""
    if not app_link.startswith("https://v.didi.cn/"):
        return ""

    class _NoRedirect(HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    try:
        opener = build_opener(_NoRedirect)
        request = Request(app_link, headers={"User-Agent": "Pangduner/Android"})
        try:
            response = opener.open(request, timeout=5)
            location = response.headers.get("Location", "")
        except HTTPError as exc:
            location = exc.headers.get("Location", "") if exc.code in (301, 302, 303, 307, 308) else ""
        return location if location.lower().startswith("onetravel://") else ""
    except (OSError, URLError, ValueError) as exc:
        logger.warning("Unable to resolve DiDi app link: %s", exc)
        return ""


# ==================== internal helpers ====================


def _extract_products(result: dict) -> list[dict]:
    if not isinstance(result, dict):
        return []
    sc = result.get("structuredContent", {})
    items = sc.get("items")
    if isinstance(items, list) and len(items) > 0:
        products = []
        for it in items:
            code = str(it.get("productCategory", ""))
            name = CATEGORY_NAMES.get(code) or f"CarType{code}"
            products.append({"category": name, "product_category": code})
        return products
    return []
