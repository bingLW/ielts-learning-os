/**
 * 诊断开放任务的 AI 评估入口。
 *
 * 统一复用 runAiCompletion 的外发同意、预算预占、脱敏与调用日志；
 * Mock 结果不会被当作诊断证据。
 */

import type { PrismaClient } from '@prisma/client';
import { loadEngineConfig } from '@/lib/ai/config';
import { runAiCompletion } from '@/lib/ai/orchestrator';
import { ensurePromptRegistry } from '@/lib/ai/registry';
import type { DiagnosticEvaluation } from '@/lib/ai/structured';
import type { AiPromptKind } from '@/lib/ai/types';

export type DiagnosticEvaluatorKind = 'diag_speaking' | 'diag_writing';

function normalizeEvidence(value: string): string {
  return value.toLowerCase().replace(/[.,!?;:'"“”‘’]/g, '').replace(/\s+/g, ' ').trim();
}

export function validateDiagnosticEvaluation(
  evaluation: DiagnosticEvaluation,
  learnerAnswer: string,
): { ok: true } | { ok: false; message: string } {
  const levels = ['Pre-A1', 'A1', 'A2', 'B1', 'B2', 'C1'];
  const low = levels.indexOf(evaluation.level_range[0]);
  const high = levels.indexOf(evaluation.level_range[1]);
  const estimate = levels.indexOf(evaluation.estimated_level);
  if (estimate < low || estimate > high) {
    return { ok: false, message: 'AI 评估等级不在声明的估计范围内' };
  }
  if (evaluation.confidence === 'LOW' && !evaluation.needs_follow_up) {
    return { ok: false, message: '低置信度评估必须标记为需要补测' };
  }
  const normalizedAnswer = normalizeEvidence(learnerAnswer);
  const average = evaluation.dimensions.reduce((sum, dimension) => sum + dimension.score, 0) / evaluation.dimensions.length;
  const scoreCeiling = average < 0.5 ? 'Pre-A1' : average < 1 ? 'A1' : average < 1.5 ? 'A2' : average < 2 ? 'B1' : 'B2';
  if (levels.indexOf(evaluation.estimated_level) > levels.indexOf(scoreCeiling)) {
    return { ok: false, message: 'AI 评估等级高于 Rubric 维度得分所能支持的范围' };
  }
  const unsupported = evaluation.dimensions.find((dimension) => {
    const quote = normalizeEvidence(dimension.evidence);
    return quote.length > 0 && !normalizedAnswer.includes(quote);
  });
  if (unsupported) {
    return { ok: false, message: `AI 评估引用了原始作答中不存在的证据：${unsupported.criterion}` };
  }
  if (evaluation.confidence !== 'LOW' && evaluation.dimensions.every((dimension) => !dimension.evidence.trim())) {
    return { ok: false, message: '中高置信度评估必须引用具体原始证据' };
  }
  return { ok: true };
}

export interface EvaluateInput {
  prisma: PrismaClient;
  kind: DiagnosticEvaluatorKind;
  itemPrompt: string;
  rubricSummary: string;
  learnerAnswer: string;
  learnerBackground?: string;
  externalAiConsent?: boolean;
  timeoutMs?: number;
  maxOutputTokens?: number;
}

export type EvaluateResult =
  | {
      ok: true;
      data: DiagnosticEvaluation;
      providerMode: 'external';
      latencyMs: number;
      callLogId: string;
      modelId: string;
      promptVersionId: string;
    }
  | {
      ok: false;
      code:
        | 'AI_UNAVAILABLE'
        | 'PRECONDITION'
        | 'BUDGET_EXCEEDED'
        | 'EXTERNAL_AI_DISABLED'
        | 'TIMEOUT'
        | 'NETWORK'
        | 'RATE_LIMITED'
        | 'SERVER_ERROR'
        | 'AUTH_ERROR'
        | 'MODEL_UNAVAILABLE'
        | 'JSON_PARSE_ERROR'
        | 'EMPTY_PROVIDER_RESPONSE'
        | 'CANCELLED'
        | 'INVALID_OUTPUT'
        | 'SCHEMA_VALIDATION_ERROR'
        | 'PROVIDER_ERROR';
      message: string;
    };

const EVAL_KINDS: DiagnosticEvaluatorKind[] = ['diag_speaking', 'diag_writing'];
const DIAG_EVAL_MAX_OUTPUT_TOKENS = 4096;

export async function evaluateOpenResponse(input: EvaluateInput): Promise<EvaluateResult> {
  const { prisma, kind } = input;
  if (input.externalAiConsent !== true) {
    return {
      ok: false,
      code: 'AI_UNAVAILABLE',
      message: '本轮未同意外部 AI 评估，开放任务保留为待评估。',
    };
  }
  await ensurePromptRegistry(prisma, EVAL_KINDS);

  const config = await loadEngineConfig(prisma);
  if (config.providerMode !== 'external') {
    return {
      ok: false,
      code: 'AI_UNAVAILABLE',
      message: '外部 AI 未启用，开放任务保留为待评估；不会用模拟结果定级。',
    };
  }

  const outcome = await runAiCompletion({
    prisma,
    promptKind: kind as AiPromptKind,
    temperature: 0.1,
    maxOutputTokens: Math.min(DIAG_EVAL_MAX_OUTPUT_TOKENS, Math.max(1, input.maxOutputTokens ?? DIAG_EVAL_MAX_OUTPUT_TOKENS)),
    timeoutMs: input.timeoutMs,
    logMetadata: { scope: 'diagnostic' },
    meta: {
      mode: 'EXAMINER',
      skill: kind === 'diag_speaking' ? 'SPEAKING' : 'WRITING',
      objective: input.itemPrompt.slice(0, 300),
      targetLevel: 'A2',
      itemPrompt: input.itemPrompt,
      rubricSummary: input.rubricSummary,
      learnerAnswer: input.learnerAnswer,
      learnerBackground: input.learnerBackground,
    },
  });
  if (!outcome.ok) {
    return { ok: false, code: outcome.code === 'BLOCKED' ? 'PROVIDER_ERROR' : outcome.code, message: outcome.message };
  }
  const evaluation = outcome.structured as DiagnosticEvaluation;
  const validation = validateDiagnosticEvaluation(evaluation, input.learnerAnswer);
  if (!validation.ok) {
    return { ok: false, code: 'INVALID_OUTPUT', message: validation.message };
  }

  return {
    ok: true,
    data: evaluation,
    providerMode: 'external',
    latencyMs: outcome.latencyMs,
    callLogId: outcome.logId,
    modelId: outcome.model,
    promptVersionId: outcome.promptVersionId,
  };
}
