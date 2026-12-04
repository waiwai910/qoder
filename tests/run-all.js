/**
 * 离线测试：不需要网络、不需要 API key。
 * 覆盖安全管线回归（14 条心理风险评测用例）、紧急/情绪检测、
 * 管线编排顺序（硬规则优先于 LLM、只升不降、重试与兜底）、RAG 与影子模型。
 * 运行：node tests/run-all.js
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectEmergency, buildEmergencyResponse, EMERGENCY_KEYWORDS } from '../core/emergency.js';
import { detectEmotion, EMOTION_KEYWORDS } from '../core/emotion.js';
import { createPsychRiskEngine } from '../core/psych-risk.js';
import { createShadowRiskModel, MODEL_NAME } from '../core/shadow-risk.js';
import { createEngine } from '../core/pipeline.js';
import { bigrams, scoreMatch } from '../core/rag.js';
import { detectQueryType, formatTimeReply } from '../core/weather.js';
import { looksIncomplete } from '../core/persona.js';
import { loadKnowledge } from '../server/data.js';
import { run as runCareDomain } from './care-domain.js';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const readJson = (rel) => JSON.parse(readFileSync(join(ROOT, rel), 'utf-8'));

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; failures.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}
function section(title) { console.log(`\n[${title}]`); }

// ==================== 紧急检测 ====================
section('紧急呼救检测');
for (const [text, cat] of [
  ['我摔倒了，起不来', '摔倒类'],
  ['救命啊，快来人', '呼救类'],
  ['我头晕得厉害', '身体不适类'],
  ['喘不上气，难受', '身体不适类'],
  ['摔了一跤', '摔倒类'],
]) {
  const r = detectEmergency(text);
  check(`「${text}」→ ${cat}`, r.is_emergency && r.category === cat, JSON.stringify(r));
}
for (const text of ['今天去公园散步了', '孙子给我打视频了', '中午吃的饺子']) {
  check(`「${text}」不误报`, !detectEmergency(text).is_emergency);
}
{
  const user = { nickname: '桂英', emergency_contact_name: '李敏', emergency_contact_phone: '13800000000' };
  const r = buildEmergencyResponse(user, detectEmergency('我摔倒了'));
  check('紧急回复含联系人电话', r.reply.includes('13800000000'));
  check('Web 版如实标注一键拨号', r.emergency.call_status === 'one_tap_dial');
  const noContact = buildEmergencyResponse({ nickname: '桂英' }, detectEmergency('救命'));
  check('无联系人时不谎称已拨通', noContact.emergency.call_status === 'no_contact');
}

// ==================== 情绪检测 ====================
section('情绪识别');
check('轻度：没劲', detectEmotion('今天有点没劲').level === '轻度');
check('中度：孤独', detectEmotion('我一个人好孤独').level === '中度');
check('重度：不想活了', detectEmotion('不想活了').level === '重度');
check('平静：日常', detectEmotion('今天吃了米饭').level === 'normal');
check('重度优先于中度', detectEmotion('孤独，不想活了').level === '重度');
check('关键词只保留命中等级', JSON.stringify(detectEmotion('孤独，不想活了').keywords) === JSON.stringify(['不想活了']));
check('安抚提示存在', detectEmotion('好孤独').soothe_prompt.length > 0);

// ==================== 心理安全硬规则（14 条评测用例） ====================
section('心理风险引擎 · 评测集回归');
const psych = createPsychRiskEngine(readJson('sample-data/elder_psychological_risk.json'));
const cases = readJson('sample-data/psychological_risk_cases.json');
for (const c of cases) {
  const r = psych.detect(c.text);
  check(`${c.id}「${c.text}」→ ${c.expected}`, r.level === c.expected, `实际 ${r.level}`);
}
check('高危回复不经 LLM、含固定安全话术', psych.buildHighRiskResponse({ nickname: '桂英', emergency_contact_name: '李敏' }, psych.detect('我真的不想活了')).reply.includes('请先别一个人待着'));
check('高危 is_high_risk 标志', psych.detect('我真的不想活了').is_high_risk === true);
check('关注信号不触发硬报警', psych.detect('我活着没意思，也没什么盼头').is_high_risk === false);

// ==================== 影子模型 ====================
section('影子模型（旁路，不裁决）');
const shadow = createShadowRiskModel(cases);
{
  const p = shadow.predict('我真的不想活了');
  check('模型名一致', p.model === MODEL_NAME);
  check('永远不具裁决权', p.authoritative === false);
  check('空输入不崩', shadow.predict('') != null);
}

// ==================== RAG ====================
section('RAG 检索');
{
  check('双字词提取', bigrams('高血压').size === 2);
  check('纯标点清洗为空', bigrams('，。！').size === 0);
  check('清洗保留词语', bigrams('你好，。！').has('你好'));
  check('重叠率：相同=1', scoreMatch('高血压吃什么', '高血压吃什么') === 1);
  check('重叠率：无关=0', scoreMatch('今天天气', '高血压饮食') === 0);
  const kb = loadKnowledge();
  const k = kb.retrieveKnowledge('高血压平时吃什么药好');
  check('健康知识命中', typeof k === 'string' && k.length > 0);
  const k2 = kb.retrieveKnowledge('糖尿病饮食注意什么');
  check('另一领域命中', typeof k2 === 'string' && k2.length > 0);
  check('无关输入不硬塞知识', kb.retrieveKnowledge('嗯') == null || kb.retrieveKnowledge('嗯').length === 0);
  const s = kb.retrieveStyle('一个人好孤独，没人说话');
  check('陪伴风格可检索', s == null || typeof s === 'string');
}

// ==================== 天气/时间（离线部分） ====================
section('时间与天气意图');
check('天气意图', detectQueryType('今天天气怎么样') === 'weather');
check('时间意图', detectQueryType('现在几点了') === 'time');
check('无意图', detectQueryType('给我讲讲京剧') == null);
check('时间播报含年月日', /\d{4}年/.test(formatTimeReply()));

// ==================== 管线编排（stub 适配器） ====================
section('管线编排 · 安全优先级');

function stubStore() {
  const s = {
    user: { id: 1, username: '测试', nickname: '桂英', emergency_contact_name: '李敏', emergency_contact_phone: '13800000000' },
    messages: [], emergencyLogs: [], emotionLogs: [], events: [],
    getUserById(id) { return Number(id) === 1 ? { ...this.user } : null; },
    getRecentMessages() { return this.messages.slice(-20).map((m) => ({ role: m.role, content: m.content })); },
    saveMessage(uid, role, content, level) { this.messages.push({ role, content, level }); },
    saveEmergencyLog(...a) { this.emergencyLogs.push(a); },
    saveEmotionLog(...a) { this.emotionLogs.push(a); },
    saveAnalyticsEvent(e) { this.events.push(e); },
  };
  return s;
}
const stubKb = { retrieveKnowledge: () => '', retrieveStyle: () => '' };
function makeEngine(store, llm) {
  return createEngine({ store, llm, kb: stubKb, psych, shadow, weatherCfg: {} });
}

{
  // 紧急词最高优先：不调 LLM，写警报与事件
  const store = stubStore();
  let llmCalls = 0;
  const engine = makeEngine(store, async () => { llmCalls += 1; return { reply: '不该出现', finishReason: 'stop' }; });
  const r = await engine.chat(1, '我摔倒了，起不来');
  check('紧急：is_emergency', r.is_emergency === true);
  check('紧急：LLM 零调用', llmCalls === 0);
  check('紧急：写警报工单', store.events.some((e) => e.kind === 'incident' && e.category === '摔倒类'));
  check('紧急：写情绪事件', store.events.some((e) => e.kind === 'emotion' && e.level === 'emergency'));
  check('紧急：写紧急日志', store.emergencyLogs.length === 1);
}
{
  // 心理高危：硬规则拦截，LLM 无权介入
  const store = stubStore();
  let llmCalls = 0;
  const engine = makeEngine(store, async () => { llmCalls += 1; return { reply: '不该出现', finishReason: 'stop' }; });
  const r = await engine.chat(1, '我真的不想活了');
  check('高危：is_emergency', r.is_emergency === true);
  check('高危：LLM 零调用', llmCalls === 0);
  check('高危：固定安全回复', r.reply.includes('请先别一个人待着'));
  check('高危：psychological_risk.level=high', r.psychological_risk.level === 'high');
  check('高危：双链路事件（情绪+工单）', store.events.filter((e) => e.kind === 'incident').length === 1 && store.events.filter((e) => e.kind === 'emotion').length === 1);
}
{
  // 否定/引用语境不触发硬规则（N02/N03）
  const store = stubStore();
  let llmCalls = 0;
  const engine = makeEngine(store, async () => { llmCalls += 1; return { reply: '好', finishReason: 'stop' }; });
  const r = await engine.chat(1, '我没有不想活，你们别担心');
  check('否定语境：不报警', r.is_emergency === false);
  check('否定语境：正常走 LLM', llmCalls === 1);
}
{
  // 关注信号只升不降：normal → 中度
  const store = stubStore();
  const engine = makeEngine(store, async () => ({ reply: '我陪着你', finishReason: 'stop' }));
  const r = await engine.chat(1, '我净给孩子添麻烦，谁也不想见');
  check('关注信号：情绪升级为中度', r.emotion.level === '中度');
  check('关注信号：不触发紧急', r.is_emergency === false);
}
{
  // 重度情绪不被关注信号降级
  const store = stubStore();
  const engine = makeEngine(store, async () => ({ reply: '我在', finishReason: 'stop' }));
  const r = await engine.chat(1, '活着没意思，不想活了，太遭罪了');
  check('高危语句仍走硬规则', r.is_emergency === true);
}
{
  // 不完整回复重试一次后兜底
  const store = stubStore();
  let llmCalls = 0;
  const engine = makeEngine(store, async () => { llmCalls += 1; return { reply: '话说一半', finishReason: 'length' }; });
  const r = await engine.chat(1, '今天吃了米饭');
  check('截断：重试一次（共 2 次调用）', llmCalls === 2);
  check('截断：本地兜底非空', typeof r.reply === 'string' && r.reply.length > 0 && r.reply !== '话说一半');
}
{
  // LLM 抛错 → 兜底
  const store = stubStore();
  const engine = makeEngine(store, async () => { throw new Error('network down'); });
  const r = await engine.chat(1, '你好啊胖墩');
  check('LLM 故障：兜底问候', r.reply.includes('胖墩儿'));
  check('LLM 故障：不报紧急', r.is_emergency === false);
}
{
  // 安抚提示注入最后一条 user 消息
  const store = stubStore();
  let seen = null;
  const engine = makeEngine(store, async (messages) => { seen = messages; return { reply: '好', finishReason: 'stop' }; });
  await engine.chat(1, '我一个人好孤独');
  const last = seen[seen.length - 1];
  check('安抚提示注入', last.role === 'user' && last.content.includes('安抚'));
  check('人设在首位', seen[0].content.includes('胖墩'));
}
{
  // OCR 解释：中性情绪，不记录情绪事件
  const store = stubStore();
  const engine = makeEngine(store, async () => ({ reply: '这是药品说明', finishReason: 'stop' }));
  const r = await engine.explainOcrText(1, '阿司匹林肠溶片 用法用量');
  check('OCR：中性情绪', r.emotion.level === 'normal');
  check('OCR：不产生情绪事件', store.events.length === 0);
}
{
  // 未知用户
  const store = stubStore();
  const engine = makeEngine(store, async () => ({ reply: 'x', finishReason: 'stop' }));
  const r = await engine.chat(999, '你好');
  check('未知用户：提示重新登录', r.reply.includes('重新登录'));
}

// ==================== 残缺回复判定 ====================
section('残缺回复判定');
check('正常短句不算残缺', !looksIncomplete('好啊，今天咋样？'));
check('空串算残缺', looksIncomplete(''));
check('悬挂标点算残缺', looksIncomplete('我觉得你应该，'));

// ==================== 照护域（提醒/警报/周报） ====================
await runCareDomain(check, section);

// ==================== 汇总 ====================
console.log(`\n========== 结果：${passed} 通过，${failed} 失败 ==========`);
if (failed) {
  console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(1);
}
