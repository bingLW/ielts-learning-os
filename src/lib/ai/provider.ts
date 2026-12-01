/**
 * Provider Adapter：屏蔽不同模型供应商的差异。
 *
 * 默认 mock（确定性输出、零费用）；external 走 OpenAI 兼容协议，
 * 只有在设置页显式开启且环境变量提供密钥时才会被选中。
 */

import { AI_MAX_RESPONSE_BYTES } from '@/lib/constants';
import { estimateTokens } from './meter';
import { buildMockPayload } from './mock';
import { redactText } from './privacy';
import type {
  AiCompletionFailure,
  AiCompletionRequest,
  AiCompletionResult,
  AiProvider,
  AiProviderErrorCode,
} from './types';

export function extractJsonObject(raw: string): unknown {
  let text = raw.trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

class ResponseTooLargeError extends Error {}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  const declaredLength = Number(response.headers.get('content-length') ?? 0);
  if (declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError(`响应超过 ${maxBytes} 字节上限`);
  }
  if (!response.body) return response.text();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ResponseTooLargeError(`响应超过 ${maxBytes} 字节上限`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.floor(seconds * 1000));
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? undefined : Math.max(0, timestamp - Date.now());
}

function providerError(
  code: AiProviderErrorCode,
  message: string,
  started: number,
  inputTokens: number | null = null,
  outputTokens: number | null = null,
  extra: Partial<Pick<AiCompletionFailure, 'retryAfterMs' | 'rawText'>> = {},
): AiCompletionFailure {
  return {
    ok: false,
    code,
    message,
    latencyMs: Date.now() - started,
    inputTokens,
    outputTokens,
    ...extra,
  };
}

export class MockProvider implements AiProvider {
  readonly mode = 'mock' as const;
  readonly provider = 'mock';
  readonly model: string;

  constructor(model = 'mock-deterministic') {
    this.model = model;
  }

  async complete(request: AiCompletionRequest): Promise<AiCompletionResult> {
    const started = Date.now();
    if (request.signal?.aborted) {
      return providerError('CANCELLED', '调用已取消', started);
    }
    const payload = buildMockPayload(request.kind, request.meta);
    const rawText = JSON.stringify(payload);
    return {
      ok: true,
      rawText,
      json: payload,
      inputTokens: estimateTokens(`${request.system}\n${request.user}`),
      outputTokens: estimateTokens(rawText),
      latencyMs: Date.now() - started,
    };
  }
}

export interface ExternalProviderOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export class OpenAICompatibleProvider implements AiProvider {
  readonly mode = 'external' as const;
  readonly provider = 'openai-compatible';
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(options: ExternalProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.model = options.model;
  }

  async complete(request: AiCompletionRequest): Promise<AiCompletionResult> {
    const started = Date.now();
    if (request.signal?.aborted) {
      return providerError('CANCELLED', '调用已取消', started);
    }

    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener('abort', abortFromCaller, { once: true });
    const timer = setTimeout(() => controller.abort(), request.timeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          temperature: request.temperature,
          max_tokens: request.maxOutputTokens,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: request.system },
            { role: 'user', content: request.user },
          ],
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let body = '';
        try {
          body = redactText(await readLimitedText(response, 4096));
        } catch (error) {
          body = error instanceof ResponseTooLargeError ? '[响应体过大]' : '[响应体读取失败]';
        }
        const retryAfter = retryAfterMs(response.headers.get('retry-after'));
        const code: AiProviderErrorCode =
          response.status === 401 || response.status === 403
            ? 'AUTH_ERROR'
            : response.status === 404
              ? 'MODEL_UNAVAILABLE'
              : response.status === 429
                ? 'RATE_LIMITED'
                : response.status >= 500 && response.status <= 599
                  ? 'SERVER_ERROR'
                  : 'PROVIDER_ERROR';
        return providerError(
          code,
          `Provider 返回 ${response.status}：${body.slice(0, 200)}`,
          started,
          null,
          null,
          retryAfter === undefined ? {} : { retryAfterMs: retryAfter },
        );
      }

      const responseText = await readLimitedText(response, AI_MAX_RESPONSE_BYTES);
      if (!responseText.trim()) {
        return providerError('EMPTY_PROVIDER_RESPONSE', 'Provider 返回空响应体', started);
      }
      let body: unknown;
      try {
        body = JSON.parse(responseText);
      } catch {
        return providerError('JSON_PARSE_ERROR', 'Provider 响应不是合法 JSON', started);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return providerError('JSON_PARSE_ERROR', 'Provider 响应 JSON 结构无效', started);
      }

      const envelope = body as {
        choices?: Array<{ message?: { content?: unknown } }>;
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      };
      const content = envelope.choices?.[0]?.message?.content;
      if (content === undefined || content === null || content === '') {
        return providerError('EMPTY_PROVIDER_RESPONSE', 'Provider 返回空响应', started);
      }
      if (typeof content !== 'string') {
        return providerError('PROVIDER_ERROR', 'Provider 响应 content 类型无效', started);
      }
      if (!content.trim()) {
        return providerError('EMPTY_PROVIDER_RESPONSE', 'Provider 返回空内容', started);
      }

      const inputTokens = envelope.usage?.prompt_tokens;
      const outputTokens = envelope.usage?.completion_tokens;
      if (
        typeof inputTokens !== 'number' ||
        !Number.isInteger(inputTokens) ||
        inputTokens < 0 ||
        typeof outputTokens !== 'number' ||
        !Number.isInteger(outputTokens) ||
        outputTokens < 0
      ) {
        return providerError(
          'PROVIDER_ERROR',
          'Provider 未返回可确认的 Token usage',
          started,
          null,
          null,
          { rawText: content.slice(0, 2000) },
        );
      }

      const json = extractJsonObject(content);
      if (json === null) {
        return providerError(
          'JSON_PARSE_ERROR',
          '模型返回内容不是合法 JSON 对象',
          started,
          inputTokens,
          outputTokens,
          { rawText: content.slice(0, 2000) },
        );
      }
      return {
        ok: true,
        rawText: content,
        json,
        inputTokens,
        outputTokens,
        latencyMs: Date.now() - started,
      };
    } catch (error) {
      if (request.signal?.aborted) {
        return providerError('CANCELLED', '调用已取消', started);
      }
      if (controller.signal.aborted) {
        return providerError('TIMEOUT', `请求超过 ${request.timeoutMs}ms 被中止`, started);
      }
      if (error instanceof ResponseTooLargeError) {
        return providerError('PROVIDER_ERROR', error.message, started);
      }
      return providerError(
        'NETWORK',
        `网络请求失败：${redactText(String(error)).slice(0, 200)}`,
        started,
      );
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', abortFromCaller);
    }
  }
}
