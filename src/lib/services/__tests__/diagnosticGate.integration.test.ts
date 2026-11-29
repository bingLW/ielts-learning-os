import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import { createDiagnosticBaselineFixture } from '@/lib/__tests__/helpers/diagnosticBaseline';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const { prisma, cleanup } = await createTestDb();
const { getDiagnosticGate, assertDiagnosticGate, confirmDiagnosticBaseline } = await import('@/lib/services/diagnosticGate');
const { appendTaskBatchInTransaction, DiagnosticGateError } = await import('@/lib/services/planWrite');
const { confirmTaskProposalAction } = await import('@/lib/actions/materialPack');
const { addRetestToPlanAction } = await import('@/lib/actions/retest');
const { businessToday } = await import('@/lib/businessTime');

afterAll(async () => {
  await prisma.$disconnect();
  cleanup();
});

async function clearDiagnostics() {
  await prisma.placementReport.deleteMany({});
  await prisma.diagnosticSession.deleteMany({});
  await prisma.diagnosticItem.deleteMany({});
}

async function createPlanEntryFixture() {
  const suffix = randomBytes(8).toString('hex');
  const today = await businessToday();
  await prisma.stage.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'COMPLETED' } });
  await prisma.stage.create({
    data: { code: `GATE-${suffix}`, nameZh: '无基线计划入口测试', estDaysMin: 7, status: 'ACTIVE' },
  });
  await prisma.dailyBudget.upsert({
    where: { date: today },
    create: { date: today, plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
    update: { plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
  });
  const material = await prisma.learningMaterial.create({
    data: {
      id: `cm${suffix}`, title: `gate-${suffix}`, format: 'PASTED_TEXT', sourceType: 'user_upload',
      language: 'en', contentHash: `gate-hash-${suffix}`, status: 'ready', charCount: 4, wordCount: 1,
    },
  });
  const evidence = await prisma.evidenceRecord.create({
    data: { id: `gate-evidence-${suffix}`, skill: 'READING', evidenceType: 'BASELINE', outputText: '门禁测试证据' },
  });
  const proposal = await prisma.taskProposal.create({
    data: {
      materialId: material.id, baseDate: today, budgetMinutes: 60, totalMinutes: 15, status: 'draft',
      items: {
        create: {
          module: 'READING', targetSkill: 'READING', title: '无基线材料任务',
          suggestedMinutes: 15, finalMinutes: 15, suggestedDate: today, finalDate: today,
          granularity: 15, selected: true, planTaskId: null,
        },
      },
    },
    include: { items: true },
  });
  const schedule = await prisma.retestSchedule.create({
    data: {
      parentEvidenceId: evidence.id, retestType: 'IMMEDIATE', dueDate: today,
      status: 'PENDING', estMinutes: 15, idempotencyKey: `gate-retest-${suffix}`, planTaskId: null,
    },
  });
  return { proposal, item: proposal.items[0]!, schedule };
}

async function expectNoPlanWrites(action: () => Promise<unknown>) {
  const tasksBefore = await prisma.planTask.count();
  const versionsBefore = await prisma.planVersion.count();
  const result = await action();
  expect(result).toMatchObject({
    ok: false,
    code: 'PRECONDITION',
    error: expect.stringContaining('尚未完成基线诊断'),
  });
  expect(await prisma.planTask.count()).toBe(tasksBefore);
  expect(await prisma.planVersion.count()).toBe(versionsBefore);
}

describe('v2.7.2 统一诊断门禁', () => {
  it('未诊断与进行中都阻断正式计划，状态保持 Unknown', async () => {
    await clearDiagnostics();
    expect(await getDiagnosticGate(prisma)).toMatchObject({ status: 'NOT_STARTED', canGenerateFormalPlan: false });
    await prisma.diagnosticSession.create({ data: { status: 'PAUSED' } });
    expect(await getDiagnosticGate(prisma)).toMatchObject({ status: 'IN_PROGRESS', canGenerateFormalPlan: false });
    expect((await assertDiagnosticGate(prisma)).ok).toBe(false);
  });

  it('FINAL 报告先进入 REPORT_READY，用户确认后才成为 ACTIVE_BASELINE', async () => {
    await clearDiagnostics();
    const fixture = await createDiagnosticBaselineFixture(prisma);
    expect(await getDiagnosticGate(prisma)).toMatchObject({ status: 'REPORT_READY', canGenerateFormalPlan: true, reportId: fixture.reportId });
    expect((await assertDiagnosticGate(prisma)).ok).toBe(false);

    const confirmed = await confirmDiagnosticBaseline(prisma, fixture.reportId);
    expect(confirmed.ok).toBe(true);
    expect(await getDiagnosticGate(prisma)).toMatchObject({ status: 'ACTIVE_BASELINE', canGenerateFormalPlan: true, baselineReportId: fixture.reportId });
    expect((await assertDiagnosticGate(prisma, fixture.reportId)).ok).toBe(true);
    expect((await confirmDiagnosticBaseline(prisma, fixture.reportId)).ok).toBe(false);
  });

  it('缺测技能不会被判为 Pre-A1，也不能确认基线', async () => {
    await clearDiagnostics();
    const fixture = await createDiagnosticBaselineFixture(prisma, { status: 'PROVISIONAL', missingSkill: 'WRITING' });
    const gate = await getDiagnosticGate(prisma);
    expect(gate).toMatchObject({ status: 'NEEDS_MORE_EVIDENCE', canGenerateFormalPlan: false, missingSkills: ['WRITING'] });
    expect((await confirmDiagnosticBaseline(prisma, fixture.reportId)).ok).toBe(false);
    const snapshot = await prisma.skillProfileSnapshot.findFirstOrThrow({ where: { sessionId: fixture.sessionId, skill: 'WRITING' } });
    expect(snapshot.estimatedLevel).toBeNull();
  });

  it.each(['report', 'snapshot'] as const)('%s 覆盖率为未知时阻断基线确认', async (source) => {
    await clearDiagnostics();
    const fixture = await createDiagnosticBaselineFixture(prisma);
    if (source === 'report') {
      const report = await prisma.placementReport.findUniqueOrThrow({ where: { id: fixture.reportId } });
      if (!report.coverageJson) throw new Error('基线夹具缺少报告覆盖率');
      const coverage = JSON.parse(report.coverageJson) as Array<{ skill: string; coverageRatio: number | null }>;
      await prisma.placementReport.update({
        where: { id: fixture.reportId },
        data: { coverageJson: JSON.stringify(coverage.map((row) => row.skill === 'READING' ? { ...row, coverageRatio: null } : row)) },
      });
    } else {
      const snapshot = await prisma.skillProfileSnapshot.findFirstOrThrow({ where: { sessionId: fixture.sessionId, skill: 'READING' } });
      if (!snapshot.coverageJson) throw new Error('基线夹具缺少快照覆盖率');
      const coverage = JSON.parse(snapshot.coverageJson) as { ratio: number | null; subskills: string[]; expectedSubskills: string[] };
      await prisma.skillProfileSnapshot.update({
        where: { id: snapshot.id },
        data: { coverageJson: JSON.stringify({ ...coverage, ratio: null }) },
      });
    }
    const gate = await getDiagnosticGate(prisma);
    expect(gate).toMatchObject({ status: 'NEEDS_MORE_EVIDENCE', canGenerateFormalPlan: false });
    expect(gate.missingSkills).toContain('READING');
    expect((await confirmDiagnosticBaseline(prisma, fixture.reportId)).ok).toBe(false);
    expect(await prisma.placementReport.findUniqueOrThrow({ where: { id: fixture.reportId } })).toMatchObject({ status: 'FINAL', confirmedAt: null });
  });

  it.each(['technical', 'condition'] as const)('%s 无效诊断证据不计入覆盖率并阻断确认', async (source) => {
    await clearDiagnostics();
    const fixture = await createDiagnosticBaselineFixture(prisma);
    const attempt = await prisma.diagnosticAttempt.findFirstOrThrow({
      where: { sessionId: fixture.sessionId, item: { skill: 'READING' }, status: 'SCORED' },
    });
    if (!attempt.evidenceId) throw new Error('阅读基线夹具缺少证据');
    if (source === 'technical') {
      await prisma.diagnosticAttempt.update({
        where: { id: attempt.id },
        data: { technicalStatusJson: JSON.stringify({ technicalFailed: true, reason: '评测链路损坏' }) },
      });
    } else {
      const evidence = await prisma.evidenceRecord.findUniqueOrThrow({ where: { id: attempt.evidenceId } });
      await prisma.evidenceRecord.update({
        where: { id: evidence.id },
        data: { conditionJson: JSON.stringify({ invalid: true }) },
      });
    }
    const gate = await getDiagnosticGate(prisma);
    expect(gate).toMatchObject({ status: 'NEEDS_MORE_EVIDENCE', canGenerateFormalPlan: false });
    expect(gate.missingSkills).toContain('READING');
    expect((await confirmDiagnosticBaseline(prisma, fixture.reportId)).ok).toBe(false);
  });

  it.each(['dimension', 'reference', 'identity', 'future'] as const)('%s 异常阻断基线确认', async (source) => {
    await clearDiagnostics();
    const fixture = await createDiagnosticBaselineFixture(prisma);
    const attempt = await prisma.diagnosticAttempt.findFirstOrThrow({
      where: { sessionId: fixture.sessionId, item: { skill: 'READING' }, status: 'SCORED' },
      include: { assessment: true, evidence: true },
    });
    if (!attempt.assessment || !attempt.evidence || !attempt.evidenceId) throw new Error('阅读基线夹具缺少评估或证据');
    if (source === 'dimension') {
      await prisma.assessmentResult.update({ where: { id: attempt.assessment.id }, data: { dimensionJson: '{}' } });
    } else if (source === 'reference') {
      await prisma.assessmentResult.update({
        where: { id: attempt.assessment.id },
        data: { evidenceRefsJson: JSON.stringify(['fake', `item:${attempt.itemId}`, `attempt:${attempt.id}`, `evidence:${attempt.evidenceId}`]) },
      });
    } else if (source === 'identity') {
      await prisma.evidenceRecord.update({
        where: { id: attempt.evidence.id },
        data: { conditionJson: JSON.stringify({ sessionId: fixture.sessionId, itemId: 'other-item', attemptId: attempt.id }) },
      });
    } else {
      const report = await prisma.placementReport.findUniqueOrThrow({ where: { id: fixture.reportId } });
      await prisma.evidenceRecord.update({
        where: { id: attempt.evidence.id },
        data: { createdAt: new Date(report.createdAt.getTime() + 60_000) },
      });
    }
    const gate = await getDiagnosticGate(prisma);
    expect(gate).toMatchObject({ status: 'NEEDS_MORE_EVIDENCE', canGenerateFormalPlan: false });
    expect((await confirmDiagnosticBaseline(prisma, fixture.reportId)).ok).toBe(false);
    expect(await prisma.placementReport.findUniqueOrThrow({ where: { id: fixture.reportId } })).toMatchObject({ status: 'FINAL', confirmedAt: null });
  });

  it('快照证据数与真实有效证据不一致时阻断，不用报告自述值放行', async () => {
    await clearDiagnostics();
    const fixture = await createDiagnosticBaselineFixture(prisma);
    await prisma.skillProfileSnapshot.updateMany({ where: { sessionId: fixture.sessionId, skill: 'READING' }, data: { evidenceCount: 99 } });
    const gate = await getDiagnosticGate(prisma);
    expect(gate.status).toBe('NEEDS_MORE_EVIDENCE');
    expect(gate.missingSkills).toContain('READING');
  });

  it('新基线确认后旧报告追加为 SUPERSEDED，旧草案不能继续生成正式计划', async () => {
    await clearDiagnostics();
    const first = await createDiagnosticBaselineFixture(prisma);
    expect((await confirmDiagnosticBaseline(prisma, first.reportId)).ok).toBe(true);
    const second = await createDiagnosticBaselineFixture(prisma);
    expect((await confirmDiagnosticBaseline(prisma, second.reportId)).ok).toBe(true);
    expect((await assertDiagnosticGate(prisma, first.reportId)).ok).toBe(false);
    expect(await prisma.placementReport.findUniqueOrThrow({ where: { id: first.reportId } })).toMatchObject({
      status: 'SUPERSEDED',
      supersededById: second.reportId,
    });
    expect(await getDiagnosticGate(prisma)).toMatchObject({ status: 'ACTIVE_BASELINE', baselineReportId: second.reportId });
  });

  it('补测报告合并源轮证据；源报告未确认替换前旧基线保持有效', async () => {
    await clearDiagnostics();
    const source = await createDiagnosticBaselineFixture(prisma);
    expect((await confirmDiagnosticBaseline(prisma, source.reportId)).ok).toBe(true);
    const retest = await createDiagnosticBaselineFixture(prisma);
    const sourceSession = await prisma.diagnosticSession.findUniqueOrThrow({ where: { id: source.sessionId } });
    const sourceEvidenceIds = (await prisma.diagnosticAttempt.findMany({
      where: { sessionId: source.sessionId },
      select: { evidenceId: true },
    })).map((attempt) => attempt.evidenceId).filter((id): id is string => Boolean(id));
    await prisma.diagnosticItem.updateMany({
      where: { attempts: { some: { sessionId: retest.sessionId } } },
      data: { blueprintId: sourceSession.blueprintId! },
    });
    await prisma.diagnosticSession.update({
      where: { id: retest.sessionId },
      data: {
        blueprintId: sourceSession.blueprintId,
        planJson: JSON.stringify({ sourceReportId: source.reportId, sourceEvidenceIds }),
      },
    });
    await prisma.placementReport.update({
      where: { id: retest.reportId },
      data: { coverageJson: JSON.stringify(['LISTENING', 'READING', 'SPEAKING', 'WRITING'].map((skill) => ({
        skill, evidenceCount: 4, coverageRatio: 0.75,
      }))) },
    });
    await prisma.skillProfileSnapshot.updateMany({ where: { sessionId: retest.sessionId }, data: { evidenceCount: 4 } });

    expect(await getDiagnosticGate(prisma)).toMatchObject({
      status: 'ACTIVE_BASELINE', baselineReportId: source.reportId, canGenerateFormalPlan: true,
    });
    expect((await confirmDiagnosticBaseline(prisma, retest.reportId)).ok).toBe(true);
    expect(await getDiagnosticGate(prisma)).toMatchObject({
      status: 'ACTIVE_BASELINE', baselineReportId: retest.reportId, canGenerateFormalPlan: true,
    });
    expect(await prisma.placementReport.findUniqueOrThrow({ where: { id: source.reportId } })).toMatchObject({
      status: 'SUPERSEDED', supersededById: retest.reportId,
    });

    await prisma.diagnosticSession.update({
      where: { id: retest.sessionId },
      data: { planJson: JSON.stringify({ sourceReportId: source.reportId, sourceEvidenceIds: ['missing-evidence'] }) },
    });
    const broken = await getDiagnosticGate(prisma);
    expect(broken).toMatchObject({ status: 'NEEDS_MORE_EVIDENCE', canGenerateFormalPlan: false });
    expect(broken.issues.join('；')).toContain('补测声明的源证据缺失');
  });

  it('底层批量写入在无基线时抛门禁异常，有基线时才创建任务', async () => {
    await clearDiagnostics();
    await prisma.planTask.deleteMany({});
    await prisma.planVersion.deleteMany({});
    const stage = await prisma.stage.create({ data: { code: `GATE-${Date.now()}`, nameZh: '门禁测试', estDaysMin: 7, status: 'ACTIVE' } });
    await prisma.plannerSettings.upsert({ where: { id: 1 }, create: { id: 1, defaultDailyMinutes: 60, isUserConfirmed: true }, update: { defaultDailyMinutes: 60, isUserConfirmed: true } });
    await prisma.dailyBudget.deleteMany({ where: { date: '2026-11-28' } });
    await prisma.dailyBudget.create({ data: { date: '2026-11-28', plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' } });
    const input = [{
      stageId: stage.id,
      planDate: '2026-11-28',
      module: 'READING' as const,
      skill: 'READING' as const,
      plannedMinutes: 15,
      priority: 'P1' as const,
      sourceKind: 'MANUAL' as const,
      track: 'IELTS_PREPARATION' as const,
      primarySkill: 'READING' as const,
      origin: 'MANUAL_ADD' as const,
    }];
    await expect(prisma.$transaction((tx) => appendTaskBatchInTransaction(tx, input))).rejects.toBeInstanceOf(DiagnosticGateError);
    expect(await prisma.planTask.count()).toBe(0);

    const fixture = await createDiagnosticBaselineFixture(prisma);
    expect((await confirmDiagnosticBaseline(prisma, fixture.reportId)).ok).toBe(true);
    const written = await prisma.$transaction((tx) => appendTaskBatchInTransaction(tx, input));
    expect(written.taskIds).toHaveLength(1);
    expect(await prisma.planTask.count()).toBe(1);
  });

  it('无诊断基线时确认材料任务草案零写入，草案与条目保持不变', async () => {
    const { proposal, item } = await createPlanEntryFixture();
    await clearDiagnostics();

    await expectNoPlanWrites(() => confirmTaskProposalAction({ proposalId: proposal.id }));

    expect(await prisma.taskProposal.findUniqueOrThrow({ where: { id: proposal.id } })).toMatchObject({
      status: 'draft', totalMinutes: 15,
    });
    expect(await prisma.taskProposalItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({
      selected: true, planTaskId: null,
    });
  });

  it('无诊断基线时复测加入计划零写入，排期保持 PENDING 且未关联任务', async () => {
    const { schedule } = await createPlanEntryFixture();
    await clearDiagnostics();

    await expectNoPlanWrites(() => addRetestToPlanAction({ scheduleId: schedule.id }));

    expect(await prisma.retestSchedule.findUniqueOrThrow({ where: { id: schedule.id } })).toMatchObject({
      status: 'PENDING', planTaskId: null,
    });
  });
});
