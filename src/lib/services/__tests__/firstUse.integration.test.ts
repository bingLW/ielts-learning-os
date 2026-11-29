import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import { createDiagnosticBaselineFixture } from '@/lib/__tests__/helpers/diagnosticBaseline';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const runtimeDirectory = mkdtempSync(join(tmpdir(), 'ielts-first-use-runtime-'));
const previousStorageRoot = process.env.IELTS_STORAGE_ROOT;
const previousBackupDirectory = process.env.IELTS_BACKUP_DIR;
const previousAiKey = process.env.AI_PROVIDER_API_KEY;
const previousAiBaseUrl = process.env.AI_PROVIDER_BASE_URL;
process.env.IELTS_STORAGE_ROOT = join(runtimeDirectory, 'storage');
process.env.IELTS_BACKUP_DIR = join(runtimeDirectory, 'backups');
mkdirSync(process.env.IELTS_STORAGE_ROOT, { recursive: true });
mkdirSync(process.env.IELTS_BACKUP_DIR, { recursive: true });

const { prisma, cleanup } = await createTestDb();
const actions = await import('@/lib/actions/firstUse');
const diagnosticActions = await import('@/lib/actions/diagnostics');
const { getFirstUseContext, getFirstUseState, completeFirstUseAfterPlanConfirmation } = await import('@/lib/services/firstUse');
const { getDiagnosticGate } = await import('@/lib/services/diagnosticGate');
const { resolveActivePlanningGoal } = await import('@/lib/queries/goals');
const { saveFirstUseGoalSchema, saveFirstUseBudgetSchema, saveFirstUsePrivacySchema } = await import('@/lib/schema/firstUse');

afterAll(async () => {
  await prisma.$disconnect();
  cleanup();
  rmSync(runtimeDirectory, { recursive: true, force: true });
  if (previousStorageRoot === undefined) delete process.env.IELTS_STORAGE_ROOT;
  else process.env.IELTS_STORAGE_ROOT = previousStorageRoot;
  if (previousBackupDirectory === undefined) delete process.env.IELTS_BACKUP_DIR;
  else process.env.IELTS_BACKUP_DIR = previousBackupDirectory;
  if (previousAiKey === undefined) delete process.env.AI_PROVIDER_API_KEY;
  else process.env.AI_PROVIDER_API_KEY = previousAiKey;
  if (previousAiBaseUrl === undefined) delete process.env.AI_PROVIDER_BASE_URL;
  else process.env.AI_PROVIDER_BASE_URL = previousAiBaseUrl;
});

async function resetWizard() {
  await prisma.planProposal.deleteMany({});
  await prisma.placementReport.deleteMany({});
  await prisma.diagnosticSession.deleteMany({});
  await prisma.diagnosticItem.deleteMany({});
  await prisma.diagnosticBlueprint.deleteMany({});
  await prisma.weeklyTarget.deleteMany({});
  await prisma.plannerSettings.deleteMany({});
  await prisma.learningGoal.deleteMany({});
  await prisma.learnerProfile.deleteMany({});
  await prisma.userProfile.deleteMany({});
  await prisma.firstUseState.deleteMany({});
}

async function advanceToDiagnostic() {
  expect((await actions.runFirstUseHealthAction()).ok).toBe(true);
  expect((await actions.saveFirstUseGoalAction({ goals: ['IELTS'], examType: 'ACADEMIC' })).ok).toBe(true);
  expect((await actions.saveFirstUseBudgetAction({
    defaultDailyMinutes: 45,
    weekdayProfiles: [30, 45, 45, 45, 45, 60, 0],
    weeklyMinutes: 270,
  })).ok).toBe(true);
  expect((await actions.saveFirstUsePrivacyAction({
    privacyNoticeAccepted: true,
    recordingConsent: false,
    externalAiConsent: false,
  })).ok).toBe(true);
}

beforeEach(async () => {
  await resetWizard();
});

const legacyDiagnosticInput = {
  includeEmlr: false,
  goals: ['IELTS'],
  background: {
    examType: 'ACADEMIC',
    weeklyMinutes: 270,
    recordingConsent: false,
    externalAiConsent: false,
  },
};

describe('v2.7.2 首次使用向导集成', () => {
  it.each(['HEALTH', 'GOAL', 'BUDGET', 'PRIVACY', 'DIAGNOSTIC'] as const)(
    '旧诊断入口在首次使用 %s 前置未完成时拒绝建会话并指向 /first-use',
    async (currentStep) => {
      if (currentStep !== 'HEALTH') {
        await prisma.firstUseState.create({
          data: { id: 1, status: 'IN_PROGRESS', currentStep },
        });
      }
      const sessionsBefore = await prisma.diagnosticSession.count();
      const profilesBefore = await prisma.learnerProfile.count();

      const result = await diagnosticActions.startDiagnosticAction(legacyDiagnosticInput);

      expect(result).toMatchObject({
        ok: false,
        code: 'PRECONDITION',
        error: expect.stringContaining('/first-use'),
      });
      expect(await prisma.diagnosticSession.count()).toBe(sessionsBefore);
      expect(await prisma.learnerProfile.count()).toBe(profilesBefore);
    },
  );

  it('旧诊断入口在首次使用已完成时保持兼容并可创建会话', async () => {
    await prisma.firstUseState.create({
      data: { id: 1, status: 'COMPLETED', currentStep: 'COMPLETED', completedAt: new Date() },
    });

    const result = await diagnosticActions.startDiagnosticAction(legacyDiagnosticInput);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await prisma.diagnosticSession.findUniqueOrThrow({ where: { id: result.data.sessionId } })).toMatchObject({
      status: 'IN_PROGRESS',
    });
    expect(await prisma.diagnosticSession.count()).toBe(1);
    expect(JSON.parse((await prisma.learnerProfile.findUniqueOrThrow({ where: { id: 'default' } })).goalsJson!))
      .toEqual(['IELTS']);
  });

  it.each([
    ['GENERAL', 'GENERAL_ENGLISH', 'GENERAL_ENGLISH'],
    ['WORK_STUDY', 'GENERAL_ENGLISH', 'GENERAL_ENGLISH'],
    ['IELTS', 'IELTS', 'IELTS_PREPARATION'],
    ['MEDIATED', 'ENGLISH_MEDIATED_LEARNING', 'ENGLISH_MEDIATED_LEARNING'],
  ] as const)('主目标 %s 激活 %s，规划轨道为 %s', async (primaryGoal, goalType, track) => {
    expect((await actions.runFirstUseHealthAction()).ok).toBe(true);
    await prisma.learningGoal.createMany({
      data: [
        { goalType: 'GENERAL_ENGLISH', name: '通用英语', status: 'ACTIVE', targetValue: 'B2' },
        { goalType: 'IELTS', name: '雅思', status: 'ACTIVE', targetValue: '6.5' },
        { goalType: 'ENGLISH_MEDIATED_LEARNING', name: '媒介学习', status: 'ACTIVE' },
      ],
    });
    const saved = await actions.saveFirstUseGoalAction({ goals: [primaryGoal], examType: primaryGoal === 'IELTS' ? 'ACADEMIC' : 'UNCERTAIN' });
    expect(saved.ok, saved.ok ? undefined : saved.error).toBe(true);
    const profile = await prisma.learnerProfile.findUniqueOrThrow({ where: { id: 'default' } });
    expect(JSON.parse(profile.backgroundJson!)).toMatchObject({ primaryGoal });
    expect(JSON.parse(profile.goalsJson!)).toEqual([primaryGoal]);
    expect(await prisma.learningGoal.findMany({ where: { status: 'ACTIVE' }, select: { goalType: true } })).toEqual([{ goalType }]);
    expect(await resolveActivePlanningGoal()).toMatchObject({ goalType, track });
  });

  it.each(['GOAL', 'BUDGET', 'PRIVACY'] as const)('%s 写入后 CAS 冲突时回滚全部副作用', async (step) => {
    expect((await actions.runFirstUseHealthAction()).ok).toBe(true);
    if (step !== 'GOAL') {
      expect((await actions.saveFirstUseGoalAction({ goals: ['IELTS'], examType: 'ACADEMIC' })).ok).toBe(true);
    }
    if (step === 'PRIVACY') {
      expect((await actions.saveFirstUseBudgetAction({
        defaultDailyMinutes: 45,
        weekdayProfiles: [30, 45, 45, 45, 45, 60, 0],
        weeklyMinutes: 270,
      })).ok).toBe(true);
    }
    const capture = async () => ({
      state: await prisma.firstUseState.findUnique({ where: { id: 1 } }),
      profiles: await prisma.learnerProfile.findMany(),
      goals: await prisma.learningGoal.findMany({ orderBy: { id: 'asc' } }),
      settings: await prisma.plannerSettings.findMany(),
      weeklyTargets: await prisma.weeklyTarget.findMany({ orderBy: { id: 'asc' } }),
    });
    const before = await capture();
    const nextStep = step === 'GOAL' ? 'BUDGET' : step === 'BUDGET' ? 'PRIVACY' : 'DIAGNOSTIC';
    const triggerName = `first_use_cas_${step.toLowerCase()}`;
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${triggerName} BEFORE UPDATE OF currentStep ON "FirstUseState"
       WHEN OLD.currentStep = '${step}' AND NEW.currentStep = '${nextStep}'
       BEGIN DELETE FROM "FirstUseState" WHERE id = OLD.id; END`,
    );
    try {
      const result = step === 'GOAL'
        ? await actions.saveFirstUseGoalAction({ goals: ['GENERAL'], examType: 'GENERAL' })
        : step === 'BUDGET'
          ? await actions.saveFirstUseBudgetAction({
              defaultDailyMinutes: 90,
              weekdayProfiles: [90, 90, 90, 90, 90, 90, 0],
              weeklyMinutes: 540,
            })
          : await actions.saveFirstUsePrivacyAction({
              privacyNoticeAccepted: true,
              recordingConsent: true,
              externalAiConsent: true,
            });
      expect(result).toMatchObject({ ok: false, code: 'CONFLICT', error: expect.stringContaining('向导进度已变化') });
      expect(await capture()).toEqual(before);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER ${triggerName}`);
    }
  });

  it('服务端拒绝跳步、伪造完成状态与无效表单输入', async () => {
    expect(await getFirstUseState(prisma)).toMatchObject({ status: 'NOT_STARTED', currentStep: 'HEALTH' });
    expect((await actions.saveFirstUseGoalAction({ goals: ['IELTS'], examType: 'ACADEMIC' })).ok).toBe(false);
    expect((await actions.completeFirstUseAction({ planPreviewAcknowledged: true })).ok).toBe(false);
    expect(saveFirstUseGoalSchema.safeParse({ goals: [], examType: 'OTHER' }).success).toBe(false);
    expect(saveFirstUseGoalSchema.safeParse({ goals: ['GENERAL', 'IELTS'], examType: 'ACADEMIC' }).success).toBe(false);
    expect(saveFirstUseBudgetSchema.safeParse({
      defaultDailyMinutes: 45,
      weekdayProfiles: [30, 45, 45, 45, 45, 60, 0],
      weeklyMinutes: 999,
    }).success).toBe(false);
    expect(saveFirstUsePrivacySchema.safeParse({
      privacyNoticeAccepted: false,
      recordingConsent: false,
      externalAiConsent: false,
    }).success).toBe(false);
    expect(await prisma.firstUseState.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({
      status: 'NOT_STARTED',
      currentStep: 'HEALTH',
      completedAt: null,
    });
    await prisma.firstUseState.update({ where: { id: 1 }, data: { status: 'IN_PROGRESS', currentStep: 'PLAN' } });
    expect((await getFirstUseContext(prisma)).state.currentStep).toBe('DIAGNOSTIC');
  });

  it('健康检查覆盖五项且只保存脱敏结果，然后串联目标、预算、隐私与既有诊断', async () => {
    process.env.AI_PROVIDER_API_KEY = 'first-use-secret-key';
    process.env.AI_PROVIDER_BASE_URL = 'https://secret.example.invalid/v1';
    await prisma.userProfile.create({ data: { id: 1, timezone: 'Not/A_Timezone' } });
    try {
      await advanceToDiagnostic();
      const state = await getFirstUseState(prisma);
      expect(state.currentStep).toBe('DIAGNOSTIC');
      expect(state.health?.checks.map((check) => check.code)).toEqual([
        'DATABASE', 'STORAGE', 'TIMEZONE', 'AI_PROVIDER', 'BACKUP',
      ]);
      const storedHealth = await prisma.firstUseState.findUniqueOrThrow({ where: { id: 1 } });
      expect(storedHealth.healthJson).not.toContain('first-use-secret-key');
      expect(storedHealth.healthJson).not.toContain('secret.example.invalid');
      expect(storedHealth.healthJson).not.toContain(runtimeDirectory);
      expect(state.health?.checks.find((check) => check.code === 'TIMEZONE')).toMatchObject({
        status: 'WARN',
        detail: expect.stringContaining('不是有效 IANA 时区'),
      });

      const profile = await prisma.learnerProfile.findUniqueOrThrow({ where: { id: 'default' } });
      expect(JSON.parse(profile.goalsJson!)).toEqual(['IELTS']);
      expect(JSON.parse(profile.backgroundJson!)).toMatchObject({
        examType: 'ACADEMIC',
        privacyNoticeAcceptedAt: expect.any(String),
      });
      expect(profile).toMatchObject({ recordingConsent: false, externalAiConsent: false });
      expect(await prisma.plannerSettings.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({
        defaultDailyMinutes: 45,
        weeklyTargetMinutes: 270,
        isUserConfirmed: true,
      });
      expect(await prisma.weeklyTarget.count({ where: { targetMinutes: 270, source: 'USER' } })).toBe(1);

      const started = await actions.startFirstUseDiagnosticAction();
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const session = await prisma.diagnosticSession.findUniqueOrThrow({ where: { id: started.data.sessionId } });
      expect(session.status).toBe('IN_PROGRESS');
      const snapshot = JSON.parse(session.goalSnapshotJson!);
      expect(snapshot).toMatchObject({ goals: ['IELTS'] });
      expect(snapshot.background).toMatchObject({
        examType: 'ACADEMIC',
        weeklyMinutes: 270,
        recordingConsent: false,
        externalAiConsent: false,
      });
      const repeated = await actions.startFirstUseDiagnosticAction();
      expect(repeated).toEqual(started);
      expect(await prisma.diagnosticSession.count()).toBe(1);
      expect((await getFirstUseState(prisma)).currentStep).toBe('DIAGNOSTIC');
    } finally {
      if (previousAiKey === undefined) delete process.env.AI_PROVIDER_API_KEY;
      else process.env.AI_PROVIDER_API_KEY = previousAiKey;
      if (previousAiBaseUrl === undefined) delete process.env.AI_PROVIDER_BASE_URL;
      else process.env.AI_PROVIDER_BASE_URL = previousAiBaseUrl;
    }
  });

  it.each(['ACADEMIC', 'GENERAL', 'UNCERTAIN'] as const)('支持考试类型 %s，不因未决定而跳过诊断', async (examType) => {
    await advanceToDiagnostic();
    await prisma.firstUseState.update({ where: { id: 1 }, data: { currentStep: 'GOAL', status: 'IN_PROGRESS' } });
    const saved = await actions.saveFirstUseGoalAction({ goals: ['IELTS'], examType });
    expect(saved.ok).toBe(true);
    const profile = await prisma.learnerProfile.findUniqueOrThrow({ where: { id: 'default' } });
    expect(JSON.parse(profile.backgroundJson!)).toMatchObject({ examType });
  });

  it('暂定报告必须补测；FINAL 报告经用户确认后才进入计划预览', async () => {
    await prisma.firstUseState.create({ data: { id: 1, status: 'IN_PROGRESS', currentStep: 'REPORT' } });
    const provisional = await createDiagnosticBaselineFixture(prisma, { status: 'PROVISIONAL', missingSkill: 'WRITING' });
    let context = await getFirstUseContext(prisma);
    expect(context.state.currentStep).toBe('REPORT');
    expect(context.gate.status).toBe('NEEDS_MORE_EVIDENCE');
    expect((await diagnosticActions.confirmDiagnosticBaselineAction({ reportId: provisional.reportId })).ok).toBe(false);
    expect((await actions.completeFirstUseAction({ planPreviewAcknowledged: true })).ok).toBe(false);

    await prisma.placementReport.delete({ where: { id: provisional.reportId } });
    await prisma.diagnosticSession.delete({ where: { id: provisional.sessionId } });
    const final = await createDiagnosticBaselineFixture(prisma);
    await prisma.firstUseState.update({ where: { id: 1 }, data: { currentStep: 'DIAGNOSTIC' } });
    context = await getFirstUseContext(prisma);
    expect(context.state.currentStep).toBe('REPORT');
    context = await getFirstUseContext(prisma);
    expect(context.state.currentStep).toBe('BASELINE');
    expect(context.gate.status).toBe('REPORT_READY');
    expect((await actions.completeFirstUseAction({ planPreviewAcknowledged: true })).ok).toBe(false);

    const confirmed = await diagnosticActions.confirmDiagnosticBaselineAction({ reportId: final.reportId });
    expect(confirmed.ok).toBe(true);
    context = await getFirstUseContext(prisma);
    expect(context.state.currentStep).toBe('PLAN');
    expect(context.gate.status).toBe('ACTIVE_BASELINE');
    expect((await actions.completeFirstUseAction({ planPreviewAcknowledged: true })).ok).toBe(false);

    const proposal = await prisma.planProposal.create({
      data: {
        reportId: final.reportId,
        status: 'DRAFT',
        horizonDays: 7,
        tasksJson: JSON.stringify([{ window: '7D', tasks: [{ title: '候选任务' }] }]),
        budgetJson: JSON.stringify({ weeklyMinutes: 270 }),
      },
    });
    const tasksBefore = await prisma.planTask.count();
    const enteredPlanner = await actions.completeFirstUseAction({ planPreviewAcknowledged: true });
    expect(enteredPlanner.ok).toBe(true);
    if (!enteredPlanner.ok) return;
    expect(enteredPlanner.data).toEqual({
      proposalId: proposal.id,
      plannerUrl: `/planner/build?horizon=7&proposal=${encodeURIComponent(proposal.id)}`,
    });
    expect(await getFirstUseState(prisma)).toMatchObject({ status: 'IN_PROGRESS', currentStep: 'PLAN', completedAt: null });
    expect(await prisma.planProposal.findUniqueOrThrow({ where: { id: proposal.id } })).toMatchObject({
      status: 'DRAFT',
      activatedAt: null,
    });
    expect(await prisma.planTask.count()).toBe(tasksBefore);
    expect(await getDiagnosticGate(prisma)).toMatchObject({ status: 'ACTIVE_BASELINE', baselineReportId: final.reportId });
    const premature = await prisma.$transaction((tx) => completeFirstUseAfterPlanConfirmation(tx, proposal.id));
    expect(premature).toMatchObject({ ok: false, code: 'PRECONDITION' });
    expect(await getFirstUseState(prisma)).toMatchObject({ status: 'IN_PROGRESS', currentStep: 'PLAN' });

    await prisma.planProposal.update({ where: { id: proposal.id }, data: { status: 'ACTIVE', activatedAt: new Date() } });
    const completedAfterActivation = await actions.completeFirstUseAction({ planPreviewAcknowledged: true });
    expect(completedAfterActivation.ok).toBe(true);
    expect(await getFirstUseState(prisma)).toMatchObject({ status: 'COMPLETED', currentStep: 'COMPLETED' });
    expect((await actions.completeFirstUseAction({ planPreviewAcknowledged: true })).ok).toBe(true);
    expect((await actions.saveFirstUseGoalAction({ goals: ['GENERAL'], examType: 'GENERAL' })).ok).toBe(false);
  });

  it('多轮补测按完整祖先证据链校验，并可确认最终基线', async () => {
    const base = await createDiagnosticBaselineFixture(prisma);
    const baseSession = await prisma.diagnosticSession.findUniqueOrThrow({ where: { id: base.sessionId } });
    const baseReport = await prisma.placementReport.findUniqueOrThrow({ where: { id: base.reportId } });
    const sourceEvidenceIds = (await prisma.diagnosticAttempt.findMany({
      where: { sessionId: base.sessionId }, select: { evidenceId: true },
    })).map((attempt) => attempt.evidenceId).filter((id): id is string => Boolean(id));

    const secondSession = await prisma.diagnosticSession.create({ data: {
      status: 'COMPLETED', completedAt: new Date(), blueprintId: baseSession.blueprintId,
      planJson: JSON.stringify({ sourceReportId: base.reportId, sourceEvidenceIds }),
    } });
    const secondReport = await prisma.placementReport.create({ data: {
      sessionId: secondSession.id, status: 'FINAL', summary: 'second retest', confidence: 'MEDIUM', coverageJson: baseReport.coverageJson,
    } });
    const thirdSession = await prisma.diagnosticSession.create({ data: {
      status: 'COMPLETED', completedAt: new Date(), blueprintId: baseSession.blueprintId,
      planJson: JSON.stringify({ sourceReportId: secondReport.id, sourceEvidenceIds }),
    } });
    const thirdReport = await prisma.placementReport.create({ data: {
      sessionId: thirdSession.id, status: 'FINAL', summary: 'third retest', confidence: 'MEDIUM', coverageJson: baseReport.coverageJson,
    } });

    const confirmed = await diagnosticActions.confirmDiagnosticBaselineAction({ reportId: thirdReport.id });
    expect(confirmed.ok).toBe(true);
    expect(await prisma.placementReport.findUniqueOrThrow({ where: { id: thirdReport.id } })).toMatchObject({ status: 'ACTIVE_BASELINE' });
    expect(await getDiagnosticGate(prisma)).toMatchObject({ status: 'ACTIVE_BASELINE', baselineReportId: thirdReport.id });
  });
});
