import { READINESS_COVERAGE_MIN } from '@/lib/constants';
import { DIAG_SAMPLES_MEDIUM } from '@/lib/diagnostic/constants';
import type { Prisma, PrismaClient } from '@prisma/client';
import { invalidEvidenceReason, technicalFailureReason } from '@/lib/services/readiness';
import { fail, ok } from '@/lib/result';
import type { ActionResult } from '@/lib/types';

export type DiagnosticGateStatus =
  | 'NOT_STARTED'
  | 'IN_PROGRESS'
  | 'NEEDS_MORE_EVIDENCE'
  | 'REPORT_READY'
  | 'ACTIVE_BASELINE'
  | 'SUPERSEDED';

export interface DiagnosticGateSnapshot {
  status: DiagnosticGateStatus;
  canGenerateFormalPlan: boolean;
  reportId: string | null;
  baselineReportId: string | null;
  missingSkills: string[];
  issues: string[];
  message: string;
}

type GateDb = Prisma.TransactionClient | PrismaClient;

const CORE_SKILLS = ['LISTENING', 'READING', 'SPEAKING', 'WRITING'] as const;

const reportEvidenceInclude = {
  session: {
    include: {
      attempts: {
        include: {
          item: true,
          evidence: true,
          assessment: true,
        },
      },
      snapshots: true,
    },
  },
} satisfies Prisma.PlacementReportInclude;

type ReportWithEvidence = Prisma.PlacementReportGetPayload<{ include: typeof reportEvidenceInclude }>;
type ReportAttempt = ReportWithEvidence['session']['attempts'][number];
type ReportSnapshot = ReportWithEvidence['session']['snapshots'][number];

function skillOf(raw: string): string {
  return raw.startsWith('SPEAKING_') ? 'SPEAKING' : raw;
}

function finiteRatio(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function parseJsonArray(raw: string | null): Array<Record<string, unknown>> {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null)
      : [];
  } catch {
    return [];
  }
}

function parseJsonStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string' && value.length > 0) : [];
  } catch {
    return [];
  }
}

async function loadReportEvidence(
  db: GateDb,
  report: ReportWithEvidence,
  visited = new Set<string>(),
): Promise<{ attempts: ReportAttempt[]; snapshots: ReportSnapshot[]; issues: string[] }> {
  if (visited.has(report.id)) return { attempts: [], snapshots: [], issues: ['补测证据链存在循环引用'] };
  visited.add(report.id);
  const plan = parseJsonObject(report.session.planJson);
  const sourceReportId = typeof plan.sourceReportId === 'string' ? plan.sourceReportId : null;
  if (!sourceReportId) return { attempts: report.session.attempts, snapshots: report.session.snapshots, issues: [] };
  const source = await db.placementReport.findUnique({ where: { id: sourceReportId }, include: reportEvidenceInclude });
  if (!source) return { attempts: report.session.attempts, snapshots: report.session.snapshots, issues: ['补测源报告缺失，不能核验完整证据链'] };
  if (source.session.blueprintId !== report.session.blueprintId) {
    return { attempts: report.session.attempts, snapshots: report.session.snapshots, issues: ['补测源报告与当前诊断蓝图不一致'] };
  }
  const inherited = await loadReportEvidence(db, source, visited);
  const declaredEvidenceIds = parseJsonStringArray(JSON.stringify(plan.sourceEvidenceIds ?? []));
  const availableEvidenceIds = new Set(inherited.attempts
    .map((attempt) => attempt.evidenceId)
    .filter((id): id is string => Boolean(id)));
  const missingDeclaredEvidence = declaredEvidenceIds.filter((id) => !availableEvidenceIds.has(id));  return {
    attempts: [...inherited.attempts, ...report.session.attempts],
    snapshots: [...report.session.snapshots, ...inherited.snapshots],
    issues: [
      ...inherited.issues,
      ...(missingDeclaredEvidence.length > 0 ? [`补测声明的源证据缺失：${missingDeclaredEvidence.join('、')}`] : []),
    ],
  };
}

function normalizeEvidenceQuote(value: string): string {
  return value.toLowerCase().replace(/[.,!?;:'"“”‘’]/g, '').replace(/\s+/g, ' ').trim();
}

function assessmentIntegrityReason(attempt: ReportAttempt): string | null {
  const assessment = attempt.assessment;
  if (!assessment?.rubricVersion || !assessment.dimensionJson || !['MEDIUM', 'HIGH'].includes(assessment.confidence)) {
    return '缺少可审计评估结果';
  }
  let dimensions: unknown;
  try {
    dimensions = JSON.parse(assessment.dimensionJson) as unknown;
  } catch {
    return '评估维度 JSON 损坏';
  }
  const rows = Array.isArray(dimensions) ? dimensions : Object.values(dimensions as Record<string, unknown>);
  if (rows.length === 0 || rows.some((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return true;
    const score = (row as Record<string, unknown>).score;
    return typeof score !== 'number' || !Number.isInteger(score) || score < 0 || score > 2;
  })) return '评估维度结构或评分无效';

  const refs = parseJsonStringArray(assessment.evidenceRefsJson);
  for (const prefix of ['item', 'attempt', 'evidence']) {
    const expected = prefix === 'item' ? attempt.itemId : prefix === 'attempt' ? attempt.id : attempt.evidenceId;
    const declared = refs.filter((ref) => ref.startsWith(`${prefix}:`));
    if (!expected || declared.length !== 1 || declared[0] !== `${prefix}:${expected}`) {
      return `评估引用不属于当前 ${prefix}`;
    }
  }
  const answer = normalizeEvidenceQuote(attempt.responseText ?? '');
  if (refs.some((ref) => !/^(item|attempt|evidence):/.test(ref)
    && (!ref.trim() || !answer.includes(normalizeEvidenceQuote(ref))))) {
    return '评估引用了原始作答中不存在的片段';
  }
  if (assessment.skill !== attempt.item.skill || assessment.subskill !== attempt.item.subskill) {
    return '评估技能或子技能与题目不一致';
  }
  return null;
}

function diagnosticEvidenceReason(attempt: ReportAttempt, reportCreatedAt: Date): string | null {
  if (!attempt.evidence) return '缺少有效证据引用';
  if (skillOf(attempt.evidence.skill) !== skillOf(attempt.item.skill)) return '关联证据技能与题目不一致';
  if (['A3', 'A4'].includes(attempt.evidence.assistanceLevel)) return '存在人工辅助';
  if (attempt.submittedAt > reportCreatedAt || attempt.evidence.createdAt > reportCreatedAt) return '证据创建于报告时界之后';
  const evidenceReason = invalidEvidenceReason(attempt.evidence);
  if (evidenceReason) return evidenceReason;
  const condition = parseJsonObject(attempt.evidence.conditionJson);
  const identityFields = { sessionId: attempt.sessionId, itemId: attempt.itemId, attemptId: attempt.id };
  for (const [field, expected] of Object.entries(identityFields)) {
    if (field in condition && condition[field] !== expected) return '关联证据不属于当前诊断记录';
  }
  return null;
}

function laterScored(attempt: ReportAttempt, later: ReportAttempt): boolean {
  return later.status === 'SCORED' && later.itemId === attempt.itemId
    && (later.submittedAt > attempt.submittedAt
      || (later.submittedAt.getTime() === attempt.submittedAt.getTime() && later.id > attempt.id));
}

function assessReportEvidence(
  report: ReportWithEvidence,
  evidence?: { attempts: ReportAttempt[]; snapshots: ReportSnapshot[]; issues: string[] },
): Omit<DiagnosticGateSnapshot, 'status' | 'baselineReportId'> {
  const issues = [...(evidence?.issues ?? [])];
  const missingSkills: string[] = [];
  if (report.session.status !== 'COMPLETED') issues.push('诊断会话尚未完成');
  if (!['FINAL', 'ACTIVE_BASELINE'].includes(report.status)) issues.push('报告不是可确认的 FINAL 基线报告');
  if (!['MEDIUM', 'HIGH'].includes(report.confidence)) issues.push('报告整体置信度不足');

  const coverage = parseJsonArray(report.coverageJson);
  const attempts = evidence?.attempts ?? report.session.attempts;
  const snapshots = evidence?.snapshots ?? report.session.snapshots;
  const validEvidenceCounts = new Map<string, number>();
  for (const attempt of attempts) {
    const skill = skillOf(attempt.item.skill);
    if (attempt.status === 'SCORED' && diagnosticEvidenceReason(attempt, report.createdAt) === null
      && technicalFailureReason(attempt.technicalStatusJson) === null
      && !['A3', 'A4'].includes(attempt.evidence!.assistanceLevel)) {
      validEvidenceCounts.set(skill, (validEvidenceCounts.get(skill) ?? 0) + 1);
    }
  }
  for (const skill of CORE_SKILLS) {
    const row = coverage.find((entry) => entry.skill === skill);
    const ratio = finiteRatio(row?.coverageRatio);
    if (!row || typeof row.evidenceCount !== 'number' || row.evidenceCount !== validEvidenceCounts.get(skill)
      || row.evidenceCount < DIAG_SAMPLES_MEDIUM || ratio === null || ratio < READINESS_COVERAGE_MIN) {
      missingSkills.push(skill);
      continue;
    }
    const snapshot = snapshots.find((entry) => entry.skill === skill);
    const validCount = validEvidenceCounts.get(skill) ?? 0;
    if (!snapshot || snapshot.evidenceCount < DIAG_SAMPLES_MEDIUM || validCount < DIAG_SAMPLES_MEDIUM
      || snapshot.evidenceCount !== validCount || !snapshot.estimatedLevel
      || !['MEDIUM', 'HIGH'].includes(snapshot.confidence)) {
      missingSkills.push(skill);
      continue;
    }
    const snapshotCoverage = parseJsonObject(snapshot.coverageJson);
    const snapshotRatio = finiteRatio(snapshotCoverage?.ratio);
    if (snapshotRatio === null || snapshotRatio < READINESS_COVERAGE_MIN) missingSkills.push(skill);
  }

  for (const attempt of attempts) {
    if (report.session.blueprintId && attempt.item.blueprintId !== report.session.blueprintId) {
      issues.push(`证据题目不属于当前蓝图：${attempt.item.itemCode}`);
    }
    if (['INVALID', 'NEEDS_REVIEW'].includes(attempt.status)
      && !attempts.some((later) => laterScored(attempt, later))) {
      issues.push(`存在未处理的关键无效样本：${attempt.item.itemCode}`);
    }
    if (['SUBMITTED', 'PENDING_EVAL'].includes(attempt.status)) issues.push(`存在尚未评分的样本：${attempt.item.itemCode}`);
    if (attempt.status !== 'SCORED' || !CORE_SKILLS.includes(skillOf(attempt.item.skill) as typeof CORE_SKILLS[number])) continue;
    const technicalReason = technicalFailureReason(attempt.technicalStatusJson);
    if (technicalReason) issues.push(`诊断样本技术失败：${attempt.item.itemCode}（${technicalReason}）`);
    if (attempt.score === null || attempt.maxScore === null || attempt.maxScore <= 0
      || attempt.score < 0 || attempt.score > attempt.maxScore || !attempt.rubricVersion
      || !['MEDIUM', 'HIGH'].includes(attempt.confidence)) {
      issues.push(`评分或 Rubric 信息不完整：${attempt.item.itemCode}`);
    }
    const assessmentReason = assessmentIntegrityReason(attempt);
    if (assessmentReason) issues.push(`${assessmentReason}：${attempt.item.itemCode}`);
    const evidenceReason = diagnosticEvidenceReason(attempt, report.createdAt);
    if (evidenceReason) issues.push(`诊断证据无效：${attempt.item.itemCode}（${evidenceReason}）`);
  }

  if (missingSkills.length > 0) issues.push(`四技能有效证据不足：${missingSkills.join('、')}`);
  return {
    canGenerateFormalPlan: issues.length === 0,
    reportId: report.id,
    missingSkills,
    issues,
    message: issues.length === 0 ? '基线证据完整，可以确认当前基线' : issues.join('；'),
  };
}

export async function getBaselineEvidenceIds(db: GateDb, reportId: string): Promise<string[]> {
  const report = await db.placementReport.findUnique({
    where: { id: reportId },
    include: reportEvidenceInclude,
  });
  if (!report) return [];
  const { attempts } = await loadReportEvidence(db, report);
  return [...new Set(attempts.map((attempt) => attempt.evidenceId)
    .filter((id): id is string => Boolean(id)))];
}

export async function getDiagnosticGate(db: GateDb): Promise<DiagnosticGateSnapshot> {
  const active = await db.placementReport.findMany({
    where: { status: 'ACTIVE_BASELINE' },
    include: reportEvidenceInclude,
    orderBy: { createdAt: 'desc' },
  });
  if (active.length > 1) {
    return {
      status: 'NEEDS_MORE_EVIDENCE', canGenerateFormalPlan: false, reportId: null,
      baselineReportId: null, missingSkills: [], issues: ['存在多个 ACTIVE_BASELINE，需先修正基线账本'],
      message: '当前存在多个有效基线，正式计划已安全阻断',
    };
  }
  if (active[0]) {
    if (!active[0].confirmedAt) {
      return {
        status: 'NEEDS_MORE_EVIDENCE', canGenerateFormalPlan: false, reportId: active[0].id,
        baselineReportId: active[0].id, missingSkills: [], issues: ['ACTIVE_BASELINE 缺少用户确认时间'],
        message: '当前基线缺少用户确认记录，正式计划已阻断',
      };
    }
    const assessment = assessReportEvidence(active[0], await loadReportEvidence(db, active[0]));
    return {
      ...assessment,
      status: assessment.canGenerateFormalPlan ? 'ACTIVE_BASELINE' : 'NEEDS_MORE_EVIDENCE',
      baselineReportId: active[0].id,
    };
  }

  const inProgress = await db.diagnosticSession.findFirst({
    where: { status: { in: ['CREATED', 'IN_PROGRESS', 'PAUSED', 'FINALIZING'] } },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  if (inProgress) {
    return {
      status: 'IN_PROGRESS', canGenerateFormalPlan: false, reportId: null, baselineReportId: null,
      missingSkills: CORE_SKILLS.map(String), issues: [], message: '基线诊断尚未完成',
    };
  }

  const report = await db.placementReport.findFirst({
    where: { status: { in: ['FINAL', 'PROVISIONAL'] } },
    include: reportEvidenceInclude,
    orderBy: { createdAt: 'desc' },
  });
  if (!report) {
    return {
      status: 'NOT_STARTED', canGenerateFormalPlan: false, reportId: null, baselineReportId: null,
      missingSkills: CORE_SKILLS.map(String), issues: [], message: '尚未完成基线诊断',
    };
  }
  const assessment = assessReportEvidence(report, await loadReportEvidence(db, report));
  return {
    ...assessment,
    status: assessment.canGenerateFormalPlan && report.status === 'FINAL' ? 'REPORT_READY' : 'NEEDS_MORE_EVIDENCE',
    baselineReportId: null,
  };
}

export async function assertDiagnosticGate(
  db: GateDb,
  expectedReportId?: string,
): Promise<ActionResult<DiagnosticGateSnapshot>> {
  const gate = await getDiagnosticGate(db);
  if (!gate.canGenerateFormalPlan || gate.status !== 'ACTIVE_BASELINE') {
    return fail('PRECONDITION', `正式个性化计划需要已确认的有效基线。当前状态：${gate.status}；${gate.message}`);
  }
  if (expectedReportId && expectedReportId !== gate.baselineReportId) {
    return fail('CONFLICT', '计划草案基于旧基线报告，当前基线已变化，请重新生成计划草案');
  }
  return ok(gate);
}

export async function confirmDiagnosticBaseline(
  db: PrismaClient,
  reportId: string,
): Promise<ActionResult<{ reportId: string; confirmedAt: string }>> {
  return db.$transaction(async (tx) => {
    const report = await tx.placementReport.findUnique({ where: { id: reportId }, include: reportEvidenceInclude });
    if (!report) return fail('NOT_FOUND', '诊断报告不存在');
    if (report.status === 'ACTIVE_BASELINE') return fail('PRECONDITION', '该报告已经是当前基线');
    if (report.status === 'SUPERSEDED') return fail('PRECONDITION', '该报告已被新基线取代');
    const assessment = assessReportEvidence(report, await loadReportEvidence(tx, report));
    if (!assessment.canGenerateFormalPlan || report.status !== 'FINAL') {
      return fail('PRECONDITION', `报告暂不能确认为有效基线：${assessment.message}`);
    }
    const confirmedAt = new Date();
    await tx.placementReport.updateMany({
      where: { status: 'ACTIVE_BASELINE', id: { not: reportId } },
      data: { status: 'SUPERSEDED', supersededById: reportId },
    });
    await tx.placementReport.update({ where: { id: reportId }, data: { status: 'ACTIVE_BASELINE', confirmedAt } });
    return ok({ reportId, confirmedAt: confirmedAt.toISOString() });
  });
}
