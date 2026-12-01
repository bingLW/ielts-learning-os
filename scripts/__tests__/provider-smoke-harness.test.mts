import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve, dirname } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { fileURLToPath } from 'node:url';
import { SYNTHETIC_CANDIDATES, WRITING_FIXTURE } from '../fixtures/provider-smoke.mts';

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const runSmoke = (env: NodeJS.ProcessEnv) => execFileAsync(
  process.execPath,
  ['--import', 'tsx', 'scripts/provider-smoke.mts'],
  { cwd: root, env, timeout: 60_000, maxBuffer: 1024 * 1024 },
);

test('非空隔离库在任何写入和 Provider 请求前被拒绝', { timeout: 90_000 }, async () => {
  const directory = mkdtempSync('/tmp/ielts-provider-nonempty-');
  const databasePath = join(directory, 'smoke.sqlite');
  await execFileAsync(process.execPath, ['--import', 'tsx', 'scripts/install-v272.mts', '--db', databasePath], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: `file:${databasePath}` },
    timeout: 60_000,
  });
  const prisma = new PrismaClient({ datasources: { db: { url: `file:${databasePath}` } } });
  try {
    await prisma.studySession.create({ data: {
      startedAt: new Date('2026-01-01T00:00:00Z'),
      endedAt: new Date('2026-01-01T00:01:00Z'),
      activeMinutes: 1,
      terminatedReason: 'COMPLETED',
      sessionDate: '2026-01-01',
    } });
    const stateCounts = async () => ({
      sessions: await prisma.studySession.count(),
      settings: await prisma.aIEngineSetting.count(),
      models: await prisma.aIModelConfig.count(),
      profiles: await prisma.userProfile.count(),
      calls: await prisma.aICallLog.count(),
    });
    const stateBefore = await stateCounts();
    let stdout = '';
    let exitCode = 0;
    try {
      const result = await runSmoke({
        ...process.env,
        AI_SMOKE_OPT_IN: '1',
        AI_SMOKE_CONSENT: '1',
        AI_PROVIDER_API_KEY: 'synthetic-harness-key',
        AI_PROVIDER_BASE_URL: 'http://127.0.0.1:9/v1',
        AI_PROVIDER_MODEL: 'synthetic-harness-model',
        AI_SMOKE_INPUT_PRICE_PER_MTOK: '0',
        AI_SMOKE_OUTPUT_PRICE_PER_MTOK: '0',
        AI_SMOKE_NETWORK_MODE: 'LOCAL_ADAPTER_HARNESS',
        AI_SMOKE_MAX_CALLS: '5',
        AI_SMOKE_MAX_OUTPUT_TOKENS: '1600',
        AI_SMOKE_TOTAL_BUDGET_USD: '1',
        DATABASE_URL: `file:${databasePath}`,
      });
      stdout = result.stdout;
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string; message?: string };
      exitCode = failure.code ?? -1;
      stdout = failure.stdout ?? '';
      assert.match(failure.stderr ?? failure.message ?? '', /^$/);
    }
    assert.equal(exitCode, 1, stdout);
    const report = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
      status: string;
      reason: string;
      nonEmptyTables: Array<{ table: string; count: number }>;
      providerRequests: number;
    };
    assert.equal(report.status, 'FAIL');
    assert.match(report.reason, /全新空库/);
    assert.deepEqual(report.nonEmptyTables, [{ table: 'StudySession', count: 1 }]);
    assert.equal(report.providerRequests, 0);
    assert.deepEqual(await stateCounts(), stateBefore);
  } finally {
    await prisma.$disconnect();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('本地 HTTP 桩可验证完整 smoke 流程，但结果保持 DEGRADED 且不是真实 Provider 验收', { timeout: 90_000 }, async () => {
  const directory = mkdtempSync('/tmp/ielts-provider-harness-');
  const databasePath = join(directory, 'smoke.sqlite');
  await execFileAsync(process.execPath, ['--import', 'tsx', 'scripts/install-v272.mts', '--db', databasePath], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: `file:${databasePath}` },
    timeout: 60_000,
  });
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    assert.equal(request.headers.authorization, 'Bearer synthetic-harness-key');
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const payload = JSON.parse(body) as { messages: Array<{ content: string }>; max_tokens: number };
      assert.equal(payload.max_tokens > 0 && payload.max_tokens <= 1600, true);
      assert.equal(payload.messages[0].content.includes('synthetic-harness-key'), false);
      const prompt = payload.messages.map((message) => message.content).join('\n');
      let content: unknown;
      if (prompt.includes('请输出写作评估 JSON')) {
        content = {
          estimated_level: 'A2',
          level_range: ['A2', 'B1'],
          dimensions: [
            { criterion: '任务回应', score: 1, evidence: 'I prefer short daily study sessions' },
            { criterion: '连贯与衔接', score: 1, evidence: 'For example, twenty minutes of reading each evening' },
            { criterion: '语言准确性', score: 1, evidence: 'This routine also reduces stress before an examination.' },
          ],
          strengths: ['Synthetic response only'],
          issues: [],
          confidence: 'LOW',
          limitations: 'Synthetic local HTTP fixture; not an official score.',
          needs_follow_up: true,
        };
        assert.ok(prompt.includes(WRITING_FIXTURE.learnerAnswer));
      } else if (prompt.includes('请输出错误分类 JSON')) {
        content = {
          categories: ['主谓一致', '一般过去时'],
          evidence: ['He go to school every day.', 'Yesterday I buy a new notebook.'],
          confidence: 'HIGH',
        };
      } else if (prompt.includes('请输出 picks JSON')) {
        content = {
          picks: SYNTHETIC_CANDIDATES.map((candidate, index) => ({
            candidate_key: candidate.candidateKey,
            why: 'Synthetic ordering only',
            suggested_order: index + 1,
          })),
        };
      } else {
        response.writeHead(500);
        response.end('unexpected prompt');
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify(content) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  try {
    let stdout = '';
    let failureMessage = '';
    let exitCode = 0;
    try {
      const result = await runSmoke({
        ...process.env,
        AI_SMOKE_OPT_IN: '1',
        AI_SMOKE_CONSENT: '1',
        AI_PROVIDER_API_KEY: 'synthetic-harness-key',
        AI_PROVIDER_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_PROVIDER_MODEL: 'synthetic-harness-model',
        AI_SMOKE_INPUT_PRICE_PER_MTOK: '0',
        AI_SMOKE_OUTPUT_PRICE_PER_MTOK: '0',
        AI_SMOKE_NETWORK_MODE: 'LOCAL_ADAPTER_HARNESS',
        AI_SMOKE_MAX_CALLS: '5',
        AI_SMOKE_MAX_OUTPUT_TOKENS: '1600',
        AI_SMOKE_TOTAL_BUDGET_USD: '1',
        DATABASE_URL: `file:${databasePath}`,
      });
      stdout = result.stdout;
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string; message?: string };
      exitCode = failure.code ?? -1;
      stdout = failure.stdout ?? '';
      failureMessage = failure.stderr ?? failure.message ?? '';
    }
    assert.equal(exitCode, 2, `${stdout}\n${failureMessage}`);
    const report = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as {
      status: string;
      executionMode: string;
      normalStatus: string;
      providerRequests: number;
      failureMatrix: string;
      limits: { maxCalls: number; maxOutputTokens: number; totalBudgetUsd: number; reservedCostUpperBoundUsd: number; confirmedCostUsd: number };
      consentNegative: { status: string; providerRequests: number };
      writing: { status: string };
      grammar: { status: string };
      planSuggestion: { status: string; planCountsBefore: unknown; planCountsAfter: unknown };
      calls: Array<{ status: string; model: string }>;
    };
    assert.equal(report.status, 'DEGRADED');
    assert.equal(report.executionMode, 'LOCAL_ADAPTER_HARNESS');
    assert.equal(report.normalStatus, 'C_NOT_RUN');
    assert.equal(report.failureMatrix, 'SEE_SEPARATE_C8_REPORT');
    assert.deepEqual(report.limits, { maxCalls: 5, maxOutputTokens: 1600, totalBudgetUsd: 1, reservedCostUpperBoundUsd: 0, confirmedCostUsd: 0 });
    assert.deepEqual(report.consentNegative, { status: 'PASS', providerRequests: 0 });
    assert.equal(report.writing.status, 'PASS');
    assert.equal(report.grammar.status, 'PASS');
    assert.equal(report.planSuggestion.status, 'PASS');
    assert.deepEqual(report.planSuggestion.planCountsBefore, report.planSuggestion.planCountsAfter);
    assert.equal(report.providerRequests, 3);
    assert.equal(requests, 3);
    assert.equal(report.calls.length, 3);
    assert.ok(report.calls.every((call) => call.status === 'OK' && call.model === 'synthetic-harness-model'));
    assert.equal(stdout.includes('synthetic-harness-key'), false);
  } finally {
    await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
    rmSync(directory, { recursive: true, force: true });
  }
});

test('达到最大调用次数后停止并报告 BUDGET_LIMIT_REACHED', { timeout: 90_000 }, async () => {
  const directory = mkdtempSync('/tmp/ielts-provider-budget-');
  const databasePath = join(directory, 'smoke.sqlite');
  await execFileAsync(process.execPath, ['--import', 'tsx', 'scripts/install-v272.mts', '--db', databasePath], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: `file:${databasePath}` },
    timeout: 60_000,
  });
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          estimated_level: 'A2', level_range: ['A2', 'B1'],
          dimensions: [{ criterion: '任务回应', score: 1, evidence: 'I prefer short daily study sessions' }],
          strengths: [], issues: [], confidence: 'LOW', limitations: 'Synthetic fixture', needs_follow_up: true,
        }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    let stdout = '';
    let exitCode = 0;
    try {
      const result = await runSmoke({
        ...process.env,
        AI_SMOKE_OPT_IN: '1', AI_SMOKE_CONSENT: '1',
        AI_SMOKE_NETWORK_MODE: 'LOCAL_ADAPTER_HARNESS',
        AI_SMOKE_MAX_CALLS: '1',
        AI_SMOKE_MAX_OUTPUT_TOKENS: '1600',
        AI_SMOKE_TOTAL_BUDGET_USD: '1',
        AI_PROVIDER_API_KEY: 'synthetic-harness-key',
        AI_PROVIDER_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        AI_PROVIDER_MODEL: 'synthetic-harness-model',
        AI_SMOKE_INPUT_PRICE_PER_MTOK: '0', AI_SMOKE_OUTPUT_PRICE_PER_MTOK: '0',
        DATABASE_URL: `file:${databasePath}`,
      });
      stdout = result.stdout;
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string; message?: string };
      exitCode = failure.code ?? -1;
      stdout = failure.stdout ?? '';
      assert.match(failure.stderr ?? failure.message ?? '', /^$/);
    }
    assert.equal(exitCode, 3, stdout);
    const report = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as { status: string; providerRequests: number };
    assert.equal(report.status, 'BUDGET_LIMIT_REACHED');
    assert.equal(report.providerRequests, 1);
    assert.equal(requests, 1);
  } finally {
    await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
    rmSync(directory, { recursive: true, force: true });
  }
});
