/** multipart 上传的共享请求体边界；在 FormData 解析前限制字节数。 */

export class UploadRequestError extends Error {
  constructor(message: string, readonly status: 400 | 413) {
    super(message);
    this.name = 'UploadRequestError';
  }
}

/** 同时限制 Content-Length 与无长度头的 chunked 请求体，避免先完整缓冲再校验。 */
export async function readBoundedFormData(request: Request, maxBytes: number): Promise<FormData> {
  const declaredLength = Number(request.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new UploadRequestError('上传请求超过大小上限', 413);
  }
  if (!request.body) throw new UploadRequestError('上传请求为空', 400);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new UploadRequestError('上传请求超过大小上限', 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const contentType = request.headers.get('content-type');
  if (!contentType?.toLowerCase().startsWith('multipart/form-data;')) {
    throw new UploadRequestError('上传必须使用 multipart/form-data', 400);
  }
  try {
    return await new Response(Buffer.concat(chunks), { headers: { 'content-type': contentType } }).formData();
  } catch {
    throw new UploadRequestError('请求不是合法的表单数据', 400);
  }
}
