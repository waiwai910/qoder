/**
 * 胖墩儿 · 站点函数的错误日志格式化。
 *
 * 公网一律回 500「服务内部错误」，唯一能定位问题的就是函数输出日志；而平台文档要求
 * 不转发原始 provider 报文、不打印密钥/签名 URL，所以这里只取白名单字段，
 * 再折掉 URL、长令牌，并按长度截断。
 */

export function redact(value, max = 200) {
  const text = value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  return text
    .replace(/(apikey|authorization|bearer|token=|password=|key=)[^\s,;&]*/gi, '$1‹redacted›')
    .replace(/https?:\/\/\S+/g, '‹url›')
    // 只折真正像令牌的长串（base64/JWT，无空格且 ≥32）；database_invalid_operation 这类错误码要留下。
    .replace(/[A-Za-z0-9+/=]{32,}/g, '‹opaque›')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * 把 catch 到的错误压成一行：code / name / message / 前几帧栈。
 * 平台 DB SDK 是 throw（不是 {data,error}），栈里既能看到 store 的哪个 load*，
 * 也能看到 SDK 拒绝的是哪个方法——这一行就是公网唯一的现场。
 */
export function describeError(error) {
  if (!error) return 'null';
  const frames = String(error.stack || '')
    .split('\n')
    .slice(1, 7)
    .map((line) => line.trim().replace(/^at\s+/, ''))
    .join(' ← ');
  const code = redact(error.code, 48);
  const message = redact(error.message, 240);
  const phase = error.phaseLabel ? `phase=${redact(error.phaseLabel, 24)} ` : '';
  return `${phase}code=${code || '-'} name=${redact(error.name, 32) || '-'} message=${message || '-'}${frames ? ` at=${redact(frames, 320)}` : ''}`;
}
