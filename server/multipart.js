/**
 * 极简 multipart/form-data 解析（Buffer 安全，支持二进制音频/图片）。
 * 仅用于本地开发服务器；Sites 运行时使用平台自带的请求解析。
 */

export function parseMultipart(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!match) throw new Error('缺少 multipart boundary');
  const boundary = Buffer.from(`--${match[1] || match[2]}`);
  const parts = [];

  let start = buffer.indexOf(boundary);
  while (start >= 0) {
    const next = buffer.indexOf(boundary, start + boundary.length);
    if (next < 0) break;
    // 当前 part 的内容在 start+boundary.length 到 next 之间（去掉首尾 CRLF）
    let partStart = start + boundary.length;
    if (buffer[partStart] === 0x0d && buffer[partStart + 1] === 0x0a) partStart += 2;
    let partEnd = next;
    if (buffer[partEnd - 2] === 0x0d && buffer[partEnd - 1] === 0x0a) partEnd -= 2;
    const partBuf = buffer.subarray(partStart, partEnd);

    const headerEnd = partBuf.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      const headerText = partBuf.subarray(0, headerEnd).toString('utf-8');
      const body = partBuf.subarray(headerEnd + 4);
      const nameMatch = /name="([^"]*)"/i.exec(headerText);
      const fileMatch = /filename="([^"]*)"/i.exec(headerText);
      const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headerText);
      parts.push({
        name: nameMatch ? nameMatch[1] : '',
        filename: fileMatch ? fileMatch[1] : null,
        contentType: typeMatch ? typeMatch[1].trim() : null,
        data: body,
      });
    }
    start = next;
  }
  return parts;
}