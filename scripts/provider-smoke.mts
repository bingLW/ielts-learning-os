import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { ensurePromptRegistry } from '../src/lib/ai/registry';
import { evaluateOpenResponse, validateDiagnosticEvaluation } from '../src/lib/diagnostic/ai';
import { resolveIsolatedSmokeDatabase } from './helpers/providerSmokeSafety.mts';

const LIVE_DB = resolve('prisma/dev.db');
const SYNTHETIC_ANSWER = 'I prefer short daily study sessions because they help me revisit difficult ideas before I forget them. For example, twenty minutes of reading each evening gives me time to check unfamiliar words and review the main points. This routine also reduces stress before an examination.';

function output(status: 'NOT_RUN' | 'NOT_CONFIGURED' | 'REAL_PROVIDER' | 'FAIL', details: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ status, ...details }));
}

async function main() {
  if (process.env.AI_SMOKE_OPT_IN !== '1') {
    output('NOT_RUN', { reason: '未显式设置 AI_SMOKE_OPT_IN=1' });
    return;
  }
  if (process.env.AI_SMOKE_CONSENT !== '1') {
    output('NOT_RUN', { reason: '未显式确认 AI_SMOKE_CONSENT=1，不进行第三方外发' });
    return;
  }
  const apiKey = process.env.AI_PROVIDER_API_KEY ?? process.env.OPENAI_API_KEY;
  if (!apiKey || apiKey.trim().length < 8) {
    output('NOT_CONFIGURED', { reason: '缺少 Provider API Key' });
    return;
  }
  const baseUrl = process.env.AI_PROVIDER_BASE_URL;
  if (!baseUrl || !/^https?:\/\//.test(baseUrl.trim())) {
    output('NOT_CONFIGURED', { reason: '缺少合法的 AI_PROVIDER_BASE_URL' });
    return;
  }
  const databaseUrl = process.env.DATABASE_URL;
  const isolated = resolveIsolatedSmokeDatabase(databaseUrl, LIVE_DB);
  if (!isolated.ok) {
    output('FAIL', { reason: isolated.reason });
    process.exitCode = 1;
    return;
  }
  const dailyBudgetUsd = Number(process.env.AI_SMOKE_DAILY_BUDGET_USD ?? '1');
  const monthlyBudgetUsd = Number(process.env.AI_SMOKE_MONTHLY_BUDGET_USD ?? '10');
  if (!Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd <= 0
    || !Number.isFinite(monthlyBudgetUsd) || monthlyBudgetUsd <= 0) {
    output('NOT_RUN', { reason: '日/月预算必须为正数' });
    return;
  }

  const prisma = new PrismaClient({ datasources: { db: { url: isolated.databaseUrl } } });
  try {
    await ensurePromptRegistry(prisma);
    await prisma.userProfile.upsert({
      where: { id: 1 },
      create: { id: 1, timezone: process.env.AI_SMOKE_TIMEZONE ?? 'Asia/Singapore' },
      update: { timezone: process.env.AI_SMOKE_TIMEZONE ?? 'Asia/Singapore' },
    });
    await prisma.learnerProfile.upsert({
      where: { id: 'default' },
      create: { id: 'default', externalAiConsent: true },
      update: { externalAiConsent: true },
    });
    await prisma.aIEngineSetting.upsert({
      where: { id: 'default' },
      create: { id: 'default', externalAiEnabled: true, dailyBudgetUsd, monthlyBudgetUsd },
      update: { externalAiEnabled: true, dailyBudgetUsd, monthlyBudgetUsd },
    });
    await prisma.aIModelConfig.upsert({
      where: { id: 'provider-smoke-model' },
      create: {
        id: 'provider-smoke-model', provider: 'openai-compatible',
        model: process.env.AI_PROVIDER_MODEL ?? 'smoke-model', label: 'Provider 冒烟测试',
        active: true, isDefault: true,
        inputPricePerMtok: Number(process.env.AI_SMOKE_INPUT_PRICE_PER_MTOK ?? '0'),
        outputPricePerMtok: Number(process.env.AI_SMOKE_OUTPUT_PRICE_PER_MTOK ?? '0'),
      },
      update: {
        provider: 'openai-compatible', model: process.env.AI_PROVIDER_MODEL ?? 'smoke-model',
        active: true, isDefault: true,
        inputPricePerMtok: Number(process.env.AI_SMOKE_INPUT_PRICE_PER_MTOK ?? '0'),
        outputPricePerMtok: Number(process.env.AI_SMOKE_OUTPUT_PRICE_PER_MTOK ?? '0'),
      },
    });
    await prisma.aIModelConfig.updateMany({
      where: { id: { not: 'provider-smoke-model' } },
      data: { isDefault: false },
    });

    const result = await evaluateOpenResponse({
      prisma,
      kind: 'diag_writing',
      itemPrompt: 'Write 80–120 words about whether short daily study sessions are better than one long weekly session.',
      rubricSummary: '任务回应：明确立场并完整回答；连贯与衔接：观点之间有逻辑连接；语言范围与准确性：句子结构和词汇支持观点。',
      learnerAnswer: SYNTHETIC_ANSWER,
      externalAiConsent: true,
    });
    if (!result.ok) {
      output('FAIL', { code: result.code });
      process.exitCode = 1;
      return;
    }
    const validation = validateDiagnosticEvaluation(result.data, SYNTHETIC_ANSWER);
    if (!validation.ok) {
      output('FAIL', { code: 'INVALID_OUTPUT' });
      process.exitCode = 1;
      return;
    }
    const callLog = await prisma.aICallLog.findUnique({
      where: { id: result.callLogId },
      select: { inputTokens: true, outputTokens: true, estimatedCostUsd: true },
    });
    if (!callLog) {
      output('FAIL', { code: 'CALL_LOG_MISSING' });
      process.exitCode = 1;
      return;
    }
    output('REAL_PROVIDER', {
      provider: 'openai-compatible', model: result.modelId, logId: result.callLogId,
      promptVersionId: result.promptVersionId, structuredSchemaValidated: true,
      evidenceAnchored: true, synthetic: true,
      inputTokens: callLog?.inputTokens ?? null,
      outputTokens: callLog?.outputTokens ?? null,
      estimatedCostUsd: callLog?.estimatedCostUsd ?? null,
      latencyMs: result.latencyMs,
    });
  } finally {
    await prisma.$disconnect();
  }
}

await main();
