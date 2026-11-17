/**
 * 胖墩儿 AI 智能体 — 紧急呼救处理（最高优先级）
 * 忠实移植自 backend/emergency_handler.py。
 * 触发词与分组一字未改；外拨电话在 Web 版降级为 tel: 一键拨号 + 事件记录。
 */

export const EMERGENCY_KEYWORDS = [
  '救命', '来人', '来人啊', '快人来',
  '摔倒了', '摔倒', '跌倒了', '跌倒', '摔了',
  '不行了', '出事了', '不好了',
  '头晕', '有点晕', '晕得', '晕过去了',
  '难受得要命', '喘不上气', '透不过气',
  '动不了', '起不来', '站不起来',
  '流血', '受伤', '好疼', '疼死了',
];

export const EMERGENCY_GROUP_MAP = {
  摔倒类: ['摔倒了', '摔倒', '跌倒了', '跌倒', '摔了', '起不来', '站不起来', '动不了'],
  呼救类: ['救命', '来人', '来人啊', '快来人', '出事了', '不好了', '不行了'],
  身体不适类: ['头晕', '有点晕', '晕得', '晕过去了', '难受得要命', '喘不上气', '透不过气', '流血', '受伤', '好疼', '疼死了'],
};

export function detectEmergency(text) {
  const s = String(text || '');
  for (const kw of EMERGENCY_KEYWORDS) {
    if (s.includes(kw)) {
      for (const [cat, kws] of Object.entries(EMERGENCY_GROUP_MAP)) {
        if (kws.includes(kw)) {
          return { is_emergency: true, trigger_word: kw, category: cat };
        }
      }
      return { is_emergency: true, trigger_word: kw, category: '未知' };
    }
  }
  return { is_emergency: false, trigger_word: '', category: '' };
}

function nowString() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function buildEmergencyResponse(user, emergency) {
  const userName = user.nickname || user.username || '老人家';
  const contactName = user.emergency_contact_name || '';
  const contactPhone = user.emergency_contact_phone || '';

  let contactInfo = '';
  if (contactName && contactPhone) {
    contactInfo = `你的紧急联系人是${contactName}，电话是${contactPhone}。`;
  } else if (contactPhone) {
    contactInfo = `你的紧急联系电话是${contactPhone}。`;
  }

  const message =
    `${userName}，别着急，胖墩儿在这儿陪着你呢。` +
    `${contactInfo} 你先慢慢坐下来，深呼吸，我帮你记下来了。`;
  const alert =
    `⚠️  紧急提醒 ⚠️\n\n请立即联系紧急联系人！\n\n${contactName}\n电话：${contactPhone}`;
  const voiceText =
    `紧急提醒！${userName}说了紧急的话。` +
    `紧急联系人是${contactName}，电话是${contactPhone}。请立即联系！`;

  const eResp = {
    message,
    alert,
    contact_name: contactName,
    contact_phone: contactPhone,
    voice_text: voiceText,
    // Web 版没有外拨服务：状态如实标注，前端展示一键拨号按钮。
    call_status: contactPhone ? 'one_tap_dial' : 'no_contact',
    sms_status: contactPhone ? 'event_logged' : 'no_contact',
    timestamp: nowString(),
  };

  return {
    reply: eResp.message,
    emotion: { level: 'emergency', keywords: [emergency.trigger_word || ''], has_emotion: true },
    emergency: eResp,
    is_emergency: true,
  };
}