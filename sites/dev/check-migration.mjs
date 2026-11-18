/**
 * 校验 sites/migration.sql：既要落在平台支持的 SQL 子集里，也要和本地自检用的
 * 假数据库列契约（sites/dev/fake-db.mjs 的 TABLES）一一对应，
 * 免得「本地跑绿、上云才炸」或「上云建表成功但列名对不上 store」。
 *
 *   node sites/dev/check-migration.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TABLES } from './fake-db.mjs';
import { TABLE_COLUMNS } from '../src/columns.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SQL_PATH = resolve(HERE, '..', 'migration.sql');
const sql = readFileSync(SQL_PATH, 'utf-8');

const ALLOWED_TYPES = new Set(['boolean', 'integer', 'bigint', 'text', 'uuid', 'timestamptz', 'jsonb']);

/** 平台子集之外的构造，出现即失败。 */
const FORBIDDEN = [
  [/\bREFERENCES\b/i, '不支持外键（REFERENCES）'],
  [/\bCHECK\s*\(/i, '不支持 CHECK 约束'],
  [/\bDEFAULT\b/i, '本 schema 一律由 Function 供值，不写 DEFAULT'],
  [/\bGENERATED\b/i, '不支持生成列'],
  [/\bIDENTITY\b/i, '不支持 identity 列'],
  [/\bCREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|TRIGGER|PROCEDURE|VIEW|MATERIALIZED|SEQUENCE|EXTENSION)\b/i, '不支持函数/触发器/序列等 DDL'],
  [/\b(GRANT|REVOKE)\b/i, '权限走 accessPolicies，不写 GRANT/REVOKE'],
  [/\bROW\s+LEVEL\b/i, 'RLS 由平台策略管理'],
  [/\bINSERT\s+INTO\b/i, '迁移里不放种子数据'],
  [/\b(ALTER\s+TABLE)\b/i, '初始 schema 不掺 ALTER'],
  [/\bDROP\b/i, '初始 schema 不掺 DROP'],
  [/\b(TRUNCATE|DELETE\s+FROM|UPDATE\s+)\b/i, '迁移里不放 DML'],
  [/\bASC\b|\bDESC\b|NULLS\s+(FIRST|LAST)|USING\s+\w+|\bWHERE\b/i, '索引只允许普通列名'],
];

/** 关键列的类型约定：毫秒时间戳 bigint、JSON jsonb、开关 boolean、自增小整数 integer。 */
const MUST_BE = {
  bigint: ['ts', 'created_at', 'updated_at', 'resolved_at', 'expires_at', 'used_at', 'state_ts',
    'snooze_until', 'demo_seed_ts', 'generated_at', 'taken_at'],
  jsonb: ['volume', 'keywords', 'causes', 'psychological_risk', 'shadow_prediction',
    'risk_review', 'risk_reviews', 'facts'],
  boolean: ['is_emergency', 'is_demo', 'important', 'enabled', 'ai_generated'],
  integer: ['user_id', 'elder_id', 'font_size', 'snooze_count', 'timeout_minutes', 'version'],
};
const MUST_BE_TYPE = new Map();
for (const [type, cols] of Object.entries(MUST_BE)) {
  for (const col of cols) {
    const prev = MUST_BE_TYPE.get(col);
    if (prev && prev !== type) throw new Error(`约定表自相矛盾：${col} 既要 ${prev} 又要 ${type}`);
    MUST_BE_TYPE.set(col, type);
  }
}
/** 追加表 id = ts * 1024 + 随机位，远超 32 位，必须 bigint。 */
const BIGINT_ID_TABLES = new Set(['messages', 'emergency_logs', 'emotion_logs', 'analytics_events']);
/** 整数主键只有 users.id（用户号自增小整数）。 */
const INTEGER_ID_TABLES = new Set(['users']);
/** 字符串主键：会话/绑定令牌、提醒 id、绑定码、锁 id。 */
const TEXT_ID_TABLES = new Set(['sessions', 'bindings', 'reminders', 'bind_codes', 'locks']);

const failures = [];
const notes = [];
function fail(msg) { failures.push(msg); }

// ---- 1. 逐条语句解析 ----
const statements = sql
  .split('\n')
  .filter((line) => !/^\s*--/.test(line))
  .join('\n')
  .split(';')
  .map((s) => s.trim())
  .filter(Boolean);

const parsed = new Map(); // table -> { columns: Map<name,type>, pk: [], unique: [] }
const indexes = []; // { name, table, cols }

for (const raw of statements) {
  const stmt = raw.replace(/\s+/g, ' ').trim();

  const createTable = stmt.match(/^CREATE TABLE (?:IF NOT EXISTS )?app\.([a-z_]+) \(([\s\S]*)\)$/i);
  if (createTable) {
    const [, table, body] = createTable;
    if (parsed.has(table)) fail(`表 ${table} 重复建表`);
    const info = { columns: new Map(), pk: [], unique: [] };
    parsed.set(table, info);

    // 按顶层逗号切分（本 schema 的列定义里没有函数调用，括号只出现在表级约束里）
    const items = [];
    let depth = 0;
    let current = '';
    for (const ch of body) {
      if (ch === '(') depth += 1;
      if (ch === ')') depth -= 1;
      if (ch === ',' && depth === 0) { items.push(current); current = ''; continue; }
      current += ch;
    }
    items.push(current);

    for (const itemRaw of items) {
      const item = itemRaw.trim();
      if (!item) continue;
      const tableLevelPk = item.match(/^PRIMARY KEY \(([^)]*)\)$/i);
      if (tableLevelPk) {
        if (info.pk.length) fail(`${table}: PRIMARY KEY 声明出现多次`);
        info.pk = tableLevelPk[1].split(',').map((c) => c.trim().replace(/^"|"$/g, '')).filter(Boolean);
        continue;
      }
      const tableLevelUnique = item.match(/^UNIQUE \(([^)]*)\)$/i);
      if (tableLevelUnique) {
        info.unique.push(tableLevelUnique[1].split(',').map((c) => c.trim()).filter(Boolean));
        continue;
      }
      const col = item.match(/^([a-z_][a-z_0-9]*)\s+(boolean|integer|bigint|text|uuid|timestamptz|jsonb)(.*)$/i);
      if (!col) {
        fail(`${table}: 无法解析的定义（可能用了不支持的类型或写法）：${item}`);
        continue;
      }
      const [, name, type, restRaw] = col;
      const rest = restRaw.trim();
      if (info.columns.has(name)) fail(`${table}: 列 ${name} 重复`);
      info.columns.set(name, type.toLowerCase());
      if (!ALLOWED_TYPES.has(type.toLowerCase())) fail(`${table}.${name}: 类型 ${type} 不在支持子集内`);

      const tokens = rest.split(/\s+/).filter(Boolean);
      let sawNotNull = false;
      let sawPk = false;
      let sawUnique = false;
      for (let i = 0; i < tokens.length; i += 1) {
        const t = tokens[i].toUpperCase();
        if (t === 'NOT') {
          if (tokens[i + 1]?.toUpperCase() !== 'NULL') { fail(`${table}.${name}: NOT 后面必须是 NULL`); break; }
          sawNotNull = true;
          i += 1;
        } else if (t === 'NULL') {
          sawNotNull = false;
        } else if (t === 'PRIMARY' && tokens[i + 1]?.toUpperCase() === 'KEY') {
          if (sawPk) fail(`${table}.${name}: PRIMARY KEY 重复`);
          sawPk = true;
          info.pk.push(name);
          i += 1;
        } else if (t === 'UNIQUE') {
          sawUnique = true;
          info.unique.push([name]);
        } else {
          fail(`${table}.${name}: 不支持的列约束片段「${tokens.slice(i).join(' ')}」`);
          break;
        }
      }
      if (sawPk && !sawNotNull) notes.push(`${table}.${name}: 主键未显式 NOT NULL（PostgreSQL 会自动补，仅提示）`);

      const expectedType = MUST_BE_TYPE.get(name);
      if (expectedType && type.toLowerCase() !== expectedType) {
        fail(`${table}.${name}: 约定为 ${expectedType}，实际 ${type}`);
      }
      if (name === 'id') {
        if (BIGINT_ID_TABLES.has(table) && type.toLowerCase() !== 'bigint') {
          fail(`${table}.id: 追加表 id 由 ts*1024 生成，必须 bigint，实际 ${type}`);
        }
        if (INTEGER_ID_TABLES.has(table) && type.toLowerCase() !== 'integer') {
          fail(`${table}.id: 用户 id 应为 integer，实际 ${type}`);
        }
        if (TEXT_ID_TABLES.has(table) && type.toLowerCase() !== 'text') {
          fail(`${table}.id: 应为 text 令牌/编号，实际 ${type}`);
        }
      }
      if (table === 'weekly_reports' && (name === 'elder_id' || name === 'week_start') && !sawNotNull) {
        fail(`weekly_reports.${name}: 联合主键成员必须 NOT NULL`);
      }
    }
    if (!info.pk.length) fail(`表 ${table} 没有主键`);
    continue;
  }

  const createIndex = stmt.match(/^CREATE INDEX (?:IF NOT EXISTS )?([a-z_0-9]+) ON app\.([a-z_]+) \(([^)]*)\)$/i);
  if (createIndex) {
    const [, name, table, cols] = createIndex;
    indexes.push({ name, table, cols: cols.split(',').map((c) => c.trim()).filter(Boolean) });
    continue;
  }

  fail(`不是平台支持的语句形态（只允许 CREATE TABLE app.<t> 与普通 CREATE INDEX）：${stmt.slice(0, 80)}…`);
}

for (const [pattern, why] of FORBIDDEN) {
  if (pattern.test(sql)) fail(`migration.sql 含不支持/越界写法：${why}`);
}

// 平台校验器按语句形态识别 DDL，注释会被并进语句里判定为 unsupported_ddl（实测被拒过一次），
// 所以本文件必须是纯 DDL：说明写在这里和 BUILD_SPEC §4，不写进 SQL。
if (/--/.test(sql)) fail('migration.sql 不允许出现注释（--）：平台按语句形态校验，注释会触发 unsupported_ddl');
if (!/^CREATE TABLE app\./.test(sql.trimStart())) fail('migration.sql 必须直接以 CREATE TABLE app.<表名> 开头');
if (/"/.test(sql)) fail('migration.sql 不允许双引号标识符：平台只接受裸标识符（"time" 实测同样 unsupported_ddl）');

// 平台校验器把一批 SQL 关键字当保留字，列名撞上即 unsupported_ddl（实测 time / repeat 被拒）。
// 撞名的列改存别名，由 sites/src/store.js 的 COLUMN_ALIAS 成对转换，对上层仍是原字段名。
const RESERVED_IDENTIFIERS = new Set([
  'all', 'and', 'any', 'as', 'asc', 'check', 'column', 'date', 'default', 'delete', 'desc', 'distinct',
  'drop', 'exists', 'from', 'group', 'having', 'index', 'in', 'insert', 'interval', 'join', 'key',
  'limit', 'not', 'null', 'offset', 'on', 'or', 'order', 'primary', 'references', 'repeat', 'select',
  'table', 'time', 'timestamp', 'trigger', 'unique', 'update', 'user', 'using', 'values', 'where',
]);
for (const [table, info] of parsed) {
  if (RESERVED_IDENTIFIERS.has(table)) fail(`表名 ${table} 是平台保留字`);
  for (const name of info.columns.keys()) {
    if (RESERVED_IDENTIFIERS.has(name)) {
      fail(`${table}.${name}: 「${name}」是平台保留字，建表会被拒（改列名并同步 store.js 的 COLUMN_ALIAS 与 fake-db.mjs）`);
    }
  }
}
for (const idx of indexes) if (RESERVED_IDENTIFIERS.has(idx.name)) fail(`索引名 ${idx.name} 是平台保留字`);

// ---- 2. 与本地假数据库列契约对齐 ----
const sqlTables = new Set(parsed.keys());
const fakeTables = new Set(Object.keys(TABLES));
for (const t of fakeTables) if (!sqlTables.has(t)) fail(`迁移缺少假数据库里的表 ${t}`);
for (const t of sqlTables) if (!fakeTables.has(t)) fail(`迁移多出本地未校验的表 ${t}`);

for (const [t, conf] of Object.entries(TABLES)) {
  const info = parsed.get(t);
  if (!info) continue;
  const sqlCols = [...info.columns.keys()];
  for (const c of conf.columns) if (!info.columns.has(c)) fail(`${t} 缺少列 ${c}（本地 store 会写它）`);
  for (const c of sqlCols) if (!conf.columns.includes(c)) fail(`${t} 多出列 ${c}（本地 store 从不写，需同步 fake-db）`);
  const sqlPk = [...info.pk].sort().join(',');
  const fakePk = [...conf.pk].sort().join(',');
  if (sqlPk !== fakePk) fail(`${t} 主键不一致：迁移 [${info.pk.join(', ')}] vs 本地 [${conf.pk.join(', ')}]`);
  for (const key of conf.unique || []) {
    const hit = info.unique.some((u) => [...u].sort().join(',') === [...key].sort().join(','));
    if (!hit) fail(`${t} 缺少唯一约束 (${key.join(', ')})`);
  }
}

// ---- 3. 索引：列必须存在，且 BUILD_SPEC §4 点名的五个都在 ----
const REQUIRED_INDEXES = [
  ['messages', ['user_id', 'ts']],
  ['analytics_events', ['user_id', 'kind', 'ts']],
  ['reminders', ['user_id']],
  ['bindings', ['elder_id']],
  ['weekly_reports', ['elder_id', 'week_start']],
];
for (const idx of indexes) {
  const info = parsed.get(idx.table);
  if (!info) { fail(`索引 ${idx.name} 指向不存在的表 app.${idx.table}`); continue; }
  for (const c of idx.cols) if (!info.columns.has(c)) fail(`索引 ${idx.name} 引用 ${idx.table} 的不存在列 ${c}`);
}
for (const [table, cols] of REQUIRED_INDEXES) {
  if (!indexes.some((i) => i.table === table && i.cols.join(',') === cols.join(','))) {
    fail(`缺少 BUILD_SPEC §4 要求的索引：${table} (${cols.join(', ')})`);
  }
}

// ---- 4. 列清单：平台 SDK 不吃 select('*')，也不允许查不存在的表 ----
// 实测 select('*') → database_invalid_operation（login/users 全 500，不碰库的 health 200），
// 官方 assets 里 select('*') 出现 0 次。列名一律来自 sites/src/columns.js。
const storeSrc = readFileSync(resolve(HERE, '..', 'src', 'store.js'), 'utf-8');
if (/select\(\s*['"]\*['"]\s*\)/.test(storeSrc)) fail("sites/src/store.js 里还有 select('*')：平台 SDK 只接受显式列清单");
if (!/from '\.\/columns\.js'/.test(storeSrc)) fail('sites/src/store.js 未从 ./columns.js 取列清单');
for (const [, , table] of storeSrc.matchAll(/columnList\(\s*(['"])([a-z_]+)\1\s*\)/g)) {
  if (!TABLE_COLUMNS[table]) fail(`store.js 里 columnList('${table}')：columns.js 未登记表 ${table}`);
}
for (const [table, columns] of Object.entries(TABLE_COLUMNS)) {
  if (!TABLES[table]) fail(`columns.js 登记了表 ${table}，但 fake-db 的 TABLES 没有它（缺主键声明）`);
  if (!columns.length) fail(`columns.js 表 ${table} 列为空`);
}

// ---- 5. 报告 ----
console.log(`[migration] 解析到 ${parsed.size} 张表、${indexes.length} 个索引：`);
for (const [t, info] of parsed) {
  console.log(`  - app.${t}：${info.columns.size} 列，主键 (${info.pk.join(', ')})` +
    (info.unique.length ? `，唯一约束 ${info.unique.map((u) => `(${u.join(', ')})`).join(' ')}` : ''));
}
for (const idx of indexes) console.log(`  - 索引 ${idx.name} ON app.${idx.table} (${idx.cols.join(', ')})`);
for (const n of notes) console.log(`  · ${n}`);
if (failures.length) {
  console.log(`\n[migration] ${failures.length} 项不合格：`);
  for (const f of failures) console.log(`  × ${f}`);
  process.exit(1);
}
console.log('\n[migration] 全部合格：落在平台子集内，且与本地列契约一致');
