/**
 * 警报工单域逻辑（纯函数，可离线测试）。
 * 语义对齐原项目 api_service/incident_service.py：
 * - 状态流转：待处理 → {已确认, 已解决, 误报}；已确认 → {已解决, 误报}
 * - 已解决/误报为终态；流转到相同状态幂等；备注 ≤500 字
 * 心理风险复核对齐 migrations/011 + caregiver_app incident_timeline：
 * - 仅「心理安全风险」类工单可复核，结论 ∈ 准确/误报/继续观察（独立于状态流转）
 */

export const INCIDENT_ALLOWED = {
  '待处理': ['已确认', '已解决', '误报'],
  '已确认': ['已解决', '误报'],
};
export const INCIDENT_TERMINAL = ['已解决', '误报'];
export const REVIEW_LABELS = ['准确', '误报', '继续观察'];
export const MAX_NOTE_LENGTH = 500;

export function isPsychIncident(incident) {
  const type = incident.category || incident.type || '';
  return type === '心理安全风险';
}

/** 状态流转。返回 {error} 或 {incident}（原地修改）。实时管线写入的工单可能缺 status，按「待处理」对待。 */
export function applyStatus(incident, { status, note = '', by = '家属', now = Date.now() } = {}) {
  if (!status) return { error: '缺少目标状态' };
  const current = incident.status || '待处理';
  if (current === status) { incident.status = current; return { incident }; } // 幂等
  const allowed = INCIDENT_ALLOWED[current];
  if (!allowed) return { error: `警报已「${current}」，处理完结，不能再变更` };
  if (!allowed.includes(status)) return { error: `非法状态流转：${current} → ${status}` };
  const noteText = String(note || '');
  if (noteText.length > MAX_NOTE_LENGTH) return { error: `处理备注最多 ${MAX_NOTE_LENGTH} 字` };
  incident.status = status;
  incident.resolution_note = noteText;
  incident.acknowledged_by = String(by || '家属');
  incident.updated_at = now;
  if (INCIDENT_TERMINAL.includes(status)) incident.resolved_at = now;
  return { incident };
}

/** 心理安全风险复核。返回 {error} 或 {incident}（原地修改）。 */
export function applyRiskReview(incident, { label, note = '', by = '家属', now = Date.now() } = {}) {
  if (!isPsychIncident(incident)) return { error: '只有「心理安全风险」警报需要复核' };
  if (!REVIEW_LABELS.includes(label)) return { error: '复核结论只能是 准确 / 误报 / 继续观察' };
  const noteText = String(note || '');
  if (noteText.length > MAX_NOTE_LENGTH) return { error: `复核备注最多 ${MAX_NOTE_LENGTH} 字` };
  const review = { label, note: noteText, by: String(by || '家属'), at: now };
  incident.risk_review = review;
  incident.risk_reviews = [...(incident.risk_reviews || []), review];
  incident.updated_at = now;
  return { incident };
}