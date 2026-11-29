import { describe, expect, it } from 'vitest';
import { readBoundedFormData, UploadRequestError } from '@/lib/services/uploadRequest';

function chunkedRequest(chunks: Uint8Array[], contentType = 'multipart/form-data; boundary=test'): Request {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Request('http://local/upload', {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: body as BodyInit,
    duplex: 'half',
  } as RequestInit);
}

describe('有界 multipart 请求解析', () => {
  it('在 Content-Length 超限时不读取请求体', async () => {
    const request = new Request('http://local/upload', { method: 'POST', headers: { 'content-length': '11' } });
    await expect(readBoundedFormData(request, 10)).rejects.toMatchObject({
      name: 'UploadRequestError', status: 413,
    });
  });

  it('无 Content-Length 的 chunked 请求超限时取消读取并返回 413', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8));
        controller.enqueue(new Uint8Array(8));
      },
      cancel() { cancelled = true; },
    });
    const request = new Request('http://local/upload', {
      method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=test' },
      body: body as BodyInit, duplex: 'half',
    } as RequestInit);
    await expect(readBoundedFormData(request, 10)).rejects.toBeInstanceOf(UploadRequestError);
    expect(cancelled).toBe(true);
  });

  it('拒绝空请求和非 multipart 内容类型', async () => {
    await expect(readBoundedFormData(new Request('http://local/upload'), 10)).rejects.toMatchObject({ status: 400 });
    await expect(readBoundedFormData(chunkedRequest([new Uint8Array([1])], 'application/json'), 10)).rejects.toMatchObject({ status: 400 });
  });

  it('合法 multipart 在边界内正常解析', async () => {
    const form = new FormData();
    form.append('title', 'local material');
    const request = new Request('http://local/upload', { method: 'POST', body: form });
    const parsed = await readBoundedFormData(request, 4096);
    expect(parsed.get('title')).toBe('local material');
  });
});
