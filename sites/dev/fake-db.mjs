/**
 * 本地自检用的假站点数据库：只实现 sites/src/store.js 用到的那点子集
 * （from / select / eq / order / limit / insert / insertIfAbsent / update / delete，
 *  结果为 thenable 的 {data, error}），把行存进一个 JSON 文件，便于反复跑同一套在线测试。
 *
 * 用途是「在没有云站点时验证移植是否正确」，不是平台实现：
 * 列名与主键跟 sites/migration.sql 保持一致，写错列名/查不存在的表都会显式报错，
 * 免得本地跑绿、上云才炸。
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { TABLE_COLUMNS } from '../src/columns.js';

/**
 * 列名来自 sites/src/columns.js（Function 与本地共用的同一份，并与 sites/migration.sql 逐列核对）；
 * 这里只补充本地用来做冲突检测的主键与唯一约束。
 */
export const TABLES = {
  users: { pk: ['id'], unique: [['username']] },
  sessions: { pk: ['token'] },
  messages: { pk: ['id'] },
  emergency_logs: { pk: ['id'] },
  emotion_logs: { pk: ['id'] },
  analytics_events: { pk: ['id'] },
  reminders: { pk: ['id'] },
  bind_codes: { pk: ['code'] },
  bindings: { pk: ['token'] },
  weekly_reports: { pk: ['elder_id', 'week_start'] },
  locks: { pk: ['id'] },
};
for (const [table, conf] of Object.entries(TABLES)) {
  conf.columns = TABLE_COLUMNS[table];
  conf.unique = conf.unique || [];
}

function sameValue(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return String(a) === String(b);
}

/** 比较两列，NULL 排在末尾（与 PostgreSQL 默认一致）。 */
function compareValues(x, y, ascending) {
  if (x === y) return 0;
  if (x === null || x === undefined) return 1;
  if (y === null || y === undefined) return -1;
  return (x > y ? 1 : -1) * (ascending ? 1 : -1);
}

export function createFakeDb({ file, log = () => {} } = {}) {
  const tables = new Map(Object.keys(TABLES).map((name) => [name, []]));
  if (file && statSync(file, { throwIfNoEntry: false })) {
    try {
      const loaded = JSON.parse(readFileSync(file, 'utf-8'));
      for (const [name, rows] of Object.entries(loaded)) if (tables.has(name)) tables.set(name, rows);
    } catch (error) {
      throw new Error(`假数据库文件损坏：${file}（${error.message}）`);
    }
  }

  function persist() {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(Object.fromEntries(tables)), 'utf-8');
  }

  function rowsOf(name) {
    if (!tables.has(name)) return null;
    return tables.get(name);
  }

  function checkColumns(name, row) {
    const known = new Set(TABLES[name].columns);
    const unknown = Object.keys(row).filter((k) => !known.has(k));
    if (unknown.length) return { error: { code: '42703', message: `${name} 无此列: ${unknown.join(', ')}`, status: 400 } };
    return null;
  }

  function duplicate(name, row) {
    const conf = TABLES[name];
    const keys = [conf.pk, ...(conf.unique || [])];
    for (const key of keys) {
      if (key.some((k) => row[k] === undefined || row[k] === null)) continue;
      const hit = rowsOf(name).find((r) => key.every((k) => sameValue(r[k], row[k])));
      if (hit) return key;
    }
    return null;
  }

  class Query {
    constructor(name) {
      this.name = name;
      this.filters = [];
      this.projection = '*';
      this.projected = false;
      this.sorting = [];
      this.count = null;
      this.window = null;
      this.op = { kind: 'select' };
    }

    // 平台 SDK 的 select() 只决定返回哪些列，不会把已排队的 delete/update 变回查询，
    // 所以这里也不能改 op（.delete().eq(...).select('id') 要返回被删掉的行）。
    select(cols = '*') { this.projection = cols; this.projected = true; return this; }
    eq(col, value) { this.filters.push([col, value]); return this; }
    order(col, { ascending = true } = {}) { this.sorting.push({ col, ascending }); return this; }
    limit(n) { this.count = n; return this; }
    range(from, to) { this.window = { from, to }; return this; }
    insert(row) { this.op = { kind: 'insert', row }; return this; }
    insertIfAbsent(row, { onConflict } = {}) { this.op = { kind: 'insertIfAbsent', row, onConflict }; return this; }
    update(patch) { this.op = { kind: 'update', patch }; return this; }
    delete() { this.op = { kind: 'delete' }; return this; }

    matched() {
      const rows = rowsOf(this.name) || [];
      return rows.filter((r) => this.filters.every(([col, value]) => sameValue(r[col], value)));
    }

    project(row) {
      if (this.projection === '*') return { ...row };
      const cols = this.projection.split(',').map((c) => c.trim()).filter(Boolean);
      const out = {};
      for (const c of cols) out[c] = row[c];
      return out;
    }

    then(resolve) {
      resolve(this.execute());
    }

    execute() {
      const rows = rowsOf(this.name);
      if (!rows) return { data: null, error: { code: '42P01', message: `表不存在: ${this.name}`, status: 404 } };
      const { kind } = this.op;

      if (kind === 'insert' || kind === 'insertIfAbsent') {
        const bad = checkColumns(this.name, this.op.row);
        if (bad) return { data: null, error: bad.error };
        if (kind === 'insertIfAbsent') {
          const key = (this.op.onConflict || TABLES[this.name].pk).split(',').map((k) => k.trim());
          const exists = rows.some((r) => key.every((k) => sameValue(r[k], this.op.row[k])));
          if (exists) return { data: this.projected ? [] : null, error: null };
        } else {
          const dup = duplicate(this.name, this.op.row);
          if (dup) {
            return {
              data: null,
              error: { code: '23505', status: 409, message: `duplicate key value violates unique constraint "${this.name}_${dup.join('_')}"` },
            };
          }
        }
        rows.push({ ...this.op.row });
        persist();
        log(`insert ${this.name}`);
        // 不写 select() 的写入在平台上走 minimal，不回行；本地照此暴露「依赖返回行」的写法。
        return { data: this.projected ? [this.project(this.op.row)] : null, error: null };
      }

      if (kind === 'update') {
        const bad = checkColumns(this.name, this.op.patch);
        if (bad) return { data: null, error: bad.error };
        const hits = this.matched();
        for (const row of hits) Object.assign(row, this.op.patch);
        persist();
        log(`update ${this.name} ×${hits.length}`);
        return { data: this.projected ? hits.map((r) => this.project(r)) : null, error: null };
      }

      if (kind === 'delete') {
        const hits = this.matched();
        const rest = rows.filter((r) => !hits.includes(r));
        tables.set(this.name, rest);
        persist();
        log(`delete ${this.name} ×${hits.length}`);
        return { data: this.projected ? hits.map((r) => this.project(r)) : null, error: null };
      }

      let out = this.matched().map((r) => this.project(r));
      if (this.sorting.length) {
        const sorting = this.sorting;
        const tie = TABLES[this.name].pk;
        out.sort((a, b) => {
          for (const { col, ascending } of sorting) {
            const d = compareValues(a[col], b[col], ascending);
            if (d) return d;
          }
          // 排序列不唯一时按主键收口：range 翻页要求全局定序，否则本地也复现不了「跨页重叠」。
          for (const col of tie) {
            const d = compareValues(a[col], b[col], true);
            if (d) return d;
          }
          return 0;
        });
      }
      if (this.count != null) out = out.slice(0, this.count);
      if (this.window) {
        const { from, to } = this.window;
        out = from > 0 || to >= 0 ? out.slice(from, to + 1) : [];
      }
      return { data: out, error: null };
    }
  }

  return {
    from: (name) => new Query(name),
    __reset() {
      for (const [name] of tables) tables.set(name, []);
      persist();
    },
    __dump() {
      return Object.fromEntries(tables);
    },
  };
}

export function removeFakeDbFile(file) {
  rmSync(file, { force: true });
}
