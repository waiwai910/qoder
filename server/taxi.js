/**
 * 滴滴打车 + 高德地理编码
 * 忠实移植自 backend/taxi_service.py：DiDi MCP（沙盒/真实双模式）+ 高德正/逆地理编码。
 * 估价 → 用户确认 → 生成跳转滴滴 App 链接；LLM 不参与下单。
 */

const DIDI_MCP_BASE = 'https://mcp.didichuxing.com/mcp-servers';
const DIDI_MCP_SANDBOX_BASE = 'https://mcp.didichuxing.com/mcp-servers-sandbox';
const AMAP_GEO_URL = 'https://restapi.amap.com/v3/geocode/geo';
const AMAP_REGEO_URL = 'https://restapi.amap.com/v3/geocode/regeo';

const CATEGORY_NAMES = {
  1: '快车', 8: '专车', 17: '豪华车', 193: '优享',
  201: '特惠快车', 202: '特快快车', 301: '出租车',
};

async function fetchJson(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export function createTaxi(cfg) {
  const mcpUrl = () => `${cfg.didiSandbox ? DIDI_MCP_SANDBOX_BASE : DIDI_MCP_BASE}?key=${encodeURIComponent(cfg.didiMcpKey)}`;

  async function callMcp(method, args) {
    if (!cfg.didiMcpKey) return { error: '打车服务未配置' };
    try {
      const data = await fetchJson(mcpUrl(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', method: 'tools/call', id: 1,
          params: { name: method, arguments: args },
        }),
      });
      if (data.error) return { error: data.error.message || String(data.error) };
      return data.result ?? data;
    } catch (e) {
      return { error: `DiDi service request failed: ${e.message}` };
    }
  }

  async function amapRequest(endpoint, params) {
    if (!cfg.amapKey) throw new Error('高德地图 Key 未配置');
    const query = new URLSearchParams({ key: cfg.amapKey, output: 'JSON', ...params });
    const data = await fetchJson(`${endpoint}?${query}`, { headers: { Accept: 'application/json', 'User-Agent': 'Pangduner/1.0' } }, 8000);
    if (String(data.status) !== '1') {
      throw new Error(`高德地图返回错误：${data.info || '未知错误'}（${data.infocode || 'unknown'}）`);
    }
    return data;
  }

  async function amapGeocode(address, city = '') {
    if (!address) return {};
    try {
      const params = { address };
      if (city) params.city = city;
      const data = await amapRequest(AMAP_GEO_URL, params);
      const geocodes = data.geocodes || [];
      if (geocodes.length && geocodes[0].location) {
        const [lng, lat] = geocodes[0].location.split(',');
        return { lng, lat };
      }
    } catch (e) {
      console.warn(`[胖墩儿] 高德地理编码失败 (${address}): ${e.message}`);
    }
    return {};
  }

  async function reverseGeocode(lng, lat) {
    if (!lng || !lat) return { city: '', district: '', address: '', error: 'missing coords' };
    try {
      const data = await amapRequest(AMAP_REGEO_URL, { location: `${lng},${lat}`, extensions: 'base', radius: '1000' });
      const regeo = data.regeocode || {};
      const comp = regeo.addressComponent || {};
      let city = comp.city || comp.province || '';
      let district = comp.district || '';
      if (Array.isArray(city)) city = city.join('');
      if (Array.isArray(district)) district = district.join('');
      return { city, district, address: regeo.formatted_address || '', error: null };
    } catch (e) {
      return { city: '', district: '', address: '', error: e.message };
    }
  }

  function extractProducts(result) {
    const items = result?.structuredContent?.items;
    if (!Array.isArray(items)) return [];
    return items.map((it) => {
      const code = String(it.productCategory ?? '');
      return { category: CATEGORY_NAMES[code] || `CarType${code}`, product_category: code };
    });
  }

  async function estimateRide({ from_lng, from_lat, from_name, to_lng, to_lat, to_name }) {
    if ((!to_lng || !to_lat) && to_name) {
      const geo = await amapGeocode(to_name);
      if (geo.lng) { to_lng = geo.lng; to_lat = geo.lat; }
      else return { products: [], error: `Cannot find location for: ${to_name}` };
    }
    const result = await callMcp('taxi_estimate', { from_lng, from_lat, from_name, to_lng, to_lat, to_name });
    if (result?.error) return { products: [], error: result.error };
    return { products: extractProducts(result), error: null };
  }

  async function generateRideLink({ from_lng, from_lat, from_name, to_lng, to_lat, to_name, product_category }) {
    if ((!to_lng || !to_lat) && to_name) {
      const geo = await amapGeocode(to_name);
      if (geo.lng) { to_lng = geo.lng; to_lat = geo.lat; }
      else return { app_link: '', miniprogram_link: '', browser_link: '', error: `Cannot find location for: ${to_name}` };
    }
    const result = await callMcp('taxi_generate_ride_app_link', {
      from_lng, from_lat, from_name, to_lng, to_lat, to_name, product_category,
    });
    if (result?.error) return { app_link: '', miniprogram_link: '', browser_link: '', error: result.error };
    const sc = result?.structuredContent || {};
    const appLink = sc.appLink || '';
    return {
      app_link: appLink,
      deep_link: await resolveDidiDeepLink(appLink),
      miniprogram_link: sc.miniprogramLink || '',
      browser_link: sc.browserLink || '',
      error: null,
    };
  }

  /** 只读取滴滴短链的第一跳 Location，不跟随自定义协议（移植自 _resolve_didi_deep_link）。 */
  async function resolveDidiDeepLink(appLink) {
    if (!appLink.startsWith('https://v.didi.cn/')) return '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(appLink, {
        redirect: 'manual',
        headers: { 'User-Agent': 'Pangduner/Android' },
        signal: controller.signal,
      });
      const location = res.headers.get('location') || '';
      return location.toLowerCase().startsWith('onetravel://') ? location : '';
    } catch (e) {
      return '';
    } finally {
      clearTimeout(timer);
    }
  }

  return { reverseGeocode, estimateRide, generateRideLink };
}