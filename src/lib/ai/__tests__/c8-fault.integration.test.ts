import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { AICallLog } from '@prisma/client';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import type { AiCompletionOutcome } from '../orchestrator';
import type { AiCallStatus, AiPromptMeta, AiTurnFailureCode } from '../types';

const TEST_SECRET = 'sk-c8-local-fault-secret-123456789';
const TEST_MODEL = 'c8-fault-model';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENV_KEYS = [
  'AI_CREDENTIALS_SECRET',
  'AI_PROVIDER_API_KEY',
  'AI_PROVIDER_BASE_URL',
  'AI_PROVIDER_MODEL',
] as const;
const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

process.env.AI_CREDENTIALS_SECRET = 'c8-local-fault-test-credential-secret';
process.env.AI_PROVIDER_API_KEY = TEST_SECRET;
// 默认指向本地未监听端口，避免任何用例意外访问真实外部 Provider。
process.env.AI_PROVIDER_BASE_URL = 'http://127.0.0.1:1/v1';
process.env.AI_PROVIDER_MODEL = TEST_MODEL;

const { prisma, cleanup } = await createTestDb();
const { runAiCompletion, runAiTurn } = await import('../orchestrator');
const { ensurePromptRegistry } = await import('../registry');
const { MockProvider, OpenAICompatibleProvider } = await import('../provider');

const META: AiPromptMeta = {
  mode: 'TUTOR',
  skill: 'WRITING',
  objective: `C8 本地故障注入 ${TEST_SECRET}`,
  targetLevel: 'B1',
  baseline: 'Last year I went to the beach with my family.',
};

type FaultHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  attempt: number,
) => void;

interface FaultServer {
  readonly baseUrl: string;
  readonly attemptCount: number;
  close: () => Promise<void>;
}

interface FaultExpectation {
  code: AiTurnFailureCode;
  status: AiCallStatus;
  attempts: 1 | 2;
  usage?: 'unknown' | {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
  };
  retryAfterMs?: number;
  timeoutMs?: number;
}

async function startFaultServer(handler: FaultHandler): Promise<FaultServer> {
  let attemptCount = 0;
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    attemptCount += 1;
    request.resume();
    handler(request, response, attemptCount);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('C8 fault server 未分配到 TCP 地址');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    get attemptCount() {
      return attemptCount;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  };
}

function httpFault(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): FaultHandler {
  return (_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(body);
  };
}

function completionEnvelope(content: string): string {
  return JSON.stringify({
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });
}

async function assertNoBusinessWrites(): Promise<void> {
  expect(await prisma.aILearningTurn.count()).toBe(0);
  expect(await prisma.evidenceRecord.count()).toBe(0);
  expect(await prisma.planVersion.count()).toBe(0);
  expect(await prisma.planTask.count()).toBe(0);
}

async function createLearnerSession(): Promise<string> {
  const session = await prisma.aILearningSession.create({
    data: {
      mode: 'TUTOR',
      skill: 'WRITING',
      objective: META.objective,
      targetLevel: 'B1',
      promptTemplateKey: 'ai.tutor.v1',
      provider: 'openai-compatible',
      model: TEST_MODEL,
      baselineText: META.baseline,
    },
    select: { id: true },
  });
  return session.id;
}

async function runFault(
  handler: FaultHandler,
  expected: FaultExpectation,
): Promise<{ outcome: Extract<AiCompletionOutcome, { ok: false }>; logs: AICallLog[] }> {
  const externalSpy = vi.spyOn(OpenAICompatibleProvider.prototype, 'complete');
  const mockSpy = vi.spyOn(MockProvider.prototype, 'complete');
  let server: FaultServer | undefined;

  try {
    server = await startFaultServer(handler);
    process.env.AI_PROVIDER_BASE_URL = server.baseUrl;

    const outcome = await runAiCompletion({
      prisma,
      promptKind: 'hint',
      meta: META,
      maxOutputTokens: 100,
      timeoutMs: expected.timeoutMs ?? 1_000,
      totalTimeoutMs: 3_000,
      logMetadata: { c8FaultMarker: TEST_SECRET },
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('C8 故障注入意外成功');
    expect(outcome.code).toBe(expected.code);
    expect(outcome.logId).toBeTruthy();
    expect(outcome.message).not.toContain(TEST_SECRET);
    expect(externalSpy).toHaveBeenCalledTimes(expected.attempts);
    expect(mockSpy).not.toHaveBeenCalled();
    expect(server.attemptCount).toBe(expected.attempts);

    const logs = await prisma.aICallLog.findMany({ orderBy: { createdAt: 'asc' } });
    expect(logs).toHaveLength(expected.attempts);
    expect(new Set(logs.map((log) => log.requestId)).size).toBe(expected.attempts);
    expect(logs.map((log) => log.id)).toContain(outcome.logId);

    for (const log of logs) {
      expect(log.provider).toBe('openai-compatible');
      expect(log.model).toBe(TEST_MODEL);
      expect(log.status).toBe(expected.status);
      expect(log.errorCode).toBe(expected.code);
      expect(log.requestId).toMatch(UUID_RE);
      expect(log.redactedMetadataJson).not.toContain(TEST_SECRET);
      expect(log.redactedMetadataJson).toContain('[key]');

      if (!expected.usage || expected.usage === 'unknown') {
        expect(log.inputTokens).toBeNull();
        expect(log.outputTokens).toBeNull();
        expect(log.estimatedCostUsd).toBeNull();
      } else {
        expect(log.inputTokens).toBe(expected.usage.inputTokens);
        expect(log.outputTokens).toBe(expected.usage.outputTokens);
        expect(log.estimatedCostUsd).toBe(expected.usage.estimatedCostUsd);
      }
    }

    const metadata = logs.map((log) => {
      expect(log.redactedMetadataJson).toBeTypeOf('string');
      return JSON.parse(log.redactedMetadataJson ?? '{}') as Record<string, unknown>;
    });
    expect(metadata.every((item) => item.kind === 'hint')).toBe(true);
    expect(new Set(metadata.map((item) => item.correlationId)).size).toBe(1);

    const finalLog = logs.find((log) => log.id === outcome.logId);
    const finalMetadata = metadata[logs.indexOf(finalLog as AICallLog)];
    expect(finalLog).toBeDefined();
    expect(finalMetadata).toMatchObject({ attempts: expected.attempts });

    if (expected.attempts === 2) {
      const retryIndex = metadata.findIndex((item) => item.willRetry === true);
      expect(retryIndex).toBeGreaterThanOrEqual(0);
      expect(metadata[retryIndex]).toMatchObject({ attempt: 1, attempts: 1, willRetry: true });
      expect(finalMetadata).not.toHaveProperty('willRetry');
      if (expected.retryAfterMs !== undefined) {
        expect(metadata[retryIndex].retryAfterMs).toBe(expected.retryAfterMs);
      }
    } else {
      expect(metadata[0]).toMatchObject({ attempts: 1 });
      expect(metadata[0]).not.toHaveProperty('willRetry');
    }

    expect(
      (await prisma.aIEngineSetting.findUniqueOrThrow({ where: { id: 'default' } }))
        .budgetReservedUsd,
    ).toBe(0);
    await assertNoBusinessWrites();

    return { outcome, logs };
  } finally {
    externalSpy.mockRestore();
    mockSpy.mockRestore();
    await server?.close();
  }
}

beforeAll(async () => {
  await ensurePromptRegistry(prisma, ['hint']);
  await prisma.userProfile.create({ data: { id: 1, timezone: 'Asia/Singapore' } });
  await prisma.aIEngineSetting.create({
    data: {
      id: 'default',
      externalAiEnabled: true,
      dailyBudgetUsd: 10,
      monthlyBudgetUsd: 100,
    },
  });
  await prisma.aIModelConfig.create({
    data: {
      id: 'c8-fault-model-config',
      provider: 'openai-compatible',
      model: TEST_MODEL,
      label: 'C8 本地故障注入模型',
      active: true,
      isDefault: true,
      inputPricePerMtok: 1,
      outputPricePerMtok: 1,
    },
  });
  await prisma.learnerProfile.create({
    data: { id: 'default', externalAiConsent: true },
  });
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await prisma.aICallLog.deleteMany();
  await prisma.aILearningTurn.deleteMany();
  await prisma.evidenceRecord.deleteMany();
  await prisma.planVersion.deleteMany();
  await prisma.planTask.deleteMany();
  await prisma.aIEngineSetting.update({
    where: { id: 'default' },
    data: {
      externalAiEnabled: true,
      dailyBudgetUsd: 10,
      monthlyBudgetUsd: 100,
      budgetReservedUsd: 0,
    },
  });
  await prisma.aIModelConfig.update({
    where: { id: 'c8-fault-model-config' },
    data: { inputPricePerMtok: 1, outputPricePerMtok: 1 },
  });
  await prisma.learnerProfile.update({
    where: { id: 'default' },
    data: { externalAiConsent: true },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  try {
    await prisma.$disconnect();
  } finally {
    try {
      cleanup();
    } finally {
      for ( const [key, value] of originalEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }
});

describe('v2.7.4 C8 本地受控故障注入', () => {
  it('C8-01 连接超时返回 TIMEOUT，最多重试 2 次', async () => {
    await runFault(
      () => {
        // 已接受请求但不写响应头，令真实 fetch 在等待响应时超时。
      },
      { code: 'TIMEOUT', status: 'TIMEOUT', attempts: 2, timeoutMs: 50 },
    );
  });

  it('C8-02 读超时返回 TIMEOUT，最多重试 2 次', async () => {
    await runFault(
      (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.flushHeaders();
        response.write('{"choices":');
        // 不结束响应体，令 readLimitedText 在读取 body 时超时。
      },
      { code: 'TIMEOUT', status: 'TIMEOUT', attempts: 2, timeoutMs: 50 },
    );
  });

  it('C8-03 429 + Retry-After 返回 RATE_LIMITED，并按头信息有限重试', async () => {
    await runFault(httpFault(429, `rate limited ${TEST_SECRET}`, { 'retry-after': '1' }), {
      code: 'RATE_LIMITED',
      status: 'ERROR',
      attempts: 2,
      retryAfterMs: 1_000,
    });
  });

  it.each([500, 502, 503])('C8-04 HTTP %i 返回 SERVER_ERROR，最多重试 2 次', async (status) => {
    await runFault(httpFault(status, `upstream failure ${TEST_SECRET}`), {
      code: 'SERVER_ERROR',
      status: 'ERROR',
      attempts: 2,
    });
  });

  it('C8-05 非法 JSON 返回 JSON_PARSE_ERROR，不重试且 Token/成本未知为 null', async () => {
    await runFault(httpFault(200, '{"choices":'), {
      code: 'JSON_PARSE_ERROR',
      status: 'INVALID_OUTPUT',
      attempts: 1,
    });
  });

  it('C8-06 合法 JSON 但 Schema 不匹配返回 SCHEMA_VALIDATION_ERROR，不重试', async () => {
    await runFault(httpFault(200, completionEnvelope(JSON.stringify({ unexpected: true }))), {
      code: 'SCHEMA_VALIDATION_ERROR',
      status: 'INVALID_OUTPUT',
      attempts: 1,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        estimatedCostUsd: 0.000015,
      },
    });
  });

  it('C8-07 HTTP 404 返回 MODEL_UNAVAILABLE，不重试', async () => {
    await runFault(httpFault(404, `model missing ${TEST_SECRET}`), {
      code: 'MODEL_UNAVAILABLE',
      status: 'ERROR',
      attempts: 1,
    });
  });

  it('C8-08 socket reset 返回 NETWORK，最多重试 2 次', async () => {
    await runFault(
      (request) => {
        request.socket.destroy();
      },
      { code: 'NETWORK', status: 'ERROR', attempts: 2 },
    );
  });

  it.each([
    ['空响应体', ''],
    ['空 choices', JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })],
    ['空 content', completionEnvelope('')],
  ])('C8-09 %s 返回 EMPTY_PROVIDER_RESPONSE，不重试', async (_label, body) => {
    await runFault(httpFault(200, body), {
      code: 'EMPTY_PROVIDER_RESPONSE',
      status: 'ERROR',
      attempts: 1,
    });
  });

  it.each([401, 403])('C8-10 HTTP %i 返回 AUTH_ERROR，不重试', async (status) => {
    await runFault(httpFault(status, `bad credential ${TEST_SECRET}`), {
      code: 'AUTH_ERROR',
      status: 'ERROR',
      attempts: 1,
    });
  });

  it('C8 业务入口：Provider 失败不写教学回合，且保留独立基线作答', async () => {
    const sessionId = await createLearnerSession();
    const server = await startFaultServer(httpFault(503, `business entry failure ${TEST_SECRET}`));
    process.env.AI_PROVIDER_BASE_URL = server.baseUrl;
    try {
      const result = await runAiTurn({
        prisma,
        sessionId,
        promptKind: 'hint',
        turnKind: 'HINT',
        meta: META,
        clientRequestId: randomUUID(),
        timeoutMs: 1_000,
        totalTimeoutMs: 3_000,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe('SERVER_ERROR');
      expect(await prisma.aILearningTurn.count({ where: { sessionId } })).toBe(0);
      const session = await prisma.aILearningSession.findUniqueOrThrow({ where: { id: sessionId } });
      expect(session.baselineText).toBe(META.baseline);
      expect(session.inputTokens).toBe(0);
      expect(session.outputTokens).toBe(0);
      expect(session.estimatedCostUsd).toBe(0);
      const logs = await prisma.aICallLog.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' } });
      expect(logs).toHaveLength(2);
      expect(new Set(logs.map((log) => log.requestId)).size).toBe(2);
      expect(logs.every((log) => log.errorCode === 'SERVER_ERROR' && log.inputTokens === null && log.estimatedCostUsd === null)).toBe(true);
      await assertNoBusinessWrites();
    } finally {
      await server.close();
    }
  });

  it('C8 业务入口：首次失败后重试成功只写一条教学回合，重复请求幂等回放', async () => {
    const sessionId = await createLearnerSession();
    const clientRequestId = randomUUID();
    const server = await startFaultServer((_request, response, attempt) => {
      if (attempt === 1) {
        httpFault(503, 'retry once')(_request, response, attempt);
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(completionEnvelope(JSON.stringify({
        hint_level: 1,
        hint_text: 'Think about the past-tense form before checking the answer.',
        reveals_answer: false,
      })));
    });
    process.env.AI_PROVIDER_BASE_URL = server.baseUrl;
    try {
      const input = {
        prisma,
        sessionId,
        promptKind: 'hint' as const,
        turnKind: 'HINT' as const,
        meta: META,
        clientRequestId,
        timeoutMs: 1_000,
        totalTimeoutMs: 3_000,
      };
      const first = await runAiTurn(input);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.deduped).toBe(false);
      expect(server.attemptCount).toBe(2);
      expect(await prisma.aILearningTurn.count({ where: { sessionId } })).toBe(1);
      expect(await prisma.aICallLog.count({ where: { sessionId } })).toBe(2);

      const second = await runAiTurn(input);
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.deduped).toBe(true);
      expect(second.turnId).toBe(first.turnId);
      expect(server.attemptCount).toBe(2);
      expect(await prisma.aILearningTurn.count({ where: { sessionId } })).toBe(1);
      expect(await prisma.aICallLog.count({ where: { sessionId } })).toBe(2);
      const session = await prisma.aILearningSession.findUniqueOrThrow({ where: { id: sessionId } });
      expect(session.baselineText).toBe(META.baseline);
      expect(session.inputTokens).toBe(10);
      expect(session.outputTokens).toBe(5);
    } finally {
      await server.close();
    }
  });
});
