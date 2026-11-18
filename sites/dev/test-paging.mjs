/**
 * 定点自检：批量读取的 range 翻页 + 页大小探测。
 *
 * 平台 SDK 在 backend.mjs 里校验单次取数上限，实测 .limit(5000) 直接抛 BackendError，
 * 所以 sites/src/store.js 改成按 .range(from, to) 翻页、按主键去重。本地假数据库不设上限，
 * 测不出这条阶梯，只能用下面的桩数据库复现「宽页被拒」：
 *
 *   node sites/dev/test-paging.mjs
 */
import { createStore } from '../src/store.js';
import { TABLE_COLUMNS } from '../src/columns.js';

const REMINDER_ROWS = 350;
const EVENT_ROWS = 300;
const USER_ROWS = 120;

const failures = [];
function check(label, condition, detail = '') {
  if (condition) console.log(`  ✓ ${label}`);
  else { failures.push(label); console.log(`  × ${label}${detail ? ` — ${detail}` : ''}`); }
}

class BackendErrorLike extends Error {}

/** 只读桩：按 maxRange 拒掉过宽的 range，其余行为照 PostgREST（含两端、NULL 排末尾）。 */
function createStubDb(tables, { maxRange }) {
  const attempts = [];
  class Q {
    constructor(name) {
      this.name = name;
      this.filters = [];
      this.sorting = [];
      this.window = null;
    }

    select() { return this; }
    eq(col, value) { this.filters.push([col, value]); return this; }
    order(col, { ascending = true } = {}) { this.sorting.push([col, ascending]); return this; }
    range(from, to) {
      const width = to - from + 1;
      attempts.push(width);
      if (width > maxRange) {
        const error = new BackendErrorLike(`range width ${width} exceeds the platform limit ${maxRange}`);
        error.name = 'BackendError';
        error.code = 'database_invalid_operation';
        throw error;
      }
      this.window = { from, to };
      return this;
    }

    then(resolve) {
      const rows = (tables.get(this.name) || []).filter((r) => this.filters.every(([c, v]) => r[c] === v));
      rows.sort((a, b) => {
        for (const [col, ascending] of this.sorting) {
          const x = a[col];
          const y = b[col];
          if (x === y) continue;
          if (x === null || x === undefined) return 1;
          if (y === null || y === undefined) return -1;
          return (x > y ? 1 : -1) * (ascending ? 1 : -1);
        }
        return 0;
      });
      const { from = 0, to = rows.length - 1 } = this.window || {};
      resolve({ data: rows.slice(from, to + 1).map((r) => ({ ...r })), error: null });
    }
  }
  return { from: (name) => new Q(name), attempts };
}

function seedTables() {
  const tables = new Map([['reminders', []], ['analytics_events', []], ['users', []], ['bind_codes', []],
    ['bindings', []], ['weekly_reports', []], ['locks', []]]);
  // ts 故意大量重复：排序列不唯一时翻页最容易漏行，主键去重就是为这个准备的。
  for (let i = 1; i <= REMINDER_ROWS; i += 1) {
    tables.get('reminders').push({
      id: i, user_id: 1 + (i % 3), title: `提醒${i}`, time_text: '08:00', kind: 'med',
      important: false, state: 'pending', state_ts: 0, created_by: 'self', repeat_rule: null,
      effective_from: null, effective_until: null, enabled: true, snooze_count: 0, snooze_until: null,
      timeout_minutes: null, version: 1, ts: 1700000000000 + Math.floor(i / 50) * 60000,
    });
  }
  for (let i = 1; i <= EVENT_ROWS; i += 1) {
    tables.get('analytics_events').push({
      id: i, user_id: 1, kind: 'chat', username: '张桂英', nickname: null, text: null, level: null,
      keywords: null, causes: null, psychological_risk: null, shadow_prediction: null,
      trigger_word: null, category: null, contact_name: null, contact_phone: null,
      level_incident: null, status: null, notified_whom: null, resolution_note: null,
      acknowledged_by: null, resolved_at: null, updated_at: null, risk_review: null,
      risk_reviews: null, source_reminder_id: null, ts: 1700000000000 + i,
    });
  }
  for (let i = 1; i <= USER_ROWS; i += 1) {
    tables.get('users').push({
      id: i, username: `用户${i}`, nickname: null, age_group: null, city: null, font_size: 2,
      volume: null, emergency_contact_name: null, emergency_contact_relation: null,
      emergency_contact_phone: null, emergency_contact_2_name: null, emergency_contact_2_relation: null,
      emergency_contact_2_phone: null, is_demo: false, demo_seed_ts: 0, created_at: 1700000000000 + i,
    });
  }
  for (const [name, rows] of tables) {
    for (const row of rows) {
      const unknown = Object.keys(row).filter((k) => !TABLE_COLUMNS[name].includes(k));
      if (unknown.length) throw new Error(`桩数据列不在 columns.js：${name} ${unknown.join(', ')}`);
    }
  }
  return tables;
}

// 平台真实上限未知，两种已知可能都要跑绿：允许 1000（第一档即中）和只允许 100（走满阶梯）。
// 页宽是「每个冷实例探一次」的模块级状态，所以一个进程只测一档，verify 用两种参数各跑一次。
const maxRange = Number(process.argv[2] || 100);
if (![1000, 100].includes(maxRange)) {
  console.error(`用法：node sites/dev/test-paging.mjs <1000|100>`);
  process.exit(1);
}

console.log(`[paging] 平台页宽上限=${maxRange}`);
const db = createStubDb(seedTables(), { maxRange });
const store = createStore(db);

await store.load({ reminders: true, events: [1], allUsers: true });

check(`reminders 整表 ${REMINDER_ROWS} 行全部载入`, store.allReminders().length === REMINDER_ROWS,
  `实际 ${store.allReminders().length}`);
check(`events 窗口 ${EVENT_ROWS} 行全部载入`, store.getAnalyticsEvents({ userId: 1 }).length === EVENT_ROWS,
  `实际 ${store.getAnalyticsEvents({ userId: 1 }).length}`);
check(`users 整表 ${USER_ROWS} 行全部载入`, store.listUsers().length === USER_ROWS,
  `实际 ${store.listUsers().length}`);
const accepted = maxRange >= 1000 ? 1000 : 100;
// store.load() 并行预读多张表，冷启动时各读一次阶梯（校验在 SDK 本地，不花网络往返），
// 定下来之后所有翻页都用同一个页宽。
check(`页宽最终探测为 ${accepted}`, Math.min(...db.attempts) === accepted && db.attempts.at(-1) === accepted,
  `出现过的页宽 ${[...new Set(db.attempts)].join(',')}`);
const firstSettled = db.attempts.indexOf(accepted);
check(`探测到页宽后不再试档`, db.attempts.slice(firstSettled).every((w) => w === accepted),
  `第 ${firstSettled} 次之后出现 ${[...new Set(db.attempts.slice(firstSettled))].join(',')}`);
const pages = Math.ceil(REMINDER_ROWS / accepted);
check(`翻页次数不少于 reminders 的行数/页宽（${pages} 页）`,
  db.attempts.filter((w) => w === accepted).length >= pages);

if (failures.length) {
  console.log(`\n[paging] ${failures.length} 项不合格：`);
  for (const f of failures) console.log(`  × ${f}`);
  process.exit(1);
}
console.log('\n[paging] 全部合格：宽页被拒时按阶梯降档，翻页取满主键去重，不漏行');
