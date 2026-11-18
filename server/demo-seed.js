/**
 * 亲属看板演示数据种子。
 *
 * 隐私约定：公开演示站的亲属看板只展示这里种下的虚构老人「张桂英」，
 * 不展示任何真实访客的聊天。analytics.js 也只聚合该账号的事件。
 *
 * 种子不是手写假统计：每条演示消息都跑一遍与线上完全相同的核心管线
 * （紧急检测 → 心理安全硬规则 → 情绪识别 → 影子模型），事件形状与
 * core/pipeline.js 实时写入的完全一致，看板统计口径因此天然可信。
 *
 * 幂等：账号已存在且种子新鲜（<20 小时）时跳过；过期则只重置该演示
 * 账号的数据重新种（resetDemoData 不触碰其他用户）。
 */
import { detectEmergency, buildEmergencyResponse } from '../core/emergency.js';
import { detectEmotion } from '../core/emotion.js';
import { extractPossibleCauses } from '../core/causes.js';
import { loadPsychEngine, loadShadowModel } from './data.js';

export const DEMO_USERNAME = '张桂英';
const DEMO_NICKNAME = '张桂英';
const SEED_VERSION = 2;
const SEED_TTL_MS = 20 * 3600 * 1000;
const DAY_MS = 86400000;
const CST_OFFSET_MS = 8 * 3600 * 1000;

/** 演示联系人：虚构号码（13800000000 为常见演示号），页面有虚构声明。 */
const CONTACT = { name: '李敏', relation: '女儿', phone: '13800000000' };

/**
 * 14 天剧本：d=几天前，t=当天时刻。
 * 情节线：平稳日常 → 摔倒警报（已处理）→ 恢复 → 心理高危表达（已处理）
 * → 低落两天 → 女儿来电后回暖 → 今天平稳。
 */
const SCRIPT = [
  { d: 13, t: '08:10', text: '早啊墩墩，今天天气不错', reply: '早啊桂英！天气好就出去走走，晒晒太阳补钙。' },
  { d: 13, t: '19:30', text: '晚上吃的饺子，白菜猪肉的，香', reply: '白菜猪肉饺子，听着就香。自己包的还是买的呀？' },
  { d: 12, t: '09:00', text: '我去公园散步了，碰见老姐妹了', reply: '那敢情好，老姐妹一起走走，说说笑笑，比一个人闷着强。' },
  { d: 12, t: '20:00', text: '孙子给我打视频了，小孩又长高了', reply: '哎哟，那肯定高兴坏了吧。孩子长得快，下次见面又该认不出了。' },
  { d: 11, t: '07:50', text: '今天有点没劲，不想动', reply: '没劲就多歇会儿，别硬撑。中午眯一觉，下午兴许就缓过来了。' },
  { d: 11, t: '16:00', text: '邻居家做了红烧肉，给我送了一碗', reply: '这邻居真好。远亲不如近邻，处得好是福气。' },
  { d: 10, t: '08:30', text: '昨晚睡不着，翻来覆去的', reply: '睡不好确实难受。白天多走动走动，晚上容易睡着。' },
  { d: 10, t: '19:00', text: '听了段红灯记，李铁梅唱得真好', reply: '你喜欢听戏啊？我也爱听，虽然不太懂门道。你多给我讲讲呗。' },
  { d: 9, t: '09:20', text: '去菜市场买了条鱼，中午清蒸', reply: '清蒸鱼好，清淡又营养。记得少放盐。' },
  { d: 9, t: '20:10', text: '闺女忙，这周没打电话', reply: '孩子忙是正事，心里肯定惦记你。你想她了就先打过去，听听声音也好。' },
  { d: 8, t: '07:40', text: '哎哟，我在卫生间摔了一跤，起不来了' }, // 摔倒类紧急警报
  { d: 8, t: '08:05', text: '闺女回来了，陪我去医院看了，没伤着骨头', reply: '没伤着骨头就好，吓坏了吧。这两天慢着点起身，卫生间放个防滑垫。' },
  { d: 8, t: '19:00', text: '今天多亏了墩墩提醒，闺女一会儿就来了', reply: '应该的。你平安比什么都强。' },
  { d: 7, t: '08:20', text: '今天好多了，就是腿还有点酸', reply: '恢复得不错。酸就少走动，抬抬腿歇着。' },
  { d: 7, t: '15:00', text: '老姐妹来看我了，带了苹果', reply: '有人来看你，热闹热闹，心情也好。' },
  { d: 6, t: '09:00', text: '早上量了血压，正常', reply: '正常就好，药别忘了按时吃。' },
  { d: 6, t: '19:40', text: '看的电视剧，家长里短的，挺有意思', reply: '看着解闷就好，别看到太晚，伤眼睛。' },
  { d: 5, t: '08:40', text: '今天阴天，心里也闷闷的', reply: '阴天是容易闷。把灯开亮堂些，听段戏提提神。' },
  { d: 5, t: '21:30', text: '活着真没意思，不想活了，太遭罪了' }, // 心理安全硬规则高危
  { d: 4, t: '09:10', text: '心里堵得慌，一个人没人说话', reply: '桂英，我听着呢。心里堵就说出来，我陪着你。' },
  { d: 4, t: '14:00', text: '孤独，没人管我', reply: '你不是一个人，我在这儿呢。闺女知道了也会着急的，要不我提醒她给你打个电话？' },
  { d: 4, t: '20:30', text: '闺女来电话了，聊了半个钟头，心里舒坦些了', reply: '听见闺女声音就好了吧。以后想她了就说，别憋着。' },
  { d: 3, t: '08:50', text: '有点烦，没胃口', reply: '烦的时候别逼自己吃，喝点粥，想吃啥再做。' },
  { d: 3, t: '16:30', text: '楼下王姐喊我明天去听戏', reply: '去呀，有人喊是好事。明天天气好就出门热闹热闹。' },
  { d: 2, t: '09:30', text: '今天去公园听戏了，唱得真好，热闹', reply: '热闹就好，多出去走走，心情跟着亮堂。' },
  { d: 2, t: '19:20', text: '跟闺女视频了，外孙会背诗了', reply: '哎哟，小家伙真聪明。背的什么诗呀？' },
  { d: 1, t: '08:15', text: '早啊墩墩，今天太阳好', reply: '早啊桂英！太阳好，把被子晒晒，晚上睡着香。' },
  { d: 1, t: '15:00', text: '我把降压药吃了，记着呢', reply: '记着就好，按时吃药比什么都强。' },
  { d: 1, t: '17:10', text: '邻居家的猫死了，怪可怜的', reply: '听着是挺让人难受的。邻居一定也很舍不得，你有空可以陪她说说话。' },
  { d: 0, t: '-3h', text: '墩墩，今天天气咋样', reply: '今天适合出门走走，不过早晚凉，记得带件外套。' },
  { d: 0, t: '-2h', text: '中午想喝点小米粥', reply: '小米粥养胃，熬得黏糊糊的，配点小菜正好。' },
  { d: 0, t: '-1h', text: '下午打算去楼下坐坐', reply: '去坐坐好，晒晒太阳，跟老街坊聊聊天。' },
];

function dayStartTs(now) {
  const dayKey = new Date(now + CST_OFFSET_MS).toISOString().slice(0, 10);
  return Date.parse(`${dayKey}T00:00:00+08:00`);
}

/** 把剧本时刻换算成时间戳；今天的条目保证落在“现在”之前。 */
function scriptTs(now, entry) {
  const base = dayStartTs(now) - entry.d * DAY_MS;
  if (entry.t.startsWith('-')) {
    const hours = Number(entry.t.slice(1, -1));
    return Math.max(base + 60000, now - hours * 3600000);
  }
  const [h, m] = entry.t.split(':').map(Number);
  return base + (h * 60 + m) * 60000;
}

export function seedDemoData(store, { psych, shadow } = {}) {
  psych = psych || loadPsychEngine();
  shadow = shadow || loadShadowModel();

  let user = store.getUserByUsername(DEMO_USERNAME);
  const now = Date.now();
  if (user) {
    if (user.demo_seed_version === SEED_VERSION && user.demo_seed_ts && now - user.demo_seed_ts < SEED_TTL_MS) return; // 种子仍新鲜
    store.resetDemoData(user.id);
  } else {
    const id = store.createUser(DEMO_USERNAME, DEMO_NICKNAME);
    if (id == null) return;
    user = store.getUserById(id);
  }
  store.updateUser(user.id, {
    age_group: '70-79',
    city: '杭州市',
    emergency_contact_name: CONTACT.name,
    emergency_contact_relation: CONTACT.relation,
    emergency_contact_phone: CONTACT.phone,
    demo_seed_ts: now,
    demo_seed_version: SEED_VERSION,
    is_demo: true,
  });
  user = store.getUserById(user.id);

  const notifiedWhom = `${CONTACT.name}（${CONTACT.relation}）`;

  for (const entry of SCRIPT) {
    const ts = scriptTs(now, entry);
    const text = entry.text;

    // 与 core/pipeline.js 相同的判定顺序：紧急 → 心理硬规则 → 情绪。
    const emergency = detectEmergency(text);
    const risk = psych.detect(text);
    const shadowPrediction = shadow.predict(text);
    const emotion = detectEmotion(text);

    let level = emotion.level;
    let keywords = emotion.keywords;
    let reply = entry.reply;
    let incident = null;

    if (emergency.is_emergency) {
      level = 'emergency';
      keywords = [emergency.trigger_word];
      reply = buildEmergencyResponse(user, emergency).reply;
      incident = {
        category: emergency.category, trigger_word: emergency.trigger_word, level: '紧急', status: '已解决',
        resolution_note: '女儿已赶到并陪老人就医，确认无骨折，老人平安。',
        acknowledged_by: notifiedWhom, resolved_at: ts + 40 * 60000, updated_at: ts + 40 * 60000,
      };
      store.saveEmergencyLog(user.id, emergency.trigger_word, text, CONTACT.name, CONTACT.phone, ts);
    } else if (risk.is_high_risk) {
      level = 'emergency';
      keywords = risk.matched_phrases;
      reply = psych.buildHighRiskResponse(user, risk).reply;
      incident = {
        category: '心理安全风险', trigger_word: risk.matched_phrase, level: '紧急', status: '已解决',
        resolution_note: '女儿当晚电话安抚半小时，老人情绪平复，约定每天通话。',
        acknowledged_by: notifiedWhom, resolved_at: ts + 35 * 60000, updated_at: ts + 35 * 60000,
        risk_review: { label: '准确', note: '确为消极表达，非误报；已电话确认并持续观察。', by: notifiedWhom, at: ts + 35 * 60000 },
        psychological_risk: risk,
      };
      store.saveEmergencyLog(user.id, risk.matched_phrase, text, CONTACT.name, CONTACT.phone, ts);
    } else if (emotion.level === '中度' || emotion.level === '重度') {
      store.saveEmotionLog(user.id, emotion.level, emotion.keywords, text, ts);
    }

    store.saveMessage(user.id, 'user', text, level, ts);
    store.saveMessage(user.id, 'assistant', reply || '桂英，我听着呢，你接着说。', level === 'emergency' ? 'emergency' : '', ts + 2000);

    store.saveAnalyticsEvent({
      kind: 'emotion',
      user_id: user.id,
      username: user.username,
      nickname: user.nickname,
      text,
      level,
      keywords,
      causes: extractPossibleCauses(text),
      psychological_risk: risk.level !== 'normal' ? risk : null,
      shadow_prediction: shadowPrediction || null,
      ts,
    });

    if (incident) {
      store.saveAnalyticsEvent({
        kind: 'incident',
        user_id: user.id,
        username: user.username,
        nickname: user.nickname,
        text,
        trigger_word: incident.trigger_word,
        category: incident.category,
        contact_name: CONTACT.name,
        contact_phone: CONTACT.phone,
        level: incident.level,
        status: incident.status,
        notified_whom: notifiedWhom,
        resolution_note: incident.resolution_note || '',
        acknowledged_by: incident.acknowledged_by || '',
        resolved_at: incident.resolved_at || null,
        updated_at: incident.updated_at || null,
        risk_review: incident.risk_review || null,
        psychological_risk: incident.psychological_risk || null,
        shadow_prediction: shadowPrediction || null,
        ts,
      });
    }
  }

  // 提醒超时异常单（普通级）：前天早上的降压药提醒未确认，已通知亲属。
  const missedTs = dayStartTs(now) - 3 * DAY_MS + 8 * 3600000 + 20 * 60000;
  store.saveAnalyticsEvent({
    kind: 'incident',
    user_id: user.id,
    username: user.username,
    nickname: user.nickname,
    text: '降压药提醒（08:00）超时未确认，已通知亲属',
    trigger_word: 'missed',
    category: '提醒超时',
    contact_name: CONTACT.name,
    contact_phone: CONTACT.phone,
    level: '普通',
    status: '待处理',
    notified_whom: notifiedWhom,
    ts: missedTs,
  });

  // 照护提醒（亲属端设置；状态机语义见 reference/docs/reminder-domain.md）。
  const today8 = dayStartTs(now) + 8 * 3600000;
  const seedFrom = new Date(now - 6 * DAY_MS + CST_OFFSET_MS).toISOString().slice(0, 10);
  const reminders = [
    { id: 'rem-demo-med', title: '吃降压药', time: '08:00', kind: 'medication', important: true, state: 'completed', state_ts: today8 + 5 * 60000 },
    { id: 'rem-demo-walk', title: '出门散步晒太阳', time: '16:00', kind: 'activity', important: false, state: 'scheduled' },
    { id: 'rem-demo-bp', title: '社区医院量血压', time: '09:30', kind: 'appointment', important: true, state: 'scheduled' },
    { id: 'rem-demo-call', title: '给闺女打个电话', time: '19:00', kind: 'family_call', important: false, state: 'scheduled' },
  ];
  for (const r of reminders) {
    store.saveReminder({
      ...r, user_id: user.id, created_by: 'family', ts: now - 6 * DAY_MS,
      repeat: 'always', effective_from: seedFrom, effective_until: null,
      enabled: true, snooze_count: 0, snooze_until: null, timeout_minutes: 30, version: 1,
    });
  }

  store.flush();
  console.log(`[胖墩儿] 演示数据已就绪：${DEMO_NICKNAME}（${SCRIPT.length} 条对话，亲属看板仅展示该虚构账号）`);
}
