/**
 * 胖墩儿 AI 智能体 — 实时天气服务
 * 忠实移植自 backend/weather_service.py：
 * 和风天气（主）+ 高德天气（备）+ 时间查询 + 口语化回复组装。
 * 使用全局 fetch（Node 18+ / Sites 运行时均可用）。
 */

const WEEKDAYS = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];

function cstNow() {
  // 中国时区 UTC+8，与运行环境时区无关
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return {
    year: now.getUTCFullYear(),
    month: now.getUTCMonth() + 1,
    day: now.getUTCDate(),
    hour: now.getUTCHours(),
    minute: now.getUTCMinutes(),
    weekday: WEEKDAYS[now.getUTCDay() === 0 ? 6 : now.getUTCDay() - 1],
    is_morning: now.getUTCHours() >= 5 && now.getUTCHours() < 12,
    is_afternoon: now.getUTCHours() >= 12 && now.getUTCHours() < 18,
    is_evening: now.getUTCHours() >= 18 && now.getUTCHours() < 22,
    is_night: now.getUTCHours() >= 22 || now.getUTCHours() < 5,
  };
}

export function getCurrentTime() {
  return cstNow();
}

function timePeriodDesc(t) {
  if (t.is_morning) return '上午';
  if (t.is_afternoon) return '下午';
  if (t.is_evening) return '晚上';
  return '夜里';
}

export function formatTimeReply() {
  const t = cstNow();
  const period = timePeriodDesc(t);
  const timeStr = t.minute === 0 ? `${t.hour}点整` : `${t.hour}点${String(t.minute).padStart(2, '0')}分`;
  return `现在是${period}${timeStr}，${t.year}年${t.month}月${t.day}号，${t.weekday}。`;
}

async function fetchJson(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return await res.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function callQweather(endpoint, cityId, apiKey, apiHost) {
  const url = `https://${apiHost}/v7/weather/${endpoint}?location=${encodeURIComponent(cityId)}&key=${encodeURIComponent(apiKey)}`;
  const data = await fetchJson(url);
  if (data && data.code === '200') return data;
  return null;
}

function parseQweatherNow(data) {
  const now = data.now;
  return {
    temp: now.temp,
    feels_like: now.feelsLike ?? now.temp,
    text: now.text,
    wind_dir: now.windDir || '',
    wind_scale: now.windScale || '0',
    humidity: now.humidity || '',
    precip: now.precip || '0.0',
    source: '和风天气',
  };
}

function parseQweatherForecast(data) {
  return (data.daily || []).map((day) => ({
    date: day.fxDate,
    temp_max: day.tempMax,
    temp_min: day.tempMin,
    text_day: day.textDay,
    text_night: day.textNight || '',
  }));
}

function amapWindScale(windpower) {
  if (!windpower) return '0';
  const cleaned = String(windpower).replace(/[≤≥]/g, '').trim();
  const n = parseInt(cleaned, 10);
  return Number.isNaN(n) ? '0' : String(n);
}

async function callAmapWeather(amapCity, amapKey) {
  const url = `https://restapi.amap.com/v3/weather/weatherInfo?city=${encodeURIComponent(amapCity)}&key=${encodeURIComponent(amapKey)}&extensions=base`;
  const data = await fetchJson(url);
  if (data && data.status === '1' && Array.isArray(data.lives) && data.lives.length) {
    const lives = data.lives[0];
    return {
      temp: lives.temperature,
      feels_like: lives.temperature,
      text: lives.weather,
      wind_dir: lives.winddirection || '',
      wind_scale: amapWindScale(lives.windpower),
      humidity: lives.humidity || '',
      precip: '0.0',
      source: '高德天气',
    };
  }
  return null;
}

async function callAmapForecast(amapCity, amapKey) {
  const url = `https://restapi.amap.com/v3/weather/weatherInfo?city=${encodeURIComponent(amapCity)}&key=${encodeURIComponent(amapKey)}&extensions=all`;
  const data = await fetchJson(url);
  if (data && data.status === '1' && Array.isArray(data.forecasts) && data.forecasts.length) {
    return data.forecasts[0].casts.map((day) => ({
      date: day.date,
      temp_max: day.daytemp,
      temp_min: day.nighttemp,
      text_day: day.dayweather,
      text_night: day.nightweather || '',
    }));
  }
  return null;
}

export const TIME_KEYWORDS = [
  '几点', '几点了', '什么时候', '现在几点', '今天几号',
  '星期几', '今天星期几', '今天日期', '几月几号',
];

export const WEATHER_KEYWORDS = [
  '天气', '下雨', '下雪', '下冰雹', '刮风', '风大',
  '温度', '气温', '冷', '热', '带伞', '带雨伞',
  '预报', '天气预报', '会不会下', '穿什么衣服',
  '穿啥', '出门穿', '外面冷吗', '外面热吗',
  '凉快', '暖和', '降温', '升温', '变天',
  '今晚天气', '明天天气', '后天天气',
];

export function detectQueryType(userInput) {
  const s = String(userInput || '');
  const hasWeather = WEATHER_KEYWORDS.some((kw) => s.includes(kw));
  const hasTime = TIME_KEYWORDS.some((kw) => s.includes(kw));
  if (hasWeather) return 'weather';
  if (hasTime) return 'time';
  return null;
}

function rainAdvice(weatherText) {
  if (['雨', '雪', '冰雹', '雹'].some((kw) => weatherText.includes(kw))) {
    return '出门记得带伞，路滑走慢点。';
  }
  return '';
}

function dressAdvice(tempStr) {
  const temp = parseInt(tempStr, 10);
  if (Number.isNaN(temp)) return '';
  if (temp <= 5) return '天冷得很，穿厚棉袄、戴帽子和手套，别冻着。';
  if (temp <= 12) return '有点凉，穿件厚外套或者薄棉袄。';
  if (temp <= 20) return '不冷不热的，穿件薄外套就中。';
  if (temp >= 32) return '天热，穿凉快点，多喝水，别在外面晒太久。';
  if (temp >= 26) return '挺暖和的，穿件单衣就够，注意防晒。';
  return '';
}

export async function buildWeatherReply(cfg, queryType) {
  const { cityId, apiKey, apiHost, amapCity, amapKey } = cfg;
  const timeInfo = cstNow();
  if (queryType === 'time') return formatTimeReply();

  let realtime = null;
  let forecast = null;

  if (apiKey && apiHost) {
    const data = await callQweather('now', cityId, apiKey, apiHost);
    if (data) {
      realtime = parseQweatherNow(data);
      const fdata = await callQweather('3d', cityId, apiKey, apiHost);
      if (fdata) forecast = parseQweatherForecast(fdata);
    }
  }

  if (realtime === null && amapKey && amapCity) {
    realtime = await callAmapWeather(amapCity, amapKey);
    if (realtime) forecast = await callAmapForecast(amapCity, amapKey);
  }

  if (realtime === null) {
    return formatTimeReply() + ' 天气信息这会儿查不着，等会儿再试试。';
  }

  const period = timePeriodDesc(timeInfo);
  const timeStr = timeInfo.minute === 0 ? `${timeInfo.hour}点整` : `${timeInfo.hour}点${String(timeInfo.minute).padStart(2, '0')}分`;
  const lines = [
    `现在是${period}${timeStr}，${timeInfo.year}年${timeInfo.month}月${timeInfo.day}号${timeInfo.weekday}。`,
    `外面天气：${realtime.text}，温度${realtime.temp}度，体感${realtime.feels_like}度。`,
  ];

  const windScaleStr = String(realtime.wind_scale ?? '0');
  const windScale = /^\d+$/.test(windScaleStr) ? parseInt(windScaleStr, 10) : 0;
  if (windScale >= 4) {
    lines.push(`风不小，${realtime.wind_dir}风${windScale}级，走路注意脚下。`);
  }

  const rainTip = rainAdvice(realtime.text);
  if (rainTip) lines.push(rainTip);

  const dressTip = dressAdvice(realtime.temp);
  if (dressTip) lines.push(dressTip);

  const humidity = realtime.humidity || '';
  const h = parseInt(humidity, 10);
  if (!Number.isNaN(h)) {
    if (h >= 80) lines.push('外面潮乎乎的，关节不好的话注意保暖。');
    else if (h <= 20) lines.push('天干得很，多喝点水，抹点润肤的。');
  }

  if (forecast && forecast.length >= 1) {
    lines.push('往后几天的天气：');
    for (const day of forecast) {
      const m = /^\d{4}-(\d{2})-(\d{2})/.exec(day.date);
      const dateLabel = m ? `${parseInt(m[1], 10)}月${parseInt(m[2], 10)}号` : day.date;
      let dayDesc = `${dateLabel} ${day.text_day}，${day.temp_min}到${day.temp_max}度`;
      if (['雨', '雪'].some((kw) => day.text_day.includes(kw))) dayDesc += '，出门记得带伞';
      lines.push(dayDesc);
    }
  }

  return lines.join('\n');
}

/** 供对话管线调用的入口（移植自 get_weather_context）。 */
export async function getWeatherContext(userInput, cfg) {
  const qtype = detectQueryType(userInput);
  if (!qtype) return '';

  if (qtype === 'time') {
    return (
      '[系统提示] 老人在问时间。以下是准确的当前时间，' +
      '请用胖墩儿的语气自然地告诉老人。\n\n' +
      `${formatTimeReply()}\n\n` +
      `老人说：${userInput}`
    );
  }

  const hasQweather = Boolean(cfg.apiKey && cfg.apiHost);
  const hasAmap = Boolean(cfg.amapKey && cfg.amapCity);
  if (!hasQweather && !hasAmap) return '';

  const reply = await buildWeatherReply(cfg, 'weather');
  if (!reply) return '';

  return (
    '[系统提示] 老人问的是时间/天气问题。以下是核实过的实时信息，' +
    '请用胖墩儿的口语化风格（短句、亲切、像拉家常）讲给老人听，' +
    '可以加上一两句关心的话。不要直接背诵，用你自己的话自然地说出来。\n\n' +
    `${reply}\n\n` +
    `老人说：${userInput}`
  );
}