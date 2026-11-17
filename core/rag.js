/**
 * 胖墩儿 AI 智能体 — 知识检索（RAG）与风格检索
 * 忠实移植自 backend/agent_engine.py 的知识检索/风格检索部分：
 * 领域触发词、七种语料格式归一化、双字词重叠率打分、Top3 知识 / Top1 风格。
 */

// 领域 → 触发关键词（命中任一关键词 → 检索该领域文件）
export const CATEGORY_TRIGGERS = {
  心血管健康: [
    '血压', '高血压', '血管', '心脏', '心梗', '心衰', '中风', '脑梗', '脑出血',
    '血脂', '胆固醇', '甘油三酯', '斑块', '动脉', '冠心病', '瓣膜', '血栓',
    '胸闷', '心悸', '降压药', '他汀', '阿司匹林', '起搏器',
  ],
  癌症防治: [
    '癌', '肿瘤', '肺结节', '化疗', '放疗', '靶向', '活检',
    '乳腺', '食管', '胃镜', '肠镜', '肝癌', '肺癌', '膀胱', '前列腺',
    'PSA', '肿瘤标志物', '基因检测', '转移', '复发',
  ],
  中医与饮食养生: [
    '中医', '中药', '上火', '体虚', '补肾', '养肝', '健脾', '养心', '润肺',
    '茶饮', '食疗', '穴位', '按摩', '经络', '针灸',
    '枸杞', '菊花', '姜', '陈皮', '山药', '黄芪', '当归', '党参',
    '养生', '调理', '进补', '清火', '祛湿', '泡脚', '药膳',
    '春天', '夏天', '秋天', '冬天', '换季', '时令', '清明',
    '醋', '藿香', '正气水', '丹参', '中成药',
    '睡眠', '失眠', '睡不着', '入睡', '醒了', '多梦',
  ],
  老年常见病: [
    '关节', '膝盖', '骨', '骨质疏松', '骨折', '腰疼', '腿疼',
    '痴呆', '记性', '忘事', '阿尔茨海默', '认知',
    '耳鸣', '眼睛', '视力', '白内障', '老花', '干眼',
    '结核', '低烧', '盗汗',
    '头痛', '偏头痛', '眩晕', '颈椎',
    '带状疱疹', '淋巴', '免疫力', '抵抗力',
    '老年人', '肌少', '老年科',
    '骨科', '关节',
  ],
  京剧: [
    '戏', '京剧', '戏曲', '唱戏', '听戏', '看戏', '戏班',
    '梅兰芳', '程砚秋', '孟小冬', '马连良', '谭富英', '荀慧生', '尚小云',
    '生旦净末丑', '青衣', '老生', '花脸', '票友', '京胡', '锣鼓',
    '红灯记', '沙家浜', '智取', '样板戏', '贵妃醉酒', '霸王别姬',
    '昆曲', '梨园', '堂会',
  ],
  养生健康: [
    '吃药', '药方', '说明书', '副作用', '处方', '停药', '药量',
    '忘吃药', '吃错药', '过期药', '胶囊', '药片', '药水', '药膏',
    '医嘱', '遵医嘱', '换药', '配药', '拿药',
    '药箱', '备药', '存药', '药品储存', '急救箱',
    '保健品', '偏方', '秘方', '假药', '祖传',
    '血糖', '糖尿病', '胰岛素', '控糖', '低血糖', '降糖',
    '糖化', '测血糖', '打胰岛素', '糖友',
    '不舒服', '看病', '挂号', '体检', '复查',
  ],
  兴趣爱好: [
    '钓鱼', '鱼竿', '鱼线', '鱼漂', '浮漂', '鱼饵', '打窝',
    '钓竿', '抄网', '调漂', '抛竿', '海钓', '手竿',
    '养花', '花盆', '土壤', '换盆', '浇水', '施肥', '绿植',
    '盆栽', '兰花', '月季', '多肉', '君子兰', '种花', '花土',
  ],
  健康之路: [
    '营养', '蛋白质', '维生素', '补钙', '钙片', '肉类', '蔬菜',
    '水果', '吃素', '粗粮', '膳食', '清淡', '食谱',
    '运动', '锻炼', '散步', '走路', '步', '跑步', '太极', '广场舞',
    '健身', '活动', '久坐', '晒太阳', '戒烟', '戒酒', '喝酒',
    '体检', '复查', '挂号', '看病', '急诊', '症状', '发烧',
    '咳嗽', '拉肚子', '便秘', '头晕', '乏力', '消瘦',
    '养生', '食疗', '保健', '长寿', '延缓衰老', '衰老', '抗氧化',
  ],
};

/** 去除原始输入中的标注前缀与转录分隔符（移植自 _clean_input）。 */
export function cleanInput(text) {
  let t = String(text || '');
  t = t.replace(/^(原始口语|材料|老人讲到|老人说)[：:]\s*/, '');
  t = t.replace(/ \/ /g, ' ').replace(/\//g, ' ');
  return t.trim();
}

/** 检测单条数据格式，统一转换为 {user, assistant}（移植自 _normalize_entry，7 种格式）。 */
export function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;

  if ('conversation' in entry) {
    const conv = entry.conversation;
    if (Array.isArray(conv) && conv.length > 0) {
      return { user: conv[0].user || '', assistant: conv[0].assistant || '' };
    }
  }

  if ('question' in entry && 'answer' in entry) {
    return { user: entry.question, assistant: entry.answer };
  }

  const task = entry['任务'] || entry.task;
  if (task && typeof task === 'object') {
    const user = task['输入'] || task.input || '';
    const assistant = task['输出'] || task.output || '';
    if (user && assistant) return { user: cleanInput(user), assistant };
  }

  if ('input' in entry && 'output' in entry) {
    return { user: cleanInput(entry.input), assistant: entry.output };
  }

  if ('标题' in entry && '知识内容' in entry) {
    const title = entry['标题'];
    const tags = (entry['标签'] || []).join(' ');
    const contentHead = String(entry['知识内容']).slice(0, 80);
    return { user: `${title} ${tags} ${contentHead}`, assistant: entry['知识内容'] };
  }

  if ('主题' in entry && '内容' in entry) {
    const topic = entry['主题'];
    const questions = (entry['适用问题'] || []).join(' ');
    const keywords = (entry['关键词'] || []).join(' ');
    const contentHead = String(entry['内容']).slice(0, 80);
    return { user: `${topic} ${questions} ${keywords} ${contentHead}`, assistant: entry['内容'] };
  }

  if ('知识内容' in entry && '检索标签' in entry) {
    const topic = entry['主题'] || '';
    const tags = (entry['检索标签'] || []).join(' ');
    const contentHead = String(entry['知识内容']).slice(0, 80);
    return { user: `${topic} ${tags} ${contentHead}`, assistant: entry['知识内容'] };
  }

  return null;
}

/** 展开一个领域 JSON 的原始条目（含 dialog_list 展开）。 */
export function normalizeCategoryData(data) {
  const entries = [];
  for (const item of data) {
    if (item && typeof item === 'object' && 'dialog_list' in item) {
      for (const dialog of item.dialog_list) {
        const entry = normalizeEntry(dialog);
        if (entry) entries.push(entry);
      }
    } else {
      const entry = normalizeEntry(item);
      if (entry) entries.push(entry);
    }
  }
  return entries;
}

const PUNCT = '，。！？、；：\u201c\u201d\u2018\u2019（）【】《》…— \t\n\r,.';

/** 提取双字词集合（用于中文模糊匹配）。 */
export function bigrams(text) {
  let clean = '';
  for (const ch of String(text || '')) {
    if (!PUNCT.includes(ch)) clean += ch;
  }
  if (clean.length < 2) return new Set();
  const out = new Set();
  for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2));
  return out;
}

/** 双字词重叠率：用户输入与知识库问题的匹配度。 */
export function scoreMatch(userInput, question) {
  const uBi = bigrams(userInput);
  const qBi = bigrams(question);
  if (uBi.size === 0 || qBi.size === 0) return 0;
  let inter = 0;
  for (const g of uBi) if (qBi.has(g)) inter += 1;
  return inter / uBi.size;
}

/**
 * 知识库。categories: {领域名: [{user, assistant}]}；styleEntries: [{user, assistant}]。
 * 数据由运行环境（本地服务器 / Sites 函数）加载后注入，核心逻辑不依赖文件系统。
 */
export function createKnowledgeBase({ categories = {}, styleEntries = [] }) {
  function retrieveKnowledge(userInput) {
    const matched = new Set();
    for (const [category, triggers] of Object.entries(CATEGORY_TRIGGERS)) {
      if (triggers.some((kw) => userInput.includes(kw))) matched.add(category);
    }
    if (matched.size === 0) return '';

    const candidates = [];
    for (const category of matched) {
      for (const entry of categories[category] || []) {
        const score = scoreMatch(userInput, entry.user);
        if (score > 0) candidates.push([score, entry.user, entry.assistant]);
      }
    }
    if (candidates.length === 0) return '';

    candidates.sort((a, b) => b[0] - a[0]);
    const top = candidates.slice(0, 3);
    const lines = ['[以下是与老人问题相关的健康知识，请参考后用口语化方式回答]'];
    for (const [, q, a] of top) {
      lines.push(`参考问答：问「${q}」答「${a}」`);
    }
    lines.push('');
    return lines.join('\n');
  }

  function retrieveStyle(userInput) {
    if (!styleEntries.length) return '';
    const candidates = [];
    for (const ex of styleEntries) {
      const score = scoreMatch(userInput, ex.user);
      if (score >= 0.15) candidates.push([score, ex.user, ex.assistant]);
    }
    if (candidates.length === 0) return '';

    candidates.sort((a, b) => b[0] - a[0]);
    const top = candidates.slice(0, 1);
    const lines = ['[以下示例只用于参考回应结构，不得模仿其中的方言、地域称呼或对老年人的刻板表达]'];
    for (const [, q, a] of top) {
      let neutral = a;
      for (const [source, target] of [['咱们', '我们'], ['咱', '我们'], ['俺', '我'], ['大爷', '您'], ['大娘', '您']]) {
        neutral = neutral.split(source).join(target);
      }
      lines.push(`参考情境：用户说「${q}」→ 回应结构参考「${neutral}」`);
    }
    lines.push('');
    return lines.join('\n');
  }

  return { retrieveKnowledge, retrieveStyle };
}