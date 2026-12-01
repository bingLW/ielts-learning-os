import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import { AI_MAX_RETRIES } from '@/lib/constants';
import { estimateMaxCallCostUsd } from '../meter';
import { redactText } from '../privacy';
import { buildMockPayload } from '../mock';
import { renderPrompt } from '../prompts';
import type { AiPromptMeta } from '../types';

process.env.AI_CREDENTIALS_SECRET ??= 'ielts-v271-integration-test-secret';
process.env.AI_PROVIDER_API_KEY = 'sk-test-1234567890';
process.env.AI_PROVIDER_BASE_URL = 'https://provider.example.test/v1';

const { prisma, cleanup } = await createTestDb();
const { runAiCompletion } = await import('../orchestrator');
const { ensurePromptRegistry } = await import('../registry');
const { OpenAICompatibleProvider } = await import('../provider');
const aiConfig = await import('../config');

const META: AiPromptMeta = {
  mode: 'TUTOR',
  skill: 'WRITING',
  objective: '用 5 句话描述一次难忘的旅行',
  targetLevel: 'B1',
  baseline: 'Last year I went to the beach with my family.',
};

function successResponse(): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(buildMockPayload('hint', META)) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

async function configureExternal(consent = true): Promise<void> {
  await prisma.aIEngineSetting.update({
    where: { id: 'default' },
    data: { externalAiEnabled: true, dailyBudgetUsd: 1, monthlyBudgetUsd: 20 },
  });
  await prisma.learnerProfile.upsert({
    where: { id: 'default' },
    create: { id: 'default', externalAiConsent: consent },
    update: { externalAiConsent: consent },
  });
}

function completion(meta: AiPromptMeta = META) {
  return runAiCompletion({ prisma, promptKind: 'hint', meta, maxOutputTokens: 100 });
}

async function reservedUsd(): Promise<number> {
  return (await prisma.aIEngineSetting.findUniqueOrThrow({ where: { id: 'default' } })).budgetReservedUsd;
}

beforeAll(async () => {
  await ensurePromptRegistry(prisma);
  await prisma.userProfile.create({ data: { id: 1, timezone: 'America/Phoenix' } });
  await prisma.aIEngineSetting.create({ data: { id: 'default' } });
  await prisma.aIModelConfig.create({
    data: {
      id: 'external-test-model',
      provider: 'openai-compatible',
      model: 'test-model',
      label: '测试外部模型',
      active: true,
      isDefault: true,
      inputPricePerMtok: 1,
      outputPricePerMtok: 1,
    },
  });
});

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await prisma.aICallLog.deleteMany();
  await prisma.aIEngineSetting.update({
    where: { id: 'default' },
    data: {
      externalAiEnabled: false,
      dailyBudgetUsd: 1,
      monthlyBudgetUsd: 20,
      budgetReservedUsd: 0,
    },
  });
  await prisma.aIModelConfig.update({
    where: { id: 'external-test-model' },
    data: { inputPricePerMtok: 1, outputPricePerMtok: 1 },
  });
  await prisma.learnerProfile.upsert({
    where: { id: 'default' },
    create: { id: 'default', externalAiConsent: false },
    update: { externalAiConsent: false },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await prisma.$disconnect();
  cleanup();
});

describe('v2.7.1 外发同意与预算安全', () => {
  it('mock 无同意且零预算仍可使用', async () => {
    await prisma.aIEngineSetting.update({
      where: { id: 'default' },
      data: { dailyBudgetUsd: 0, monthlyBudgetUsd: 0 },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await completion();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.status).toBe('MOCK');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('external 无同意写 BLOCKED 并返回 PRECONDITION，不调用 Provider', async () => {
    await configureExternal(false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await completion();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('PRECONDITION');
    expect(result.logId).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    const log = await prisma.aICallLog.findUniqueOrThrow({ where: { id: result.logId! } });
    expect(log.status).toBe('BLOCKED');
    expect(log.errorCode).toBe('EXTERNAL_AI_CONSENT_REQUIRED');
    expect(await reservedUsd()).toBe(0);
  });

  it('external 零预算首次调用即拒绝，mock 不受此门槛影响', async () => {
    await configureExternal(true);
    await prisma.aIEngineSetting.update({
      where: { id: 'default' },
      data: { dailyBudgetUsd: 0 },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await completion();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('BUDGET_EXCEEDED');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await prisma.aICallLog.count({ where: { status: 'BLOCKED' } })).toBe(1);
  });

  it('external 模型价格为零时仍调用 Provider，但预算预占与结算始终为零', async () => {
    await configureExternal(true);
    await prisma.aIModelConfig.update({
      where: { id: 'external-test-model' },
      data: { inputPricePerMtok: 0, outputPricePerMtok: 0 },
    });
    const fetchMock = vi.fn(async () => successResponse());
    vi.stubGlobal('fetch', fetchMock);

    const result = await completion();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe('OK');
      expect(result.estimatedCostUsd).toBe(0);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await reservedUsd()).toBe(0);
    const log = await prisma.aICallLog.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
    expect(log).toMatchObject({ status: 'OK', estimatedCostUsd: 0 });
  });

  it('外发前统一脱敏路径、邮箱、key 与文件 URL，日志不含敏感原文', async () => {
    await configureExternal(true);
    const sensitive = '联系 a@b.com，key sk-abcdefgh12345678，/Users/bing/secret.docx，https://cdn.example/a.mp3';
    const fetchMock = vi.fn<typeof fetch>(async () => successResponse());
    vi.stubGlobal('fetch', fetchMock);

    const result = await completion({ ...META, objective: sensitive });
    expect(result.ok).toBe(true);
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      messages: Array<{ content: string }>;
    };
    const sent = body.messages.map((message) => message.content).join('\n');
    expect(sent).toContain('[email]');
    expect(sent).toContain('[key]');
    expect(sent).toContain('[path]');
    expect(sent).toContain('[file-url]');
    expect(sent).not.toContain('a@b.com');
    expect(sent).not.toContain('/Users/bing');
    expect(sent).not.toContain('sk-abcdefgh12345678');
    if (result.ok) {
      const log = await prisma.aICallLog.findUniqueOrThrow({ where: { id: result.logId } });
      expect(log.redactedMetadataJson).not.toContain('a@b.com');
      expect(log.redactedMetadataJson).not.toContain('/Users/bing');
    }
  });

  it('Provider 503 有限重试后原子释放预占，并保留每次 attempt 日志', async () => {
    await configureExternal(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('provider unavailable', { status: 503 })));

    const result = await completion();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SERVER_ERROR');
    expect(await reservedUsd()).toBe(0);
    const logs = await prisma.aICallLog.findMany({ orderBy: { createdAt: 'asc' } });
    expect(logs).toHaveLength(2);
    expect(logs.every((log) => log.errorCode === 'SERVER_ERROR')).toBe(true);
    expect(logs.every((log) => log.estimatedCostUsd === null)).toBe(true);
    expect(new Set(logs.map((log) => log.requestId)).size).toBe(2);
  });

  it.each([
    { status: 429, code: 'RATE_LIMITED', calls: 2 },
    { status: 404, code: 'MODEL_UNAVAILABLE', calls: 1 },
  ])('Provider HTTP $status 返回 $code，不回退 Mock', async ({ status, code, calls }) => {
    await configureExternal(true);
    const fetchMock = vi.fn(async () => new Response('unavailable sk-abcdefgh12345678', { status }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await completion();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe(code);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    expect(await reservedUsd()).toBe(0);
    const log = await prisma.aICallLog.findUniqueOrThrow({ where: { id: result.logId! } });
    expect(log).toMatchObject({ status: 'ERROR', errorCode: code });
    expect(log.redactedMetadataJson).not.toContain('sk-abcdefgh12345678');
  });

  it('Provider 返回非法 JSON 时标记 INVALID_OUTPUT，释放预占且不回退 Mock', async () => {
    await configureExternal(true);
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ choices: [{ message: { content: 'not json' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);

    const result = await completion();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('JSON_PARSE_ERROR');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await reservedUsd()).toBe(0);
    const log = await prisma.aICallLog.findUniqueOrThrow({ where: { id: result.logId! } });
    expect(log).toMatchObject({ status: 'INVALID_OUTPUT', errorCode: 'JSON_PARSE_ERROR' });
    expect(log.estimatedCostUsd).not.toBeNull();
  });

  it('Provider 超时重试后释放预占，错误状态为 TIMEOUT', async () => {
    await configureExternal(true);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await runAiCompletion({
      prisma,
      promptKind: 'hint',
      meta: META,
      maxOutputTokens: 100,
      timeoutMs: 5,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('TIMEOUT');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await reservedUsd()).toBe(0);
    const logs = await prisma.aICallLog.findMany({ orderBy: { createdAt: 'asc' } });
    expect(logs).toHaveLength(2);
    expect(logs.every((log) => log.status === 'TIMEOUT' && log.errorCode === 'TIMEOUT')).toBe(true);
    expect(new Set(logs.map((log) => log.requestId)).size).toBe(2);
  });

  it('Provider 抛异常时释放预占，错误摘要脱敏', async () => {
    await configureExternal(true);
    vi.spyOn(OpenAICompatibleProvider.prototype, 'complete').mockRejectedValue(
      new Error('unexpected /Users/bing/private/trace'),
    );

    const result = await completion();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('PROVIDER_ERROR');
    expect(await reservedUsd()).toBe(0);
    const log = await prisma.aICallLog.findUniqueOrThrow({ where: { id: result.logId! } });
    expect(log.status).toBe('ERROR');
    expect(log.redactedMetadataJson).not.toContain('/Users/bing/private');
  });

  it('Schema 不匹配返回 SCHEMA_VALIDATION_ERROR 并保留已确认费用', async () => {
    await configureExternal(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ choices: [{ message: { content: '{"unexpected":true}' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      { status: 200 },
    )));

    const result = await completion();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('SCHEMA_VALIDATION_ERROR');
    expect(await reservedUsd()).toBe(0);
    const log = await prisma.aICallLog.findUniqueOrThrow({ where: { id: result.logId! } });
    expect(log).toMatchObject({ status: 'INVALID_OUTPUT', errorCode: 'SCHEMA_VALIDATION_ERROR' });
    expect(log.estimatedCostUsd).not.toBeNull();
    expect(await prisma.aILearningTurn.count()).toBe(0);
  });

  it('成功响应缺少 usage 时失败，日志 Token 与成本均为未知', async () => {
    await configureExternal(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify(buildMockPayload('hint', META)) } }] }),
      { status: 200 },
    )));

    const result = await completion();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('PROVIDER_ERROR');
    expect(await reservedUsd()).toBe(0);
    const log = await prisma.aICallLog.findUniqueOrThrow({ where: { id: result.logId! } });
    expect(log).toMatchObject({ inputTokens: null, outputTokens: null, estimatedCostUsd: null });
  });

  it('调用方取消会终止请求、停止重试并释放预占', async () => {
    await configureExternal(true);
    const controller = new AbortController();
    let started!: () => void;
    const providerStarted = new Promise<void>((resolve) => { started = resolve; });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      started();
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);

    const pending = runAiCompletion({ prisma, promptKind: 'hint', meta: META, maxOutputTokens: 100, signal: controller.signal });
    await providerStarted;
    controller.abort();
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('CANCELLED');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await reservedUsd()).toBe(0);
    const log = await prisma.aICallLog.findUniqueOrThrow({ where: { id: result.logId! } });
    expect(log).toMatchObject({ status: 'ERROR', errorCode: 'CANCELLED', estimatedCostUsd: null });
  });

  it('全局 deadline 到期后不再发起第二次 Provider 请求', async () => {
    await configureExternal(true);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);

    const startedAt = Date.now();
    const result = await runAiCompletion({
      prisma,
      promptKind: 'hint',
      meta: META,
      maxOutputTokens: 100,
      timeoutMs: 30,
      totalTimeoutMs: 50,
    });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('TIMEOUT');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await reservedUsd()).toBe(0);
  });

  it('请求进行中全局 deadline 先到期时返回 TIMEOUT 而不是 CANCELLED', async () => {
    await configureExternal(true);
    let started!: () => void;
    const providerStarted = new Promise<void>((resolve) => { started = resolve; });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      started();
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);

    const pending = runAiCompletion({
      prisma,
      promptKind: 'hint',
      meta: META,
      maxOutputTokens: 100,
      timeoutMs: 10_000,
      totalTimeoutMs: 400,
    });
    await Promise.race([
      providerStarted,
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const result = await pending;
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('TIMEOUT');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await reservedUsd()).toBe(0);
    const log = await prisma.aICallLog.findUniqueOrThrow({ where: { id: result.logId! } });
    expect(log).toMatchObject({ status: 'TIMEOUT', errorCode: 'TIMEOUT', estimatedCostUsd: null });
  });

  it('预占事务内重读 externalAiEnabled，关闭后不发起 HTTP', async () => {
    await configureExternal(true);
    const originalLoad = aiConfig.loadEngineConfig;
    vi.spyOn(aiConfig, 'loadEngineConfig').mockImplementationOnce(async (client) => {
      const config = await originalLoad(client);
      await prisma.aIEngineSetting.update({ where: { id: 'default' }, data: { externalAiEnabled: false } });
      return config;
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await completion();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('EXTERNAL_AI_DISABLED');
    expect(fetchMock).not.toHaveBeenCalled();
    const log = await prisma.aICallLog.findUniqueOrThrow({ where: { id: result.logId! } });
    expect(log).toMatchObject({ status: 'BLOCKED', errorCode: 'EXTERNAL_AI_DISABLED' });
  });

  it('事务 CAS 预占、设置更新不覆盖预留、并发只允许预算内调用', async () => {
    await configureExternal(true);
    const rendered = renderPrompt('hint', META);
    const system = redactText(rendered.system);
    const user = redactText(rendered.user);
    const upperBound = estimateMaxCallCostUsd(system, user, 100, {
      inputPricePerMtok: 1,
      outputPricePerMtok: 1,
    });
    // 上限留出一个最小计价单位，确保完整重试预算可容纳，第二次则被剩余额度拒绝。
    const availableBudget = upperBound * (AI_MAX_RETRIES + 1) + 0.000001;
    await prisma.aIEngineSetting.update({
      where: { id: 'default' },
      data: { dailyBudgetUsd: availableBudget, monthlyBudgetUsd: availableBudget },
    });

    let release!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => { release = resolve; });
    let started!: () => void;
    const providerStarted = new Promise<void>((resolve) => { started = resolve; });
    const fetchMock = vi.fn(async () => {
      started();
      return response;
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = completion();
    await providerStarted;
    expect(await reservedUsd()).toBeCloseTo(upperBound * (AI_MAX_RETRIES + 1), 9);

    // 设置变更只改 warnPercent，不得清零进行中的预占。
    await prisma.aIEngineSetting.update({
      where: { id: 'default' },
      data: { warnPercent: 90 },
    });
    expect(await reservedUsd()).toBeCloseTo(upperBound * (AI_MAX_RETRIES + 1), 9);

    const second = await completion();
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('BUDGET_EXCEEDED');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    release(successResponse());
    const firstResult = await first;
    expect(firstResult.ok).toBe(true);
    expect(await reservedUsd()).toBe(0);
    expect(await prisma.aICallLog.count({ where: { status: { in: ['OK', 'MOCK'] } } })).toBe(1);
    expect(await prisma.aICallLog.count({ where: { status: 'BLOCKED' } })).toBe(1);
  }, 20_000);
});
