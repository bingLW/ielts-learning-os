import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { runAiCompletion } from '../src/lib/ai/orchestrator';
import { redactText } from '../src/lib/ai/privacy';
import { ensurePromptRegistry } from '../src/lib/ai/registry';
import type { DiagnosticError } from '../src/lib/ai/structured';
import { evaluateOpenResponse } from '../src/lib/diagnostic/ai';
import { suggestCandidateOrder } from '../src/lib/ai/planner';
import {
  ERROR_FIXTURE,
  PLAN_FIXTURE,
  PROVIDER_SMOKE_FIXTURE_VERSION,
  SYNTHETIC_CANDIDATES,
  WRITING_FIXTURE,
  validateErrorFixture,
  validatePlanPicks,
  validateWritingFixture,
} from './fixtures/provider-smoke.mts';
import { resolveIsolatedSmokeDatabase } from './helpers/providerSmokeSafety.mts';

const LIVE_DB = resolve('prisma/dev.db');

type SmokeStatus = 'PASS' | 'DEGRADED' | 'FAIL' | 'NOT_RUN' | 'NOT_CONFIGURED' | 'BUDGET_LIMIT_REACHED';

class SmokeBudgetLimitError extends Error {
  constructor() {
    super('BUDGET_LIMIT_REACHED');
    this.name = 'SmokeBudgetLimitError';
  }
}

function output(status: SmokeStatus, details: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ status, fixtureVersion: PROVIDER_SMOKE_FIXTURE_VERSION, ...details }));
}

async function main() {
  if (process.env.AI_SMOKE_OPT_IN !== '1') {
    output('NOT_RUN', { reason: '未显式设置 AI_SMOKE_OPT_IN=1', exitCode: 0 });
    return;
  }
  if (process.env.AI_SMOKE_CONSENT !== '1') {
    output('NOT_RUN', { reason: '未显式确认 AI_SMOKE_CONSENT=1，不进行第三方外发', exitCode: 0 });
    return;
  }
  const apiKey = process.env.AI_PROVIDER_API_KEY ?? process.env.OPENAI_API_KEY;
  if (!apiKey || apiKey.trim().length < 8) {
    output('NOT_CONFIGURED', { reason: '缺少 Provider API Key', exitCode: 0 });
    return;
  }
  const baseUrl = process.env.AI_PROVIDER_BASE_URL;
  if (!baseUrl || !/^https?:\/\//.test(baseUrl.trim())) {
    output('NOT_CONFIGURED', { reason: '缺少合法的 AI_PROVIDER_BASE_URL', exitCode: 0 });
    return;
  }
  const model = process.env.AI_PROVIDER_MODEL?.trim();
  if (!model) {
    output('NOT_CONFIGURED', { reason: '缺少 AI_PROVIDER_MODEL', exitCode: 0 });
    return;
  }
  const databaseUrl = process.env.DATABASE_URL;
  const isolated = resolveIsolatedSmokeDatabase(databaseUrl, LIVE_DB);
  if (!isolated.ok) {
    output('FAIL', { reason: isolated.reason, exitCode: 1 });
    process.exitCode = 1;
    return;
  }
  const dailyBudgetUsd = Number(process.env.AI_SMOKE_DAILY_BUDGET_USD ?? '1');
  const monthlyBudgetUsd = Number(process.env.AI_SMOKE_MONTHLY_BUDGET_USD ?? '10');
  if (!Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd <= 0
    || !Number.isFinite(monthlyBudgetUsd) || monthlyBudgetUsd <= 0) {
    output('NOT_RUN', { reason: '日/月预算必须为正数', exitCode: 0 });
    return;
  }
  const inputPriceEnv = process.env.AI_SMOKE_INPUT_PRICE_PER_MTOK;
  const outputPriceEnv = process.env.AI_SMOKE_OUTPUT_PRICE_PER_MTOK;
  if (inputPriceEnv === undefined || outputPriceEnv === undefined) {
    output('NOT_CONFIGURED', {
      reason: '必须显式设置 AI_SMOKE_INPUT_PRICE_PER_MTOK 与 AI_SMOKE_OUTPUT_PRICE_PER_MTOK；免费模型也显式设置为 0',
      exitCode: 0,
    });
    return;
  }
  const inputPrice = Number(inputPriceEnv);
  const outputPrice = Number(outputPriceEnv);
  if (!Number.isFinite(inputPrice) || inputPrice < 0
    || !Number.isFinite(outputPrice) || outputPrice < 0) {
    output('FAIL', { reason: '模型价格必须为非负有限数', exitCode: 1 });
    process.exitCode = 1;
    return;
  }
  const timeoutMs = Number(process.env.AI_SMOKE_TIMEOUT_MS ?? '30000');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) {
    output('FAIL', { reason: 'AI_SMOKE_TIMEOUT_MS 必须为 1–120000 的整数', exitCode: 1 });
    process.exitCode = 1;
    return;
  }
  const maxCalls = Number(process.env.AI_SMOKE_MAX_CALLS ?? '5');
  const maxOutputTokens = Number(process.env.AI_SMOKE_MAX_OUTPUT_TOKENS ?? '1600');
  const totalBudgetUsd = Number(process.env.AI_SMOKE_TOTAL_BUDGET_USD ?? '1');
  if (!Number.isInteger(maxCalls) || maxCalls < 1 || maxCalls > 5
    || !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 4096
    || !Number.isFinite(totalBudgetUsd) || totalBudgetUsd <= 0) {
    output('FAIL', {
      reason: 'Smoke 限额无效：调用次数 1–5、单次输出 Token 1–4096、总成本上限必须为正数',
      exitCode: 1,
    });
    process.exitCode = 1;
    return;
  }
  const executionMode = process.env.AI_SMOKE_NETWORK_MODE === 'LOCAL_ADAPTER_HARNESS'
    ? 'LOCAL_ADAPTER_HARNESS'
    : 'REAL_PROVIDER_SMOKE';
  const isLoopbackUrl = (value: string): boolean => {
    try {
      const url = new URL(value);
      return (url.protocol === 'http:' || url.protocol === 'https:')
        && (url.hostname === '127.0.0.1' || url.hostname === '::1');
    } catch {
      return false;
    }
  };
  if (executionMode === 'LOCAL_ADAPTER_HARNESS' && !isLoopbackUrl(baseUrl)) {
    output('FAIL', {
      reason: 'LOCAL_ADAPTER_HARNESS 只允许 127.0.0.1 或 ::1 回环地址，拒绝可能外发的 URL',
      exitCode: 1,
    });
    process.exitCode = 1;
    return;
  }
  const prisma = new PrismaClient({ datasources: { db: { url: isolated.databaseUrl } } });
  const nativeFetch = globalThis.fetch;
  let providerRequests = 0;
  let reservedCostUpperBoundUsd = 0;
  let budgetLimitReached = false;
  const networkRequests: Array<{ startedAt: string; endedAt: string; httpStatus: number | null }> = [];
  globalThis.fetch = async (input, init) => {
    const startedAt = new Date().toISOString();
    const requestUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (executionMode === 'LOCAL_ADAPTER_HARNESS' && !isLoopbackUrl(requestUrl)) {
      throw new Error('LOCAL_ADAPTER_HARNESS 拒绝非回环网络请求');
    }
    if (providerRequests >= maxCalls || reservedCostUpperBoundUsd >= totalBudgetUsd) {
      budgetLimitReached = true;
      throw new SmokeBudgetLimitError();
    }
    const body = typeof init?.body === 'string' ? init.body : '';
    const inputTokenUpperBound = Buffer.byteLength(body, 'utf8');
    const costUpperBound = (inputTokenUpperBound * inputPrice + maxOutputTokens * outputPrice) / 1_000_000;
    if (reservedCostUpperBoundUsd + costUpperBound > totalBudgetUsd) {
      budgetLimitReached = true;
      throw new SmokeBudgetLimitError();
    }
    reservedCostUpperBoundUsd += costUpperBound;
    providerRequests += 1;
    try {
      const response = await nativeFetch(input, {
        ...init,
        ...(executionMode === 'LOCAL_ADAPTER_HARNESS' ? { redirect: 'error' as const } : {}),
      });
      networkRequests.push({ startedAt, endedAt: new Date().toISOString(), httpStatus: response.status });
      return response;
    } catch (error) {
      networkRequests.push({ startedAt, endedAt: new Date().toISOString(), httpStatus: null });
      throw error;
    }
  };
  const calls: Record<string, unknown>[] = [];

  function budgetReached(caseId: string): boolean {
    if (!budgetLimitReached) return false;
    output('BUDGET_LIMIT_REACHED', {
      caseId,
      reason: '本次 Smoke 的调用次数或保守成本上限已耗尽，停止后续请求',
      executionMode,
      maxCalls,
      maxOutputTokens,
      totalBudgetUsd,
      reservedCostUpperBoundUsd,
      providerRequests,
      calls,
      exitCode: 3,
    });
    process.exitCode = 3;
    return true;
  }

  async function callLog(logId: string, caseId: string) {
    const log = await prisma.aICallLog.findUnique({
      where: { id: logId },
      select: {
        status: true,
        provider: true,
        model: true,
        promptVersionId: true,
        inputTokens: true,
        outputTokens: true,
        estimatedCostUsd: true,
        latencyMs: true,
        errorCode: true,
        requestId: true,
        redactedMetadataJson: true,
        createdAt: true,
      },
    });
    if (!log) {
      output('FAIL', { caseId, reason: 'CALL_LOG_MISSING', exitCode: 1 });
      process.exitCode = 1;
      return false;
    }
    calls.push({ caseId, logId, ...log });
    if (log.status !== 'OK' || log.provider !== 'openai-compatible' || log.model !== model
      || log.inputTokens === null || log.outputTokens === null || log.estimatedCostUsd === null
      || log.inputTokens < 0 || log.outputTokens < 0 || log.estimatedCostUsd < 0 || log.latencyMs < 0) {
      output('FAIL', { caseId, reason: 'CALL_LOG_INVALID_OR_NOT_EXTERNAL', logId, status: log.status, exitCode: 1 });
      process.exitCode = 1;
      return false;
    }
    return log;
  }

  try {
    if (await prisma.aIProviderCredential.count() > 0) {
      output('FAIL', {
        reason: '隔离库含数据库 Provider 凭据；拒绝让其覆盖显式环境变量，请使用不含凭据的隔离库',
        exitCode: 1,
      });
      process.exitCode = 1;
      return;
    }
    const learningTableCounts = await Promise.all([
      prisma.planTask.count(),
      prisma.planVersion.count(),
      prisma.evidenceRecord.count(),
      prisma.studySession.count(),
      prisma.diagnosticAttempt.count(),
      prisma.placementReport.count(),
      prisma.vocabWord.count(),
      prisma.mistake.count(),
      prisma.reviewTask.count(),
      prisma.audioAsset.count(),
      prisma.recordingAsset.count(),
      prisma.aICallLog.count(),
    ]);
    if (learningTableCounts.some((count) => count > 0)) {
      output('FAIL', {
        reason: '安全阻断：冒烟测试数据库必须为全新空库；检测到学习或活动数据，未执行任何写入或 Provider 请求',
        nonEmptyTables: learningTableCounts
          .map((count, index) => ({ count, table: [
            'PlanTask', 'PlanVersion', 'EvidenceRecord', 'StudySession', 'DiagnosticAttempt',
            'PlacementReport', 'VocabWord', 'Mistake', 'ReviewTask', 'AudioAsset',
            'RecordingAsset', 'AICallLog',
          ][index] }))
          .filter((entry) => entry.count > 0),
        providerRequests,
        exitCode: 1,
      });
      process.exitCode = 1;
      return;
    }
    const registry = await ensurePromptRegistry(prisma);
    await prisma.userProfile.upsert({
      where: { id: 1 },
      create: { id: 1, timezone: process.env.AI_SMOKE_TIMEZONE ?? 'Asia/Singapore' },
      update: { timezone: process.env.AI_SMOKE_TIMEZONE ?? 'Asia/Singapore' },
    });
    await prisma.learnerProfile.upsert({
      where: { id: 'default' },
      create: { id: 'default', externalAiConsent: false },
      update: { externalAiConsent: false },
    });
    await prisma.aIEngineSetting.upsert({
      where: { id: 'default' },
      create: { id: 'default', externalAiEnabled: true, dailyBudgetUsd, monthlyBudgetUsd, budgetReservedUsd: 0 },
      update: { externalAiEnabled: true, dailyBudgetUsd, monthlyBudgetUsd, budgetReservedUsd: 0 },
    });
    await prisma.aIModelConfig.upsert({
      where: { id: 'provider-smoke-model' },
      create: {
        id: 'provider-smoke-model',
        provider: 'openai-compatible',
        model,
        label: 'Provider 冒烟测试',
        active: true,
        isDefault: true,
        inputPricePerMtok: inputPrice,
        outputPricePerMtok: outputPrice,
      },
      update: {
        provider: 'openai-compatible',
        model,
        active: true,
        isDefault: true,
        inputPricePerMtok: inputPrice,
        outputPricePerMtok: outputPrice,
      },
    });
    await prisma.aIModelConfig.updateMany({
      where: { id: { not: 'provider-smoke-model' } },
      data: { isDefault: false },
    });

    const blocked = await runAiCompletion({
      prisma,
      promptKind: 'diag_error',
      meta: {
        mode: 'DIAG_ERROR',
        skill: 'GRAMMAR',
        objective: 'Synthetic consent-negative check',
        targetLevel: 'A2',
        learnerAnswer: ERROR_FIXTURE.learnerAnswer,
      },
      timeoutMs,
    });
    if (blocked.ok || blocked.code !== 'PRECONDITION' || !blocked.logId || providerRequests !== 0) {
      output('FAIL', { caseId: 'C9', reason: 'CONSENT_NEGATIVE_CHECK_FAILED', providerRequests, exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    const blockedLog = await prisma.aICallLog.findUnique({
      where: { id: blocked.logId },
      select: { status: true, errorCode: true },
    });
    if (blockedLog?.status !== 'BLOCKED' || blockedLog.errorCode !== 'EXTERNAL_AI_CONSENT_REQUIRED') {
      output('FAIL', { caseId: 'C9', reason: 'CONSENT_BLOCK_LOG_INVALID', exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    await prisma.learnerProfile.update({
      where: { id: 'default' },
      data: { externalAiConsent: true },
    });

    const writing = await evaluateOpenResponse({
      prisma,
      kind: 'diag_writing',
      itemPrompt: WRITING_FIXTURE.itemPrompt,
      rubricSummary: WRITING_FIXTURE.rubricSummary,
      learnerAnswer: WRITING_FIXTURE.learnerAnswer,
      externalAiConsent: true,
      timeoutMs,
      maxOutputTokens,
    });
    if (budgetReached('C4')) return;
    if (!writing.ok) {
      output('FAIL', { caseId: 'C4', code: writing.code, reason: writing.message, exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    const writingValidation = validateWritingFixture(writing.data);
    if (!writingValidation.ok) {
      output('FAIL', { caseId: 'C4', reason: writingValidation.message, logId: writing.callLogId, exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    if (!await callLog(writing.callLogId, 'C4')) return;
    if (writing.modelId !== model || writing.promptVersionId !== registry.diag_writing.versionId) {
      output('FAIL', { caseId: 'C6', reason: 'WRITING_MODEL_OR_PROMPT_VERSION_MISMATCH', exitCode: 1 });
      process.exitCode = 1;
      return;
    }

    const errorOutcome = await runAiCompletion({
      prisma,
      promptKind: 'diag_error',
      meta: {
        mode: 'DIAG_ERROR',
        skill: 'GRAMMAR',
        objective: '诊断合成句中的语法错误',
        targetLevel: 'A2',
        learnerAnswer: ERROR_FIXTURE.learnerAnswer,
      },
      temperature: 0.1,
      timeoutMs,
      maxOutputTokens: Math.min(600, maxOutputTokens),
      logMetadata: { scope: 'provider-smoke', fixture: 'error' },
    });
    if (budgetReached('C3')) return;
    if (!errorOutcome.ok) {
      output('FAIL', { caseId: 'C3', code: errorOutcome.code, exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    if (errorOutcome.status !== 'OK' || errorOutcome.provider !== 'openai-compatible') {
      output('FAIL', { caseId: 'C3', reason: 'GRAMMAR_CHECK_NOT_EXTERNAL', exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    const errorValidation = validateErrorFixture(errorOutcome.structured as DiagnosticError);
    if (!errorValidation.ok) {
      output('FAIL', { caseId: 'C3', reason: errorValidation.message, logId: errorOutcome.logId, exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    if (!await callLog(errorOutcome.logId, 'C3')) return;
    if (errorOutcome.model !== model || errorOutcome.promptVersionId !== registry.diag_error.versionId) {
      output('FAIL', { caseId: 'C6', reason: 'GRAMMAR_MODEL_OR_PROMPT_VERSION_MISMATCH', exitCode: 1 });
      process.exitCode = 1;
      return;
    }

    const planCountsBefore = {
      versions: await prisma.planVersion.count(),
      tasks: await prisma.planTask.count(),
    };
    const plan = await suggestCandidateOrder({
      prisma,
      snapshotId: PLAN_FIXTURE.snapshotId,
      pool: [...SYNTHETIC_CANDIDATES],
      budgetMinutes: PLAN_FIXTURE.budgetMinutes,
      dailyBudgets: [...PLAN_FIXTURE.dailyBudgets],
      timeoutMs,
      maxOutputTokens,
    });
    if (budgetReached('C5')) return;
    if (!plan.ok) {
      output('FAIL', { caseId: 'C5', code: plan.code, exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    const planValidation = validatePlanPicks(plan.picks);
    if (!planValidation.ok) {
      output('FAIL', { caseId: 'C5', reason: planValidation.message, callLogId: plan.callLogId, exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    const planCountsAfter = {
      versions: await prisma.planVersion.count(),
      tasks: await prisma.planTask.count(),
    };
    if (JSON.stringify(planCountsBefore) !== JSON.stringify(planCountsAfter)) {
      output('FAIL', { caseId: 'C5', reason: 'FORMAL_PLAN_MUTATED', before: planCountsBefore, after: planCountsAfter, exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    const planLog = plan.callLogId ? await callLog(plan.callLogId, 'C5') : null;
    if (!planLog) return;
    if (planLog.promptVersionId !== registry.plan_suggest_candidates.versionId) {
      output('FAIL', { caseId: 'C6', reason: 'PLAN_PROMPT_VERSION_MISMATCH', exitCode: 1 });
      process.exitCode = 1;
      return;
    }

    const setting = await prisma.aIEngineSetting.findUniqueOrThrow({ where: { id: 'default' } });
    if (setting.budgetReservedUsd !== 0) {
      output('FAIL', { caseId: 'C7', reason: 'BUDGET_RESERVATION_LEAKED', exitCode: 1 });
      process.exitCode = 1;
      return;
    }
    if (providerRequests !== 3) {
      output('FAIL', { caseId: 'C1', reason: 'UNEXPECTED_PROVIDER_REQUEST_COUNT', providerRequests, exitCode: 1 });
      process.exitCode = 1;
      return;
    }

    const confirmedCostUsd = calls.reduce((sum, call) => sum + (typeof call.estimatedCostUsd === 'number' ? call.estimatedCostUsd : 0), 0);
    const normalStatus = executionMode === 'REAL_PROVIDER_SMOKE' ? 'C_NORMAL_PASS' : 'C_NOT_RUN';
    output(executionMode === 'REAL_PROVIDER_SMOKE' ? 'PASS' : 'DEGRADED', {
      reason: executionMode === 'REAL_PROVIDER_SMOKE'
        ? '真实成功路径、未授权拦截和日志核验通过；C8 由独立本地故障注入报告判定'
        : '本地 HTTP 桩仅验证 Smoke 编排，不是真实 Provider 验收',
      executionMode,
      normalStatus,
      realProviderSuccessPaths: executionMode === 'REAL_PROVIDER_SMOKE' ? 'PASS' : 'NOT_RUN',
      failureMatrix: 'SEE_SEPARATE_C8_REPORT',
      consentNegative: { status: 'PASS', providerRequests: 0 },
      writing: { status: 'PASS', ...writingValidation.details },
      grammar: { status: 'PASS', ...errorValidation.details },
      planSuggestion: { status: 'PASS', ...planValidation.details, planCountsBefore, planCountsAfter },
      provider: 'openai-compatible',
      model,
      pricingUsdPerMtok: { input: inputPrice, output: outputPrice },
      promptVersionIds: {
        diag_writing: registry.diag_writing.versionId,
        diag_error: registry.diag_error.versionId,
        plan_suggest_candidates: registry.plan_suggest_candidates.versionId,
      },
      limits: { maxCalls, maxOutputTokens, totalBudgetUsd, reservedCostUpperBoundUsd, confirmedCostUsd },
      providerRequests,
      networkRequests,
      budgetReservedUsd: setting.budgetReservedUsd,
      calls,
      exitCode: executionMode === 'REAL_PROVIDER_SMOKE' ? 0 : 2,
    });
    process.exitCode = executionMode === 'REAL_PROVIDER_SMOKE' ? 0 : 2;
  } finally {
    globalThis.fetch = nativeFetch;
    await prisma.$disconnect();
  }
}

try {
  await main();
} catch (error) {
  output('FAIL', {
    reason: error instanceof Error ? error.name : 'UNEXPECTED_ERROR',
    detail: error instanceof Error ? redactText(error.message).slice(0, 500) : undefined,
    exitCode: 1,
  });
  process.exitCode = 1;
}
