/**
 * v2.7.2 首次使用领域服务。
 *
 * FirstUseState 是向导进度的唯一事实源；所有推进都使用「当前步骤 + 状态」CAS。
 * 目标、预算、隐私同意、诊断与计划仍分别使用既有领域表/服务，不在这里另建引擎。
 */

import type { Prisma, PrismaClient } from '@prisma/client';
import { businessToday } from '@/lib/businessTime';
import { createDiagnosticSession } from '@/lib/diagnostic/service';
import { startOfIsoWeek } from '@/lib/date';
import { fail, ok } from '@/lib/result';
import { prisma } from '@/lib/prisma';
import {
  FIRST_USE_EXAM_TYPES,
  FIRST_USE_GOALS,
  FIRST_USE_GOAL_TO_LEARNING_GOAL,
  FIRST_USE_STEPS,
  type FirstUseStep,
  type SaveFirstUseBudgetInput,
  type SaveFirstUseGoalInput,
  type SaveFirstUsePrivacyInput,
} from '@/lib/schema/firstUse';
import { savePlannerSettings, saveWeeklyTarget } from '@/lib/services/budgetSettings';
import { getDiagnosticGate, type DiagnosticGateSnapshot } from '@/lib/services/diagnosticGate';
import {
  collectFirstUseHealth,
  parseFirstUseHealth,
  type FirstUseHealthSnapshot,
} from '@/lib/services/firstUseHealth';
import type { ActionResult } from '@/lib/types';

type FirstUseDb = PrismaClient | Prisma.TransactionClient;

class FirstUseTransitionError extends Error {}

export interface FirstUseStateDto {
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED';
  currentStep: FirstUseStep;
  health: FirstUseHealthSnapshot | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface FirstUseContext {
  state: FirstUseStateDto;
  goals: string[];
  examType: string | null;
  recordingConsent: boolean;
  externalAiConsent: boolean;
  budget: {
    defaultDailyMinutes: number;
    weekdayProfiles: number[];
    weeklyTargetMinutes: number | null;
    isUserConfirmed: boolean;
  };
  gate: DiagnosticGateSnapshot;
  activeSessionId: string | null;
  latestReport: { id: string; status: string; confidence: string; provisional: boolean } | null;
  proposal: {
    id: string;
    status: string;
    weeklyMinutes: number | null;
    taskCount: number;
  } | null;
}

function parseObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function parseGoals(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value)
      ? value.filter((goal): goal is string => typeof goal === 'string' && FIRST_USE_GOALS.includes(goal as typeof FIRST_USE_GOALS[number]))
      : [];
  } catch {
    return [];
  }
}

function parseNumberArray(raw: string | null, fallback: number[]): number[] {
  if (!raw) return fallback;
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) && value.length === 7 && value.every((item) => typeof item === 'number')
      ? value as number[]
      : fallback;
  } catch {
    return fallback;
  }
}

function toStateDto(row: {
  status: string;
  currentStep: string;
  healthJson: string | null;
  completedAt: Date | null;
  updatedAt: Date;
}): FirstUseStateDto {
  return {
    status: row.status === 'COMPLETED' ? 'COMPLETED' : row.status === 'IN_PROGRESS' ? 'IN_PROGRESS' : 'NOT_STARTED',
    currentStep: FIRST_USE_STEPS.includes(row.currentStep as FirstUseStep) ? row.currentStep as FirstUseStep : 'HEALTH',
    health: parseFirstUseHealth(row.healthJson),
    completedAt: row.completedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function ensureFirstUseState(db: FirstUseDb = prisma) {
  return db.firstUseState.upsert({
    where: { id: 1 },
    create: { id: 1 },
    update: {},
  });
}

export async function getFirstUseState(db: FirstUseDb = prisma): Promise<FirstUseStateDto> {
  return toStateDto(await ensureFirstUseState(db));
}

async function assertStep(db: FirstUseDb, expected: FirstUseStep): Promise<ActionResult<true>> {
  const state = await ensureFirstUseState(db);
  if (state.status === 'COMPLETED') return fail('CONFLICT', '首次使用向导已完成，不能重复提交');
  if (state.status === 'NOT_STARTED' && expected !== 'HEALTH') {
    return fail('PRECONDITION', '请先完成系统健康检查');
  }
  if (state.currentStep !== expected) {
    return fail('CONFLICT', `向导当前步骤是 ${state.currentStep}，不能从 ${expected} 提交`);
  }
  return ok(true);
}

async function transitionStep(
  db: FirstUseDb,
  expected: FirstUseStep,
  next: FirstUseStep,
  extra: Prisma.FirstUseStateUpdateInput = {},
): Promise<boolean> {
  const result = await db.firstUseState.updateMany({
    where: { id: 1, currentStep: expected, status: { not: 'COMPLETED' } },
    data: {
      currentStep: next,
      status: next === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS',
      ...(next === 'COMPLETED' ? { completedAt: new Date() } : {}),
      ...extra,
    },
  });
  return result.count === 1;
}

export async function saveFirstUseHealth(db: PrismaClient): Promise<ActionResult<FirstUseStateDto>> {
  const health = await collectFirstUseHealth(db);
  const blocked = health.checks.filter((check) => check.status === 'BLOCK');
  if (blocked.length > 0) {
    return fail('PRECONDITION', `健康检查未通过：${blocked.map((check) => check.label).join('、')}`);
  }

  try {
    return await db.$transaction(async (tx) => {
      const allowed = await assertStep(tx, 'HEALTH');
      if (!allowed.ok) return fail(allowed.code, allowed.error);
      const moved = await transitionStep(tx, 'HEALTH', 'GOAL', { healthJson: JSON.stringify(health) });
      if (!moved) throw new FirstUseTransitionError('向导进度已变化，请刷新后重试');
      return ok(await getFirstUseState(tx));
    });
  } catch (error) {
    if (error instanceof FirstUseTransitionError) return fail('CONFLICT', error.message);
    return fail('INTERNAL', '健康检查结果保存失败，请重试');
  }
}

export async function saveFirstUseGoal(
  db: PrismaClient,
  input: SaveFirstUseGoalInput,
): Promise<ActionResult<FirstUseStateDto>> {
  try {
    return await db.$transaction(async (tx) => {
      const allowed = await assertStep(tx, 'GOAL');
      if (!allowed.ok) return fail(allowed.code, allowed.error);
      const current = await tx.learnerProfile.findUnique({ where: { id: 'default' } });
      const background = parseObject(current?.backgroundJson ?? null);
      const primaryGoal = input.goals[0];
      const learningGoalType = FIRST_USE_GOAL_TO_LEARNING_GOAL[primaryGoal];
      const nextBackground = { ...background, primaryGoal, examType: input.examType };
      await tx.learnerProfile.upsert({
        where: { id: 'default' },
        create: {
          id: 'default',
          goalsJson: JSON.stringify(input.goals),
          backgroundJson: JSON.stringify(nextBackground),
        },
        update: {
          goalsJson: JSON.stringify(input.goals),
          backgroundJson: JSON.stringify(nextBackground),
        },
      });
      await tx.learningGoal.updateMany({
        where: { status: 'ACTIVE', goalType: { not: learningGoalType } },
        data: { status: 'PAUSED' },
      });
      await tx.learningGoal.upsert({
        where: { goalType: learningGoalType },
        create: {
          goalType: learningGoalType,
          name: primaryGoal === 'GENERAL' ? '通用英语' : primaryGoal === 'IELTS' ? '雅思' : primaryGoal === 'MEDIATED' ? '英语媒介学习' : '工作 / 学习使用',
          targetValue: learningGoalType === 'GENERAL_ENGLISH' ? 'B2' : null,
          status: 'ACTIVE',
          note: '首次使用向导确认的主目标',
        },
        update: { status: 'ACTIVE', note: '首次使用向导确认的主目标' },
      });
      const moved = await transitionStep(tx, 'GOAL', 'BUDGET');
      if (!moved) throw new FirstUseTransitionError('向导进度已变化，请刷新后重试');
      return ok(await getFirstUseState(tx));
    });
  } catch (error) {
    if (error instanceof FirstUseTransitionError) return fail('CONFLICT', error.message);
    return fail('INTERNAL', '学习目标保存失败，请重试');
  }
}

export async function saveFirstUseBudget(
  db: PrismaClient,
  input: SaveFirstUseBudgetInput,
): Promise<ActionResult<FirstUseStateDto>> {
  const today = await businessToday();
  const weekStart = startOfIsoWeek(today);
  try {
    return await db.$transaction(async (tx) => {
      const allowed = await assertStep(tx, 'BUDGET');
      if (!allowed.ok) return fail(allowed.code, allowed.error);
      await savePlannerSettings(tx, {
        defaultDailyMinutes: input.defaultDailyMinutes,
        weekdayProfiles: input.weekdayProfiles,
        weeklyTargetMinutes: input.weeklyMinutes,
      });
      await saveWeeklyTarget(tx, {
        weekStart,
        targetMinutes: input.weeklyMinutes,
        note: '首次使用向导确认',
      });
      const moved = await transitionStep(tx, 'BUDGET', 'PRIVACY');
      if (!moved) throw new FirstUseTransitionError('向导进度已变化，请刷新后重试');
      return ok(await getFirstUseState(tx));
    });
  } catch (error) {
    if (error instanceof FirstUseTransitionError) return fail('CONFLICT', error.message);
    return fail('INTERNAL', '时间预算保存失败，请重试');
  }
}

export async function saveFirstUsePrivacy(
  db: PrismaClient,
  input: SaveFirstUsePrivacyInput,
): Promise<ActionResult<FirstUseStateDto>> {
  try {
    return await db.$transaction(async (tx) => {
      const allowed = await assertStep(tx, 'PRIVACY');
      if (!allowed.ok) return fail(allowed.code, allowed.error);
      const current = await tx.learnerProfile.findUnique({ where: { id: 'default' } });
      const background = parseObject(current?.backgroundJson ?? null);
      await tx.learnerProfile.upsert({
        where: { id: 'default' },
        create: {
          id: 'default',
          recordingConsent: input.recordingConsent,
          externalAiConsent: input.externalAiConsent,
          backgroundJson: JSON.stringify({ ...background, privacyNoticeAcceptedAt: new Date().toISOString() }),
        },
        update: {
          recordingConsent: input.recordingConsent,
          externalAiConsent: input.externalAiConsent,
          backgroundJson: JSON.stringify({ ...background, privacyNoticeAcceptedAt: new Date().toISOString() }),
        },
      });
      const moved = await transitionStep(tx, 'PRIVACY', 'DIAGNOSTIC');
      if (!moved) throw new FirstUseTransitionError('向导进度已变化，请刷新后重试');
      return ok(await getFirstUseState(tx));
    });
  } catch (error) {
    if (error instanceof FirstUseTransitionError) return fail('CONFLICT', error.message);
    return fail('INTERNAL', '隐私设置保存失败，请重试');
  }
}

function diagnosticInput(profile: {
  goalsJson: string | null;
  backgroundJson: string | null;
  recordingConsent: boolean;
  externalAiConsent: boolean;
} | null) {
  const background = parseObject(profile?.backgroundJson ?? null);
  return {
    includeEmlr: false,
    goals: parseGoals(profile?.goalsJson ?? null),
    background: {
      examType: typeof background.examType === 'string' ? background.examType : 'UNCERTAIN',
      recordingConsent: Boolean(profile?.recordingConsent),
      externalAiConsent: Boolean(profile?.externalAiConsent),
    },
  };
}

export async function startFirstUseDiagnostic(db: PrismaClient): Promise<ActionResult<{ sessionId: string }>> {
  const allowed = await assertStep(db, 'DIAGNOSTIC');
  if (!allowed.ok) return fail(allowed.code, allowed.error);
  const active = await db.diagnosticSession.findFirst({
    where: { status: { in: ['CREATED', 'IN_PROGRESS', 'PAUSED', 'FINALIZING'] } },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  if (active) return ok({ sessionId: active.id });

  const profile = await db.learnerProfile.findUnique({ where: { id: 'default' } });
  const input = diagnosticInput(profile);
  if (input.goals.length === 0) return fail('PRECONDITION', '学习目标尚未保存，请返回上一步');
  if (!FIRST_USE_EXAM_TYPES.includes(input.background.examType as typeof FIRST_USE_EXAM_TYPES[number])) {
    return fail('PRECONDITION', '考试类型尚未保存，请返回上一步');
  }
  try {
    const settings = await db.plannerSettings.findUnique({
      where: { id: 1 },
      select: { weeklyTargetMinutes: true },
    });
    const result = await createDiagnosticSession(db, {
      ...input,
      background: {
        ...input.background,
        weeklyMinutes: settings?.weeklyTargetMinutes ?? undefined,
      },
    });
    return ok(result);
  } catch {
    return fail('INTERNAL', '无法创建诊断会话，请检查健康状态后重试');
  }
}

async function reconcileStep(db: PrismaClient, state: FirstUseStateDto): Promise<FirstUseStateDto> {
  if (state.status !== 'IN_PROGRESS') return state;
  if (!['DIAGNOSTIC', 'REPORT', 'BASELINE', 'PLAN'].includes(state.currentStep)) return state;

  const [active, report] = await Promise.all([
    db.diagnosticSession.findFirst({
      where: { status: { in: ['CREATED', 'IN_PROGRESS', 'PAUSED', 'FINALIZING'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    }),
    db.placementReport.findFirst({
      where: { status: { not: 'SUPERSEDED' } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    }),
  ]);
  const gate = await getDiagnosticGate(db);
  let next: FirstUseStep | null = null;
  if (state.currentStep === 'DIAGNOSTIC' && !active && report) next = 'REPORT';
  if (state.currentStep === 'REPORT' && gate.status === 'REPORT_READY') next = 'BASELINE';
  if (state.currentStep === 'REPORT' && gate.status === 'ACTIVE_BASELINE') next = 'PLAN';
  if (state.currentStep === 'BASELINE' && gate.status === 'ACTIVE_BASELINE') next = 'PLAN';
  if (['REPORT', 'BASELINE', 'PLAN'].includes(state.currentStep) && gate.status === 'NOT_STARTED') next = 'DIAGNOSTIC';
  if (!next) return state;

  await db.$transaction(async (tx) => {
    const moved = await transitionStep(tx, state.currentStep, next);
    if (!moved) throw new Error('向导进度已变化，请刷新后重试');
  });
  return getFirstUseState(db);
}

async function loadProposal(db: FirstUseDb, reportId: string | null) {
  if (!reportId) return null;
  const row = await db.planProposal.findFirst({
    where: { reportId },
    orderBy: { createdAt: 'desc' },
  });
  if (!row) return null;
  let taskCount = 0;
  try {
    const phases: unknown = JSON.parse(row.tasksJson);
    if (Array.isArray(phases)) {
      taskCount = phases.reduce((sum, phase) => {
        if (typeof phase !== 'object' || phase === null || !Array.isArray((phase as { tasks?: unknown }).tasks)) return sum;
        return sum + (phase as { tasks: unknown[] }).tasks.length;
      }, 0);
    }
  } catch {
    taskCount = 0;
  }
  const budget = parseObject(row.budgetJson);
  return {
    id: row.id,
    status: row.status,
    weeklyMinutes: typeof budget.weeklyMinutes === 'number' ? budget.weeklyMinutes : null,
    taskCount,
  };
}

export async function getFirstUseContext(db: PrismaClient = prisma): Promise<FirstUseContext> {
  let state = await getFirstUseState(db);
  state = await reconcileStep(db, state);
  const [profile, settings, active, latestReport, gate] = await Promise.all([
    db.learnerProfile.findUnique({ where: { id: 'default' } }),
    db.plannerSettings.findUnique({ where: { id: 1 } }),
    db.diagnosticSession.findFirst({
      where: { status: { in: ['CREATED', 'IN_PROGRESS', 'PAUSED', 'FINALIZING'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    }),
    db.placementReport.findFirst({
      where: { status: { not: 'SUPERSEDED' } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, confidence: true },
    }),
    getDiagnosticGate(db),
  ]);
  const background = parseObject(profile?.backgroundJson ?? null);
  const proposal = await loadProposal(db, gate.baselineReportId ?? latestReport?.id ?? null);
  return {
    state,
    goals: parseGoals(profile?.goalsJson ?? null),
    examType: typeof background.examType === 'string' ? background.examType : null,
    recordingConsent: Boolean(profile?.recordingConsent),
    externalAiConsent: Boolean(profile?.externalAiConsent),
    budget: {
      defaultDailyMinutes: settings?.defaultDailyMinutes ?? 60,
      weekdayProfiles: parseNumberArray(settings?.weekdayProfiles ?? null, [60, 60, 60, 60, 60, 60, 0]),
      weeklyTargetMinutes: settings?.weeklyTargetMinutes ?? null,
      isUserConfirmed: Boolean(settings?.isUserConfirmed),
    },
    gate,
    activeSessionId: active?.id ?? null,
    latestReport: latestReport ? { ...latestReport, provisional: latestReport.status === 'PROVISIONAL' } : null,
    proposal,
  };
}

export async function completeFirstUseAfterPlanConfirmation(
  db: FirstUseDb,
  proposalId: string,
): Promise<ActionResult<true>> {
  const state = await getFirstUseState(db);
  if (state.status === 'COMPLETED') return ok(true);
  if (state.status !== 'IN_PROGRESS' || state.currentStep !== 'PLAN') return ok(true);
  const gate = await getDiagnosticGate(db);
  const proposal = await db.planProposal.findUnique({
    where: { id: proposalId },
    select: { reportId: true, status: true, activatedAt: true },
  });
  if (gate.status !== 'ACTIVE_BASELINE' || !gate.baselineReportId
    || proposal?.reportId !== gate.baselineReportId || proposal.status !== 'ACTIVE' || !proposal.activatedAt) {
    return fail('PRECONDITION', '正式计划尚未激活，不能完成首次使用向导');
  }
  const moved = await transitionStep(db, 'PLAN', 'COMPLETED');
  return moved ? ok(true) : fail('CONFLICT', '向导进度已变化，请刷新后重试');
}

export async function completeFirstUse(
  db: PrismaClient,
): Promise<ActionResult<{ proposalId: string; plannerUrl: string }>> {
  const state = await getFirstUseState(db);
  if (state.status === 'COMPLETED') {
    const gate = await getDiagnosticGate(db);
    const proposal = await loadProposal(db, gate.baselineReportId);
    return proposal
      ? ok({
          proposalId: proposal.id,
          plannerUrl: proposal.status === 'ACTIVE'
            ? '/planner'
            : `/planner/build?horizon=7&proposal=${encodeURIComponent(proposal.id)}`,
        })
      : fail('PRECONDITION', '首次向导已完成，但当前基线没有可用计划草案');
  }
  try {
    return await db.$transaction(async (tx) => {
      const allowed = await assertStep(tx, 'PLAN');
      if (!allowed.ok) return fail(allowed.code, allowed.error);
      const gate = await getDiagnosticGate(tx);
      if (gate.status !== 'ACTIVE_BASELINE' || !gate.baselineReportId) {
        return fail('PRECONDITION', '必须先确认有效基线，才能完成首次向导');
      }
      const proposal = await tx.planProposal.findFirst({
        where: { reportId: gate.baselineReportId, status: { in: ['DRAFT', 'ACTIVE'] } },
        orderBy: { createdAt: 'desc' },
      });
      if (!proposal) return fail('PRECONDITION', '当前基线还没有计划草案，请先到报告页生成');
      const plannerUrl = proposal.status === 'ACTIVE'
        ? '/planner'
        : `/planner/build?horizon=7&proposal=${encodeURIComponent(proposal.id)}`;
      if (proposal.status === 'DRAFT') {
        return ok({ proposalId: proposal.id, plannerUrl });
      }
      const completed = await completeFirstUseAfterPlanConfirmation(tx, proposal.id);
      if (!completed.ok) return fail(completed.code, completed.error);
      return ok({ proposalId: proposal.id, plannerUrl });
    });
  } catch {
    return fail('INTERNAL', '首次向导完成失败，请重试');
  }
}
