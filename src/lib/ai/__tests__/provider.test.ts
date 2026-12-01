import { afterEach, describe, expect, it, vi } from 'vitest';
import { AI_MAX_RESPONSE_BYTES } from '@/lib/constants';
import { buildMockPayload } from '../mock';
import { extractJsonObject, MockProvider, OpenAICompatibleProvider } from '../provider';
import type { AiCompletionRequest, AiPromptMeta } from '../types';

const meta: AiPromptMeta = {
  mode: 'TUTOR',
  skill: 'WRITING',
  objective: '写一段自我介绍',
  targetLevel: 'A2',
  baseline: 'Hello, I am...',
};

function request(overrides: Partial<AiCompletionRequest> = {}): AiCompletionRequest {
  return {
    kind: 'task',
    system: 'system',
    user: 'user',
    temperature: 0.2,
    maxOutputTokens: 800,
    timeoutMs: 1000,
    meta,
    ...overrides,
  };
}

function successBody(content = '{"ok":true}') {
  return {
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('JSON 提取', () => {
  it('支持纯 JSON、代码块包裹与前后带文字', () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('结果如下：{"a":{"b":2}} 完毕')).toEqual({ a: { b: 2 } });
  });

  it('非法输入返回 null，不抛异常', () => {
    expect(extractJsonObject('no json here')).toBeNull();
    expect(extractJsonObject('[1,2,3]')).toBeNull();
    expect(extractJsonObject('{broken')).toBeNull();
  });
});

describe('MockProvider', () => {
  it('相同输入输出完全确定，且通过结构化协议', async () => {
    const provider = new MockProvider();
    const first = await provider.complete(request());
    const second = await provider.complete(request());
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.rawText).toBe(second.rawText);
      expect(first.json).toEqual(buildMockPayload('task', meta));
      expect(first.inputTokens).toBeGreaterThan(0);
      expect(first.outputTokens).toBeGreaterThan(0);
    }
    expect(provider.mode).toBe('mock');
  });
});

describe('OpenAICompatibleProvider', () => {
  const options = {
    baseUrl: 'https://api.example.com/v1/',
    apiKey: 'sk-test-1234567890',
    model: 'model-x',
  };

  it('成功时使用返回的 usage 并解析 JSON', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(successBody('```json\n{"ok":true}\n```')), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.json).toEqual({ ok: true });
      expect(result.inputTokens).toBe(100);
      expect(result.outputTokens).toBe(20);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(url).toBe('https://api.example.com/v1/chat/completions');
  });

  it.each([401, 403])('HTTP %i 返回 AUTH_ERROR，错误体脱敏且不猜测 Token', async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('bad key sk-abcdefgh12345678', { status })),
    );
    const result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('AUTH_ERROR');
      expect(result.message).toContain(String(status));
      expect(result.message).toContain('[key]');
      expect(result.message).not.toContain('abcdefgh12345678');
      expect(result.inputTokens).toBeNull();
      expect(result.outputTokens).toBeNull();
    }
  });

  it('HTTP 429 返回 RATE_LIMITED 并解析 Retry-After', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('rate limited', { status: 429, headers: { 'retry-after': '2' } })),
    );
    const result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('RATE_LIMITED');
      expect(result.retryAfterMs).toBe(2000);
    }
  });

  it.each([500, 502, 503, 504])('HTTP %i 返回 SERVER_ERROR，且保留状态码并脱敏', async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('server error sk-abcdefgh12345678', { status })),
    );
    const result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('SERVER_ERROR');
      expect(result.message).toContain(String(status));
      expect(result.message).toContain('[key]');
      expect(result.message).not.toContain('abcdefgh12345678');
    }
  });

  it('模型不可用返回 MODEL_UNAVAILABLE，不回退 Mock', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('model not found', { status: 404 })),
    );
    const result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('MODEL_UNAVAILABLE');
      expect(result.message).toContain('404');
    }
  });

  it('HTTP envelope 非法 JSON 返回 JSON_PARSE_ERROR，不误归为 NETWORK', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"choices":', { status: 200 })));
    const result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('JSON_PARSE_ERROR');
      expect(result.inputTokens).toBeNull();
      expect(result.outputTokens).toBeNull();
    }
  });

  it('模型内容不是 JSON 对象时返回 JSON_PARSE_ERROR，并保留已确认 usage', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(successBody('plain text')), { status: 200 })),
    );
    const result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('JSON_PARSE_ERROR');
      expect(result.inputTokens).toBe(100);
      expect(result.outputTokens).toBe(20);
    }
  });

  it.each([
    ['空响应体', ''],
    ['空 choices', JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 0 } })],
    ['空 content', JSON.stringify(successBody(''))],
  ])('%s 返回 EMPTY_PROVIDER_RESPONSE', async (_label, body) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
    const result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('EMPTY_PROVIDER_RESPONSE');
  });

  it('缺少 usage 时返回失败并标记 Token 未知，不用字符估算填充', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), { status: 200 })),
    );
    const result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('PROVIDER_ERROR');
      expect(result.inputTokens).toBeNull();
      expect(result.outputTokens).toBeNull();
    }
  });

  it('响应体超过大小上限时失败并取消读取', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-length': String(AI_MAX_RESPONSE_BYTES + 1) } })),
    );
    const result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('PROVIDER_ERROR');
      expect(result.message).toContain('字节上限');
    }
  });

  it('调用方已取消时不发起请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort();
    const result = await new OpenAICompatibleProvider(options).complete(request({ signal: controller.signal }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('CANCELLED');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('网络异常与真实超时分别归类，且 Token 未知', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    let result = await new OpenAICompatibleProvider(options).complete(request());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('NETWORK');
      expect(result.inputTokens).toBeNull();
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      })),
    );
    result = await new OpenAICompatibleProvider(options).complete(request({ timeoutMs: 5 }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('TIMEOUT');
      expect(result.inputTokens).toBeNull();
      expect(result.outputTokens).toBeNull();
    }
  });
});
