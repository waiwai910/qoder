/**
 * 上传解析（Sites 版替代 server/multipart.js）。
 *
 * 原文件头注释已声明「仅用于本地开发服务器；Sites 运行时使用平台自带的请求解析」，
 * 因此这里改用运行时内置的 multipart 解析（request.formData()），
 * 但保持与 parseMultipart 相同的输出形状：[{name, filename, contentType, data}]。
 * 唯一差异：data 由 Buffer 换成 Uint8Array（站点函数运行时没有 Node Buffer）。
 */

export async function readParts(request) {
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    throw new Error('expected multipart/form-data');
  }
  const form = await request.formData();
  const parts = [];
  for (const [name, value] of form.entries()) {
    if (typeof value === 'string') {
      parts.push({ name, filename: null, contentType: null, data: new TextEncoder().encode(value) });
    } else {
      parts.push({
        name,
        filename: value.name || null,
        contentType: value.type || null,
        data: new Uint8Array(await value.arrayBuffer()),
      });
    }
  }
  return parts;
}

/** 文本字段值（缺失返回空串）。 */
export function partText(part) {
  return part ? new TextDecoder('utf-8').decode(part.data).trim() : '';
}

/** 二进制字段值（缺失返回空字节，调用方按长度判定）。 */
export function partBytes(part) {
  return part && part.data ? part.data : new Uint8Array(0);
}
