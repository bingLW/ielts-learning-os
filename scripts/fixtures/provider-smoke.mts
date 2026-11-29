import type { TaskCandidateDraft } from '../../src/lib/domain/taskCandidate';
import type { DiagnosticError, DiagnosticEvaluation } from '../../src/lib/ai/structured';

export const PROVIDER_SMOKE_FIXTURE_VERSION = 'synthetic-v273-1' as const;

export const WRITING_FIXTURE = {
  itemPrompt: 'Write 80–120 words about whether short daily study sessions are better than one long weekly session.',
  rubricSummary: '任务回应：明确立场并完整回答；连贯与衔接：观点之间有逻辑连接；语言范围与准确性：句子结构和词汇支持观点。',
  learnerAnswer: 'I prefer short daily study sessions because they help me revisit difficult ideas before I forget them. For example, twenty minutes of reading each evening gives me time to check unfamiliar words and review the main points. This routine also reduces stress before an examination.',
} as const;

export const ERROR_FIXTURE = {
  learnerAnswer: 'He go to school every day. Yesterday I buy a new notebook.',
  expectedCategoryPatterns: [
    /主谓|单数|agreement|verb\s*form/i,
    /时态|过去|tense|past/i,
  ],
} as const;

export const PLAN_FIXTURE = {
  snapshotId: 'synthetic-v273-no-plan-snapshot',
  budgetMinutes: 30,
  dailyBudgets: [{ date: '2026-11-30', minutes: 30, isRestDay: false }],
} as const;

export const SYNTHETIC_CANDIDATES: readonly TaskCandidateDraft[] = [
  {
    candidateKey: 'REVIEW:synthetic-grammar|none:GRAMMAR',
    sourceKind: 'REVIEW',
    sourceRef: 'synthetic-grammar',
    module: 'GRAMMAR',
    targetSkill: 'GRAMMAR',
    primarySkill: 'FOUNDATION',
    track: 'GENERAL_ENGLISH',
    skillGapKey: null,
    title: 'Synthetic subject-verb agreement review',
    estMinutes: 12,
    minMinutes: 5,
    maxBlockMinutes: 20,
    dueDate: null,
    prerequisites: [],
    validationStatus: 'RUBRIC',
    difficultyScore: null,
    isAiSuggested: false,
    aiCallLogId: null,
    expectedOutput: null,
    meta: { estMinutesSource: 'DERIVED' },
  },
  {
    candidateKey: 'LAB:synthetic-speaking|none:SPEAKING',
    sourceKind: 'LAB',
    sourceRef: 'synthetic-speaking',
    module: 'SPEAKING',
    targetSkill: 'SPEAKING',
    primarySkill: 'SPEAKING',
    track: 'GENERAL_ENGLISH',
    skillGapKey: null,
    title: 'Synthetic two-minute study routine explanation',
    estMinutes: 10,
    minMinutes: 5,
    maxBlockMinutes: 20,
    dueDate: null,
    prerequisites: [],
    validationStatus: 'RUBRIC',
    difficultyScore: null,
    isAiSuggested: false,
    aiCallLogId: null,
    expectedOutput: null,
    meta: { estMinutesSource: 'DERIVED' },
  },
] as const;

type ValidationResult<T> = { ok: true; details: T } | { ok: false; message: string };

function normalizeEvidence(value: string): string {
  return value.toLowerCase().replace(/[.,!?;:'"“”‘’]/g, '').replace(/\s+/g, ' ').trim();
}

export function validateWritingFixture(
  evaluation: DiagnosticEvaluation,
  answer = WRITING_FIXTURE.learnerAnswer,
): ValidationResult<{ evidenceCount: number }> {
  if (evaluation.dimensions.length === 0) {
    return { ok: false, message: '写作评估没有 rubric 维度' };
  }
  const normalizedAnswer = normalizeEvidence(answer);
  const unsupported = evaluation.dimensions.find((dimension) => {
    const quote = normalizeEvidence(dimension.evidence);
    return quote.length === 0 || !normalizedAnswer.includes(quote);
  });
  if (unsupported) {
    return { ok: false, message: `维度缺少可回验原文证据：${unsupported.criterion}` };
  }
  return { ok: true, details: { evidenceCount: evaluation.dimensions.length } };
}

export function validateErrorFixture(
  result: DiagnosticError,
  answer = ERROR_FIXTURE.learnerAnswer,
): ValidationResult<{ categories: string[]; evidenceCount: number }> {
  if (result.categories.length === 0) {
    return { ok: false, message: '语法错误诊断没有返回分类' };
  }
  const normalizedAnswer = normalizeEvidence(answer);
  if (result.evidence.some((quote) => !normalizedAnswer.includes(normalizeEvidence(quote)))) {
    return { ok: false, message: '语法错误诊断引用了输入中不存在的片段' };
  }
  const missing = ERROR_FIXTURE.expectedCategoryPatterns.find(
    (pattern) => !result.categories.some((category) => pattern.test(category)),
  );
  if (missing) {
    return { ok: false, message: '语法错误诊断未覆盖主谓一致或一般过去时中的预期类别' };
  }
  return {
    ok: true,
    details: { categories: result.categories, evidenceCount: result.evidence.length },
  };
}

export function validatePlanPicks(
  picks: readonly { candidateKey: string; why: string; order: number }[],
  candidates = SYNTHETIC_CANDIDATES,
  budgetMinutes = PLAN_FIXTURE.budgetMinutes,
): ValidationResult<{ pickCount: number; estimatedMinutes: number }> {
  if (picks.length === 0) return { ok: false, message: '候选建议为空' };
  const byKey = new Map(candidates.map((candidate) => [candidate.candidateKey, candidate]));
  const keys = new Set<string>();
  let estimatedMinutes = 0;
  for (const pick of picks) {
    const candidate = byKey.get(pick.candidateKey);
    if (!candidate) return { ok: false, message: `建议引用了候选池外 key：${pick.candidateKey}` };
    if (keys.has(pick.candidateKey)) return { ok: false, message: '候选建议包含重复 key' };
    if (!Number.isInteger(pick.order) || pick.order < 1 || !pick.why.trim()) {
      return { ok: false, message: '候选建议缺少有效顺序或理由' };
    }
    keys.add(pick.candidateKey);
    estimatedMinutes += candidate.estMinutes;
  }
  if (estimatedMinutes > budgetMinutes) {
    return { ok: false, message: '候选建议总时长超过合成预算' };
  }
  return { ok: true, details: { pickCount: picks.length, estimatedMinutes } };
}
