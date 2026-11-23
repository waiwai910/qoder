/**
 * 胖墩儿 · 站点数据库列清单（单一事实源）
 *
 * 平台 DB SDK 只接受显式列清单：官方 assets 里 select('*') 出现 0 次，实测 select('*') 直接
 * 回 database_invalid_operation（login/users 全 500，不碰库的 health 200）。所以列名集中在这里，
 * store 写 .select(TABLE_COLUMNS[t].join(','))，本地假数据库与迁移校验共用同一份，防止三处漂移。
 *
 * reminders 的 time / repeat 是平台保留字，列名存成 time_text / repeat_rule，
 * 由 sites/src/store.js 的 COLUMN_ALIAS 成对转换，对上层仍是 time / repeat。
 */

export const TABLE_COLUMNS = {
  users: [
    'id', 'username', 'nickname', 'age_group', 'city', 'font_size', 'volume',
    'emergency_contact_name', 'emergency_contact_relation', 'emergency_contact_phone',
    'emergency_contact_2_name', 'emergency_contact_2_relation', 'emergency_contact_2_phone',
    'is_demo', 'demo_seed_ts', 'created_at',
  ],
  sessions: ['token', 'user_id', 'device_id', 'created_at'],
  messages: ['id', 'user_id', 'role', 'content', 'emotion_level', 'is_emergency', 'ts'],
  emergency_logs: ['id', 'user_id', 'trigger_word', 'user_input', 'contact_name', 'contact_phone', 'ts'],
  emotion_logs: ['id', 'user_id', 'level', 'keywords', 'user_input', 'ts'],
  analytics_events: [
    'id', 'user_id', 'kind', 'username', 'nickname', 'text', 'level', 'keywords', 'causes',
    'psychological_risk', 'shadow_prediction', 'trigger_word', 'category', 'contact_name',
    'contact_phone', 'level_incident', 'status', 'notified_whom', 'resolution_note',
    'acknowledged_by', 'resolved_at', 'updated_at', 'risk_review', 'risk_reviews',
    'emotion_v2_review', 'emotion_v2_reviews',
    'source_reminder_id', 'ts',
  ],
  reminders: [
    'id', 'user_id', 'title', 'time_text', 'kind', 'important', 'state', 'state_ts', 'created_by',
    'repeat_rule', 'effective_from', 'effective_until', 'enabled', 'snooze_count', 'snooze_until',
    'timeout_minutes', 'version', 'ts',
  ],
  bind_codes: ['code', 'elder_id', 'created_at', 'expires_at', 'used_at', 'used_by_phone'],
  bindings: ['token', 'elder_id', 'phone', 'nickname', 'relation', 'created_at'],
  weekly_reports: ['elder_id', 'week_start', 'report_text', 'ai_generated', 'facts', 'generated_at'],
  locks: ['id', 'taken_at', 'reason'],
};

/** 平台 SDK 的列清单参数是逗号分隔字符串。 */
export function columnList(table) {
  const columns = TABLE_COLUMNS[table];
  if (!columns) throw new Error(`columns: 未登记的表 ${table}`);
  return columns.join(',');
}
