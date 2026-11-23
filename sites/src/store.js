/**
 * 胖墩儿 · Qoder Sites 存储适配器（站点数据库）
 *
 * 接口与 server/store.js 一致（见 sites/BUILD_SPEC.md §5）。之所以是「同步门面 + 异步落盘」，
 * 是因为 core/pipeline.js、server/analytics.js、server/reminders.js、server/weekly.js、
 * server/demo-seed.js 都以同步方式读写 store，而这些模块要求原样复用。每个请求的执行顺序固定为：
 *
 *   await store.load({...})   // 预加载本请求要用的行
 *   ...同步业务逻辑（复用模块）...
 *   await store.flush()       // 分三阶段写回站点数据库
 *
 * 未预加载就同步读取会抛 store_unwarmed:*：宁可显式 500，也不静默返回空数据把隐私/防重逻辑带偏。
 * flush() 串成一条链，因此 server/demo-seed.js 里未 await 的 store.flush() 也会被请求收尾等到。
 */

import { columnList, TABLE_COLUMNS } from './columns.js';
import { redact } from './logsafe.js';

const ID_STRIDE = 1024; // 追加表 id = ts * 1024 + 随机位：按 id 排序即按写入顺序排序
/** 与 server/demo-seed.js 保持一致（此处不 import，避免存储层依赖语料与剧本）。 */
const DEMO_USERNAME = '张桂英';
const SEED_TTL_MS = 20 * 3600 * 1000;

const PER_USER_TABLES = {
  messages: { table: 'messages', window: 2000 },
  events: { table: 'analytics_events', window: 5000 },
  emergency_logs: { table: 'emergency_logs', window: 100 },
  emotion_logs: { table: 'emotion_logs', window: 300 },
};

const PER_USER_FLAGS = {
  messages: 'messages', events: 'events', emergency_logs: 'emergencyLogs', emotion_logs: 'emotionLogs',
};

/** 小表整表载入，列名即 load spec 的开关名。 */
const SNAPSHOTS = {
  reminders: { flag: 'reminders', order: 'ts' },
  bind_codes: { flag: 'bindCodes', order: 'created_at' },
  bindings: { flag: 'bindings', order: 'created_at' },
  weekly_reports: { flag: 'weekly', order: 'generated_at' },
  locks: { flag: 'locks', order: 'taken_at' },
};

/**
 * 站点数据库的迁移 DDL 不接受 time / repeat 作列名，reminders 改存 time_text / repeat_rule。
 * 上层（server/reminders.js、前端契约）仍用 time / repeat，读写在本文件内成对转换，列名不外溢。
 */
const COLUMN_ALIAS = { reminders: { time: 'time_text', repeat: 'repeat_rule' } };

function swapKeys(row, alias) {
  const out = { ...row };
  for (const [from, to] of Object.entries(alias)) {
    if (from in out) {
      out[to] = out[from];
      delete out[from];
    }
  }
  return out;
}

/** 反向表：time_text → time，读库时用。 */
function invertAlias(alias) {
  const out = {};
  for (const [from, to] of Object.entries(alias)) out[to] = from;
  return out;
}

/** 数据库行 → 业务对象 */
function toAppRow(table, row) {
  const alias = COLUMN_ALIAS[table];
  return alias ? swapKeys(row, invertAlias(alias)) : row;
}

/** 业务对象 → 数据库行 */
function toDbRow(table, row) {
  const alias = COLUMN_ALIAS[table];
  return alias ? swapKeys(row, alias) : { ...row };
}

/** 工单只允许路由层更新这些列（其余列是当时的事实，不回填）。 */
const INCIDENT_COLUMNS = [
  'status', 'resolution_note', 'acknowledged_by', 'resolved_at', 'updated_at',
  'risk_review', 'risk_reviews',
];

/** 情绪信号只允许复核层更新这些列。 */
const EMOTION_REVIEW_COLUMNS = ['emotion_v2_review', 'emotion_v2_reviews', 'updated_at'];

const USER_FIELDS = [
  'id', 'username', 'nickname', 'age_group', 'city', 'font_size', 'volume',
  'emergency_contact_name', 'emergency_contact_relation', 'emergency_contact_phone',
  'emergency_contact_2_name', 'emergency_contact_2_relation', 'emergency_contact_2_phone',
  'is_demo', 'demo_seed_ts', 'created_at',
];

export class StoreBug extends Error {}

function isUniqueViolation(error) {
  const code = String(error?.code || error?.message || '');
  return code === '23505' || code.includes('duplicate key') || error?.status === 409;
}

/** 撞的是用户名唯一键还是 id：只有 id 能靠换号重试，换用户名没用。 */
function isUsernameViolation(error) {
  return /users_username/.test(String(error?.message || ''));
}

/** 日志里不留 URL 和令牌：见 sites/src/logsafe.js。 */
function logDbError(error) {
  const frames = String(new Error().stack || '')
    .split('\n')
    .slice(3, 6)
    .map((line) => line.trim().replace(/^at\s+/, ''))
    .join(' ← ');
  // {data,error} 形态的错误没有栈，这里补的是「谁发起了这条查询」。
  console.error(`[胖墩儿][db] code=${redact(error.code, 40)} status=${redact(error.status, 8)}`
    + ` message=${redact(error.message)} details=${redact(error.details)} hint=${redact(error.hint)}`
    + ` at=${redact(frames, 240)}`);
}

/**
 * 取查询结果。参数可以是「尚未执行」的 builder（thenable，平台在 await 时才发请求），
 * 也可以是已经 await 过的 {data, error}。写错成 unwrap(await …) 而不 await 返回值，
 * 会让语句根本不发出去（本地假数据库上表现为「写了但查不到」），所以统一走 await unwrap(...)。
 */
async function unwrap(resultOrBuilder) {
  const result = await resultOrBuilder;
  if (result?.error) {
    logDbError(result.error);
    const err = new Error(`db_${result.error.code || 'error'}`);
    err.code = result.error.code;
    err.status = result.error.status;
    throw err;
  }
  return result?.data ?? null;
}

function rowsOf(data) {
  return Array.isArray(data) ? data.map((row) => ({ ...row })) : [];
}

/**
 * 平台 SDK 在 backend.mjs 的 limit() 里校验单次上限：实测 .limit(5000) 就地抛 BackendError
 * （Object.limit → bad），官方示例最大只出现过 .limit(100)。批量读取因此改成 .range(from, to)
 * 翻页（range 含两端，官方 handler 用它取 20+1 行），页大小先按阶梯探一档并记住。
 * 跨页按主键去重：range 在并发写入下会重叠，宁可重复也不能漏行。
 * 取满窗口会显式告警，绝不静默截断把统计口径带偏。
 */
const PAGE_STEPS = [1000, 500, 200, 100];
const SNAPSHOT_WINDOW = 5000;
let pageSize = 0;

function isRejectedBySdk(error) {
  return error?.name === 'BackendError' || error?.code === 'database_invalid_operation';
}

async function pageRows(build, size, from) {
  return rowsOf(await unwrap(build({ size, from, to: from + size - 1 })));
}

/** build(page) 每次返回「尚未执行」的查询；keyOf 取主键，用于跨页去重。 */
async function readPaged(build, want, keyOf, label) {
  let size = 0;
  let rows = [];
  for (const step of pageSize ? [pageSize] : PAGE_STEPS) {
    size = Math.min(step, want);
    try {
      rows = await pageRows(build, size, 0);
      if (!pageSize) pageSize = step;
      break;
    } catch (error) {
      if (!isRejectedBySdk(error)) throw error;
      console.error(`[胖墩儿][db] ${label} 的页大小=${size} 被平台拒绝，试下一档`);
      size = 0;
    }
  }
  if (!size) throw new Error(`db_page_no_size:${label}`);

  const out = new Map();
  for (let from = 0; ; from += size) {
    for (const row of rows) {
      const key = keyOf(row);
      if (!out.has(key)) out.set(key, row);
    }
    if (rows.length < size || out.size >= want) break;
    rows = await pageRows(build, size, from + size);
  }
  if (out.size >= want) console.error(`[胖墩儿][db] ${label} 取满窗口 ${want}，可能有行未载入`);
  return [...out.values()];
}

function primaryKeys(table) {
  const keys = TABLE_COLUMNS[table].filter((c) => c === 'id' || c === 'token' || c === 'code'
    || (table === 'weekly_reports' && (c === 'elder_id' || c === 'week_start')));
  if (!keys.length) throw new Error(`store: 表 ${table} 找不到主键列`);
  return keys;
}

export function createStore(db) {
  /** 排序列之外再按 id 收口，range 翻页才有序可依据（weekly_reports 没有 id 列）。 */
  function pagedSelect(table, primary, ascending, filter) {
    const keys = primaryKeys(table);
    const build = (page) => {
      let query = db.from(table).select(columnList(table));
      if (filter) query = filter(query);
      query = query.order(primary, { ascending });
      if (primary !== 'id' && TABLE_COLUMNS[table].includes('id')) query = query.order('id', { ascending });
      return query.range(page.from, page.to);
    };
    return { build, keyOf: (row) => keys.map((k) => String(row[k])).join('\u0000') };
  }

  const snapshot = new Map();
  const snapshotLoaded = new Set();
  const usersById = new Map();
  const usersByName = new Map();
  const usersLoaded = new Set();
  const perUser = { messages: new Map(), events: new Map(), emergency_logs: new Map(), emotion_logs: new Map() };
  const perUserLoaded = { messages: new Set(), events: new Set(), emergency_logs: new Set(), emotion_logs: new Set() };
  const sessionsByToken = new Map();
  const dirtyUsers = new Map();
  const dirtyReminders = new Map();
  const dirtyReports = new Map();
  const freshUsers = new Set();
  const freshReminders = new Set();
  const freshReports = new Set();
  const queue = [];
  const lastId = new Map();
  let userIdCounter = 0;
  let chain = Promise.resolve();
  let chainError = null;

  function rememberUser(row) {
    usersById.set(row.id, row);
    usersByName.set(row.username, row);
    usersLoaded.add(`i${row.id}`);
    usersLoaded.add(`name:${row.username}`);
    return row;
  }

  function publicUser(row) {
    if (!row) return null;
    const out = {};
    for (const key of USER_FIELDS) if (key in row) out[key] = row[key];
    return out;
  }

  async function loadSnapshot(table) {
    if (snapshotLoaded.has(table)) return snapshot.get(table);
    const { build, keyOf } = pagedSelect(table, SNAPSHOTS[table].order, true);
    const rows = (await readPaged(build, SNAPSHOT_WINDOW, keyOf, `loadSnapshot:${table}`))
      .map((row) => toAppRow(table, row));
    snapshot.set(table, rows);
    snapshotLoaded.add(table);
    return rows;
  }

  function snapshotOf(table) {
    if (!snapshotLoaded.has(table)) throw new StoreBug(`store_unwarmed:${table}`);
    return snapshot.get(table);
  }

  async function loadUserById(id) {
    const key = Number(id);
    if (!Number.isFinite(key) || usersLoaded.has(`i${key}`)) return;
    usersLoaded.add(`i${key}`);
    const rows = rowsOf(await unwrap(
      db.from('users').select(columnList('users')).eq('id', key).limit(1),
    ));
    rows.forEach(rememberUser);
  }

  async function loadUserByName(username) {
    if (!username || usersLoaded.has(`name:${username}`)) return;
    usersLoaded.add(`name:${username}`);
    const rows = rowsOf(await unwrap(
      db.from('users').select(columnList('users')).eq('username', username).limit(1),
    ));
    rows.forEach(rememberUser);
  }

  async function loadAllUsers() {
    if (usersLoaded.has('all')) return;
    const { build, keyOf } = pagedSelect('users', 'id', true);
    const rows = await readPaged(build, SNAPSHOT_WINDOW, keyOf, 'loadAllUsers');
    usersById.clear();
    usersByName.clear();
    rows.forEach(rememberUser);
    usersLoaded.add('all');
  }

  async function loadPerUser(kind, userId) {
    const id = Number(userId);
    if (!Number.isFinite(id) || perUserLoaded[kind].has(id)) return;
    perUserLoaded[kind].add(id);
    const conf = PER_USER_TABLES[kind];
    const { build, keyOf } = pagedSelect(conf.table, 'id', false, (query) => query.eq('user_id', id));
    const rows = await readPaged(build, conf.window, keyOf, `loadPerUser:${kind}`);
    perUser[kind].set(id, rows.sort((a, b) => a.id - b.id));
  }

  function perUserRows(kind, userId) {
    const id = Number(userId);
    if (!perUser[kind].has(id)) throw new StoreBug(`store_unwarmed:${kind}:${id}`);
    return perUser[kind].get(id);
  }

  function nextAppendId(table, ts) {
    const base = Math.floor(Number(ts) || Date.now());
    let candidate = base * ID_STRIDE + Math.floor(Math.random() * ID_STRIDE);
    const prev = lastId.get(table) || 0;
    if (candidate <= prev) candidate = prev + 1;
    lastId.set(table, candidate);
    return candidate;
  }

  /** 新建用户的 id 需要挪到真实空位时，同步修正本请求内所有引用。 */
  function remapUserId(oldId, newId) {
    if (oldId === newId) return;
    const row = usersById.get(oldId);
    if (!row) return;
    usersById.delete(oldId);
    usersLoaded.delete(`i${oldId}`);
    row.id = newId;
    rememberUser(row);
    for (const kind of Object.keys(perUser)) {
      const moved = perUser[kind].get(oldId);
      if (!moved) continue;
      perUser[kind].delete(oldId);
      perUser[kind].set(newId, (perUser[kind].get(newId) || []).concat(moved));
      perUserLoaded[kind].delete(oldId);
      perUserLoaded[kind].add(newId);
    }
    for (const kind of Object.keys(perUser)) {
      for (const list of perUser[kind].values()) {
        for (const item of list) if (item.user_id === oldId) item.user_id = newId;
      }
    }
    for (const op of queue) if (op.row && op.row.user_id === oldId) op.row.user_id = newId;
    for (const table of Object.keys(SNAPSHOTS)) {
      for (const item of snapshot.get(table) || []) {
        if (item.user_id === oldId) item.user_id = newId;
        if (item.elder_id === oldId) item.elder_id = newId;
      }
    }
    if (dirtyUsers.get(oldId) === row) {
      dirtyUsers.delete(oldId);
      dirtyUsers.set(newId, row);
    }
    if (freshUsers.has(row)) {
      freshUsers.delete(row);
      freshUsers.add(row);
    }
    if (userIdCounter <= newId) userIdCounter = newId + 1;
  }

  async function maxUserId() {
    const rows = rowsOf(await unwrap(
      db.from('users').select('id').order('id', { ascending: false }).limit(1),
    ));
    return rows[0]?.id || 0;
  }

  async function insertFreshUser(row) {
    const payload = { ...row };
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await db.from('users').insert(payload);
      if (!result?.error) {
        row.id = payload.id;
        return;
      }
      if (!isUniqueViolation(result.error)) {
        const err = new Error(`db_user_insert_${result.error.code || 'failed'}`);
        err.code = result.error.code;
        throw err;
      }
      if (isUsernameViolation(result.error)) {
        const err = new Error('db_username_taken');
        err.code = result.error.code;
        throw err;
      }
      const candidate = (await maxUserId()) + 1;
      remapUserId(payload.id, candidate === payload.id ? payload.id + 1 : candidate);
      payload.id = row.id;
    }
    throw new Error('db_user_id_conflict');
  }

  async function insertAppendRow(table, row) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await db.from(table).insert(row);
      if (!result?.error) return;
      if (!isUniqueViolation(result.error)) {
        const err = new Error(`db_${table}_insert_${result.error.code || 'failed'}`);
        err.code = result.error.code;
        throw err;
      }
      row.id = nextAppendId(table, row.ts);
    }
    throw new Error(`db_${table}_id_conflict`);
  }

  async function runFlush() {
    // A. 新用户先落库：本请求内排队的消息/事件才能引用到最终 id。
    for (const row of [...freshUsers]) {
      freshUsers.delete(row);
      dirtyUsers.delete(row.id);
      await insertFreshUser(row);
    }
    // B. 追加与删除按入队顺序执行。
    for (const op of queue.splice(0)) {
      if (op.table) await insertAppendRow(op.table, op.row);
      else await op.run();
    }
    // C. 已有行按最终状态合并更新（同请求内多次改同一行只写一次）。
    for (const row of [...dirtyUsers.values()]) {
      const patch = publicUser(row);
      delete patch.id;
      await unwrap(db.from('users').update(patch).eq('id', row.id));
      dirtyUsers.delete(row.id);
    }
    for (const [table, { keys, fresh, dirty }] of [
      ['reminders', { keys: ['id'], fresh: freshReminders, dirty: dirtyReminders }],
      ['weekly_reports', { keys: ['elder_id', 'week_start'], fresh: freshReports, dirty: dirtyReports }],
    ]) {
      for (const row of [...fresh]) {
        fresh.delete(row);
        dirty.delete(row);
        await unwrap(db.from(table).insert(toDbRow(table, row)));
      }
      for (const row of [...dirty.values()]) {
        dirty.delete(row);
        const patch = toDbRow(table, row);
        for (const key of keys) delete patch[key];
        let builder = db.from(table).update(patch);
        for (const key of keys) builder = builder.eq(key, row[key]);
        await unwrap(builder);
      }
    }
  }

  function flush() {
    chain = chain.then(async () => {
      try {
        await runFlush();
      } catch (error) {
        chainError = chainError || error;
      }
    });
    return chain.then(() => {
      if (chainError) throw chainError;
    });
  }

  const store = {
    /**
     * 预加载 spec：
     * { allUsers, users:[id], usernames:[name], messages:[uid], events:[uid],
     *   emergencyLogs:[uid], emotionLogs:[uid], reminders, bindCodes, bindings, weekly, locks, session }
     */
    async load(spec = {}) {
      const jobs = [];
      if (spec.allUsers) jobs.push(loadAllUsers());
      for (const id of spec.users || []) jobs.push(loadUserById(id));
      for (const name of spec.usernames || []) jobs.push(loadUserByName(name));
      for (const kind of Object.keys(PER_USER_TABLES)) {
        for (const id of spec[PER_USER_FLAGS[kind]] || []) jobs.push(loadPerUser(kind, id));
      }
      for (const [table, conf] of Object.entries(SNAPSHOTS)) {
        if (spec[conf.flag]) jobs.push(loadSnapshot(table));
      }
      if (spec.session) {
        jobs.push((async () => {
          if (sessionsByToken.has(spec.session)) return;
          const rows = rowsOf(await unwrap(
            db.from('sessions').select(columnList('sessions')).eq('token', spec.session).limit(1),
          ));
          if (rows.length) {
            sessionsByToken.set(spec.session, rows[0]);
            await loadUserById(rows[0].user_id);
          }
        })());
      }
      await Promise.all(jobs);
    },

    flush,

    /** 演示种子的新鲜度（用户不存在或事件已被截断时为 false）。 */
    async hasFreshDemoSeed() {
      await loadUserByName(DEMO_USERNAME);
      const demo = usersByName.get(DEMO_USERNAME);
      if (!demo) return false;
      if (Date.now() - Number(demo.demo_seed_ts || 0) >= SEED_TTL_MS) return false;
      await loadPerUser('events', demo.id);
      return perUserRows('events', demo.id).length > 0;
    },

    /** 给还没有 id 的演示老人取一个真实空位（同步 createUser 用）。 */
    async nextUserId() {
      const id = (await maxUserId()) + 1;
      if (userIdCounter <= id) userIdCounter = id;
      return id;
    },

    // ---- 用户 ----
    getUserById: (id) => publicUser(usersById.get(Number(id))),
    getUserByUsername: (username) => publicUser(usersByName.get(username)),
    listUsers() {
      if (!usersLoaded.has('all')) throw new StoreBug('store_unwarmed:all_users');
      return [...usersById.values()].map(publicUser);
    },
    /** 同步创建：id 取自 reserveNextUserId 对齐后的计数器，冲突时在 flush 阶段 A 重排。 */
    createUser(username, nickname) {
      if (usersByName.has(username)) return null;
      if (!userIdCounter) userIdCounter = Math.max(0, ...usersById.keys()) + 1;
      const id = userIdCounter;
      userIdCounter += 1;
      const row = {
        id,
        username,
        nickname: nickname || username,
        age_group: '',
        city: '',
        font_size: 24,
        volume: 1.0,
        emergency_contact_name: '',
        emergency_contact_relation: '',
        emergency_contact_phone: '',
        emergency_contact_2_name: '',
        emergency_contact_2_relation: '',
        emergency_contact_2_phone: '',
        is_demo: false,
        demo_seed_ts: null,
        created_at: Date.now(),
      };
      rememberUser(row);
      freshUsers.add(row);
      dirtyUsers.set(id, row);
      return id;
    },
    /** 同步 createUser 之前调用，把 id 计数器对齐站点数据库的真实最大值。 */
    async reserveNextUserId() {
      userIdCounter = Math.max(await maxUserId(), ...usersById.keys()) + 1;
      return userIdCounter;
    },
    updateUser(id, fields) {
      const row = usersById.get(Number(id));
      if (!row) return null;
      Object.assign(row, fields);
      dirtyUsers.set(row.id, row);
      return publicUser(row);
    },

    // ---- 会话（单设备：发新令牌前删该用户旧会话） ----
    async issueUserSession(userId, deviceId) {
      const id = Number(userId);
      await unwrap(db.from('sessions').delete().eq('user_id', id));
      const row = {
        token: crypto.randomUUID().replace(/-/g, ''),
        user_id: id,
        device_id: String(deviceId || ''),
        created_at: Date.now(),
      };
      await unwrap(db.from('sessions').insert(row));
      sessionsByToken.set(row.token, row);
      return row.token;
    },
    validateSession(token) {
      if (!token) return null;
      const session = sessionsByToken.get(token);
      return session ? publicUser(usersById.get(session.user_id)) : null;
    },

    // ---- 消息 ----
    saveMessage(userId, role, content, emotionLevel, ts = Date.now()) {
      const row = {
        id: nextAppendId('messages', ts),
        user_id: Number(userId),
        role,
        content,
        emotion_level: emotionLevel || '',
        is_emergency: emotionLevel === 'emergency',
        ts,
      };
      queue.push({ table: 'messages', row });
      return row;
    },
    getRecentMessages(userId, limit = 20) {
      return perUserRows('messages', userId).slice(-limit).map((m) => ({ role: m.role, content: m.content }));
    },
    getChatHistory(userId, limit = 20) {
      return perUserRows('messages', userId).slice(-limit).map((m) => ({ ...m }));
    },
    getConversationHistory(userId, limit = 50) {
      return perUserRows('messages', userId).slice(-limit).map((m) => ({ ...m }));
    },

    // ---- 日志 ----
    saveEmergencyLog(userId, triggerWord, text, contactName, contactPhone, ts = Date.now()) {
      const row = {
        id: nextAppendId('emergency_logs', ts),
        user_id: Number(userId),
        trigger_word: triggerWord,
        user_input: text,
        contact_name: contactName || '',
        contact_phone: contactPhone || '',
        ts,
      };
      queue.push({ table: 'emergency_logs', row });
      return row;
    },
    getEmergencyLogs(userId, limit = 10) {
      return perUserRows('emergency_logs', userId).slice(-limit).reverse().map((l) => ({ ...l }));
    },
    saveEmotionLog(userId, level, keywords, text, ts = Date.now()) {
      const row = {
        id: nextAppendId('emotion_logs', ts),
        user_id: Number(userId),
        level,
        keywords: keywords || [],
        user_input: text,
        ts,
      };
      queue.push({ table: 'emotion_logs', row });
      return row;
    },
    getEmotionLogs(userId, limit = 30) {
      return perUserRows('emotion_logs', userId).slice(-limit).reverse().map((l) => ({ ...l }));
    },

    // ---- 看板事件 / 警报工单 ----
    saveAnalyticsEvent(event) {
      const ts = event.ts || Date.now();
      const row = { ...event, id: nextAppendId('analytics_events', ts), ts };
      queue.push({ table: 'analytics_events', row });
      const list = perUser.events.get(Number(row.user_id));
      if (list) list.push(row);
      return row;
    },
    getAnalyticsEvents({ userId = null, kind = null, since = 0, limit = 1000 } = {}) {
      let list = perUserRows('events', userId);
      if (kind) list = list.filter((e) => e.kind === kind);
      if (since) list = list.filter((e) => e.ts >= since);
      return list.slice(-limit).map((e) => ({ ...e }));
    },
    listIncidents(userId) {
      return perUserRows('events', userId)
        .filter((e) => e.kind === 'incident')
        .sort((a, b) => b.ts - a.ts)
        .map((e) => ({ ...e }));
    },
    getIncident(id) {
      const numeric = Number(id);
      for (const list of perUser.events.values()) {
        const found = list.find((e) => e.kind === 'incident' && e.id === numeric);
        if (found) return { ...found };
      }
      return null;
    },
    /** 路由层直接按主键取工单，不依赖请求缓存。 */
    async fetchIncident(id) {
      const rows = rowsOf(await unwrap(
        db.from('analytics_events').select(columnList('analytics_events')).eq('id', Number(id)).eq('kind', 'incident').limit(1),
      ));
      return rows[0] ? { ...rows[0] } : null;
    },
    updateIncident(id, fields) {
      const patch = {};
      for (const key of INCIDENT_COLUMNS) if (key in fields) patch[key] = fields[key];
      const numeric = Number(id);
      queue.push({
        run: () => unwrap(db.from('analytics_events').update(patch).eq('id', numeric).eq('kind', 'incident')),
      });
      for (const list of perUser.events.values()) {
        const found = list.find((e) => e.id === numeric);
        if (found) Object.assign(found, patch);
      }
      return true;
    },

    /**
     * 情绪信号复核（与 server/store.js 同名方法同语义）：按主键直取，kind 由路由层判定，
     * 这样非情绪 id 能照原版回「情绪信号不存在」而不是 500。
     */
    async getAnalyticsEvent(id) {
      const rows = rowsOf(await unwrap(
        db.from('analytics_events').select(columnList('analytics_events')).eq('id', Number(id)).limit(1),
      ));
      return rows[0] ? { ...rows[0] } : null;
    },
    updateAnalyticsEvent(id, fields) {
      const patch = {};
      for (const key of EMOTION_REVIEW_COLUMNS) if (key in fields) patch[key] = fields[key];
      if (!Object.keys(patch).length) return null;
      const numeric = Number(id);
      queue.push({
        run: () => unwrap(db.from('analytics_events').update(patch).eq('id', numeric).eq('kind', 'emotion')),
      });
      for (const list of perUser.events.values()) {
        const found = list.find((e) => e.kind === 'emotion' && e.id === numeric);
        if (found) Object.assign(found, patch);
      }
      return true;
    },

    // ---- 照护提醒 ----
    saveReminder(reminder) {
      const list = snapshotOf('reminders');
      const existing = list.find((r) => r.id === reminder.id);
      if (existing) {
        Object.assign(existing, reminder);
        dirtyReminders.set(existing.id, existing);
        return existing;
      }
      const row = { ...reminder };
      list.push(row);
      freshReminders.add(row);
      dirtyReminders.set(row.id, row);
      return row;
    },
    listReminders(userId) {
      const id = Number(userId);
      return snapshotOf('reminders').filter((r) => r.user_id === id).map((r) => ({ ...r }));
    },
    allReminders() {
      return snapshotOf('reminders');
    },

    // ---- 家人绑定 ----
    async issueBindCode(elderId, now = Date.now()) {
      const codes = await loadSnapshot('bind_codes');
      const id = Number(elderId);
      const live = codes.filter((c) => c.elder_id === id && !c.used_at && c.expires_at > now)
        .sort((a, b) => a.created_at - b.created_at);
      while (live.length >= 3) {
        const oldest = live.shift();
        await unwrap(db.from('bind_codes').delete().eq('code', oldest.code));
        codes.splice(codes.indexOf(oldest), 1);
      }
      let code;
      do {
        code = String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
      } while (codes.some((c) => c.code === code && !c.used_at && c.expires_at > now));
      const record = {
        code, elder_id: id, created_at: now, expires_at: now + 10 * 60000, used_at: null, used_by_phone: '',
      };
      await unwrap(db.from('bind_codes').insert(record));
      codes.push(record);
      return { code, expires_at: record.expires_at, ttl_minutes: 10 };
    },
    async redeemBindCode(code, phone, nickname, relation, now = Date.now()) {
      const codes = await loadSnapshot('bind_codes');
      const bindings = await loadSnapshot('bindings');
      const record = codes.find((c) => c.code === String(code || ''));
      if (!record) return { error: '绑定码不存在' };
      if (record.used_at) return { error: '绑定码已被使用' };
      if (record.expires_at <= now) return { error: '绑定码已过期，请让老人重新生成' };
      await loadUserById(record.elder_id);
      const elder = store.getUserById(record.elder_id);
      if (!elder) return { error: '绑定的老人账号不存在' };
      await unwrap(db.from('bind_codes').update({ used_at: now, used_by_phone: phone }).eq('code', record.code));
      await unwrap(db.from('bindings').delete().eq('elder_id', record.elder_id).eq('phone', phone));
      const binding = {
        token: crypto.randomUUID().replace(/-/g, ''),
        elder_id: record.elder_id,
        phone,
        nickname: String(nickname || '').trim(),
        relation: String(relation || '').trim(),
        created_at: now,
      };
      await unwrap(db.from('bindings').insert(binding));
      bindings.push(binding);
      return {
        token: binding.token,
        elder,
        relative: { phone, nickname: binding.nickname, relation: binding.relation },
      };
    },
    async validateBinding(token) {
      if (!token) return null;
      const rows = rowsOf(await unwrap(
        db.from('bindings').select(columnList('bindings')).eq('token', token).limit(1),
      ));
      if (!rows.length) return null;
      await loadUserById(rows[0].elder_id);
      const elder = store.getUserById(rows[0].elder_id);
      return elder ? { binding: rows[0], elder } : null;
    },
    async revokeBinding(token) {
      await unwrap(db.from('bindings').delete().eq('token', token));
      return true;
    },
    /** 绝不返回 token（与 server/store.js 一致）。 */
    async listBindings(elderId) {
      const { build, keyOf } = pagedSelect('bindings', 'created_at', true,
        (query) => query.eq('elder_id', Number(elderId)));
      const rows = await readPaged(build, 200, keyOf, 'listBindings');
      return rows.map((b) => ({
        phone: b.phone, nickname: b.nickname, relation: b.relation, created_at: b.created_at,
      }));
    },

    // ---- AI 周报缓存 ----
    getWeeklyReport(elderId, weekStart) {
      const row = (snapshot.get('weekly_reports') || [])
        .find((w) => w.elder_id === Number(elderId) && w.week_start === weekStart);
      return row ? { ...row } : null;
    },
    saveWeeklyReport(record) {
      const list = snapshotOf('weekly_reports');
      const elderId = Number(record.elder_id);
      const existing = list.find((w) => w.elder_id === elderId && w.week_start === record.week_start);
      if (existing) {
        Object.assign(existing, record, { elder_id: elderId });
        dirtyReports.set(existing, existing);
        return existing;
      }
      const row = { ...record, elder_id: elderId };
      list.push(row);
      freshReports.add(row);
      dirtyReports.set(row, row);
      return row;
    },

    // ---- 演示数据重置（连带清理绑定与周报，见 BUILD_SPEC §4） ----
    resetDemoData(userId) {
      const id = Number(userId);
      queue.push({
        run: () => Promise.all([
          unwrap(db.from('messages').delete().eq('user_id', id)),
          unwrap(db.from('emergency_logs').delete().eq('user_id', id)),
          unwrap(db.from('emotion_logs').delete().eq('user_id', id)),
          unwrap(db.from('analytics_events').delete().eq('user_id', id)),
          unwrap(db.from('reminders').delete().eq('user_id', id)),
          unwrap(db.from('sessions').delete().eq('user_id', id)),
          unwrap(db.from('bind_codes').delete().eq('elder_id', id)),
          unwrap(db.from('bindings').delete().eq('elder_id', id)),
          unwrap(db.from('weekly_reports').delete().eq('elder_id', id)),
        ]),
      });
      for (const kind of Object.keys(perUser)) perUser[kind].set(id, []);
      for (const [table, conf] of Object.entries(SNAPSHOTS)) {
        if (table === 'locks' || !snapshotLoaded.has(table)) continue;
        const key = table === 'reminders' ? 'user_id' : 'elder_id';
        const list = snapshot.get(table);
        for (let i = list.length - 1; i >= 0; i -= 1) if (list[i][key] === id) list.splice(i, 1);
      }
    },

    /** 一次性锁：冷启动种子/每日刷新只让一个请求真正执行。 */
    async tryExclusiveLock(id, reason = '') {
      await loadSnapshot('locks');
      const result = await db.from('locks').insertIfAbsent(
        { id, taken_at: Date.now(), reason },
        { onConflict: 'id' },
      ).select('id');
      if (result?.error) return false;
      if (result?.data?.length) {
        snapshot.get('locks').push({ id, taken_at: Date.now(), reason });
        return true;
      }
      return false;
    },

    /** 锁行领取时间（毫秒），不存在返回 0；调用前需 load({locks:true})。 */
    lockTakenAt(id) {
      const row = snapshotOf('locks').find((l) => l.id === id);
      return row ? Number(row.taken_at) || 0 : 0;
    },

    /** 清理过期锁行（进程被中断留下的残留）。 */
    async deleteLock(id) {
      await loadSnapshot('locks');
      await unwrap(db.from('locks').delete().eq('id', id));
      const list = snapshot.get('locks');
      const at = list.findIndex((l) => l.id === id);
      if (at >= 0) list.splice(at, 1);
    },
  };

  return store;
}
