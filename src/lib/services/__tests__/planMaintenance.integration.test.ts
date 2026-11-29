import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import { createDiagnosticBaselineFixture } from '@/lib/__tests__/helpers/diagnosticBaseline';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const { prisma, cleanup } = await createTestDb();
const { moveTaskToDateAction } = await import('@/lib/actions/task');
const { reorderPlanTasksAction, deletePlanTaskAction } = await import('@/lib/actions/plan');
const { closeRunningSessionInTransaction } = await import('@/lib/services/timerService');
const { isPlanMaintenanceConflictError } = await import('@/lib/services/planWrite');

const SOURCE = '2026-11-29';
const TARGET = '2026-11-30';
const STAGE_ID = 'stage-maintenance';
let reportId = '';

beforeAll(async () => {
  const baseline = await createDiagnosticBaselineFixture(prisma, { active: true });
  reportId = baseline.reportId;
  await prisma.stage.create({
    data: { id: STAGE_ID, code: 'S0_PREP', nameZh: '维护测试阶段', estDaysMin: 30, status: 'ACTIVE' },
  });
});

beforeEach(async () => {
  await prisma.planVersion.deleteMany({});
  await prisma.planTask.deleteMany({});
  await prisma.dailyBudget.deleteMany({});
  await prisma.placementReport.update({ where: { id: reportId }, data: { status: 'ACTIVE_BASELINE' } });
  await prisma.dailyBudget.createMany({ data: [
    { date: SOURCE, plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
    { date: TARGET, plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
  ] });
});

afterAll(async () => {
  await prisma.$disconnect();
  cleanup();
});

async function task(id: string, overrides: Record<string, unknown> = {}) {
  return prisma.planTask.create({ data: {
    id, stageId: STAGE_ID, planDate: SOURCE, module: 'VOCAB_REVIEW', skill: 'VOCAB',
    plannedMinutes: 20, actualMinutes: 0, sortOrder: 0, status: 'TODO', planVersion: 1,
    ...overrides,
  } });
}

describe('旧计划维护入口统一门禁', () => {
  it('无有效基线时顺延、拖拽和删除均零写入，运行中的计时器不变', async () => {
    const running = await task('task-no-gate', {
      timerStatus: 'RUNNING', timerStartedAt: new Date(Date.now() - 120_000), timerVersion: 3,
    });
    await prisma.placementReport.update({ where: { id: reportId }, data: { status: 'SUPERSEDED' } });

    const moved = await moveTaskToDateAction({ taskId: running.id, targetDate: TARGET });
    const reordered = await reorderPlanTasksAction({ planDate: SOURCE, orderedIds: [running.id] });
    const deleted = await deletePlanTaskAction({ taskId: running.id });
    for (const result of [moved, reordered, deleted]) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('PRECONDITION');
        expect(result.error).toContain('基线');
      }
    }
    expect(await prisma.planVersion.count()).toBe(0);
    expect(await prisma.studySession.count()).toBe(0);
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: running.id } })).toMatchObject({
      planDate: SOURCE, timerStatus: 'RUNNING', timerVersion: 3, movedCount: 0,
    });
  });

  it('目标日预算不足时顺延整笔回滚，包括计时收尾', async () => {
    const running = await task('task-budget', {
      plannedMinutes: 40, timerStatus: 'RUNNING', timerStartedAt: new Date(Date.now() - 300_000), timerVersion: 1,
    });
    await prisma.dailyBudget.update({ where: { date: TARGET }, data: { plannedAvailableMinutes: 30 } });

    const result = await moveTaskToDateAction({ taskId: running.id, targetDate: TARGET });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('PRECONDITION');
    expect(await prisma.planVersion.count()).toBe(0);
    expect(await prisma.studySession.count()).toBe(0);
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: running.id } })).toMatchObject({
      planDate: SOURCE, timerStatus: 'RUNNING', timerVersion: 1, actualMinutes: 0, movedCount: 0,
    });
  });

  it('顺延按实际净分钟释放源日、按计划占用目标日，并审计两天版本', async () => {
    const moved = await task('task-move', { status: 'DONE', plannedMinutes: 40, actualMinutes: 20 });
    const session = await prisma.studySession.create({ data: {
      taskId: moved.id, startedAt: new Date('2026-11-29T02:00:00Z'), endedAt: new Date('2026-11-29T02:20:00Z'),
      activeMinutes: 20, idleMinutes: 0, sessionDate: SOURCE, anomalyFlag: false, terminatedReason: 'COMPLETED',
    } });
    await prisma.studySessionDaySplit.create({ data: { sessionId: session.id, date: SOURCE, minutes: 20 } });
    await task('task-source-other', { plannedMinutes: 10, sortOrder: 1 });
    await task('task-target-other', { planDate: TARGET, plannedMinutes: 5 });

    const result = await moveTaskToDateAction({ taskId: moved.id, targetDate: TARGET });
    expect(result.ok).toBe(true);
    const updated = await prisma.planTask.findUniqueOrThrow({ where: { id: moved.id } });
    expect(updated).toMatchObject({ planDate: TARGET, status: 'TODO', movedCount: 1, planVersion: 2 });
    const versions = await prisma.planVersion.findMany({ orderBy: { planDate: 'asc' } });
    expect(versions.map((row) => row.planDate)).toEqual([SOURCE, TARGET]);
    expect(versions.every((row) => row.changeSource === 'MANUAL_ADJUST')).toBe(true);
    expect(JSON.parse(versions[0].beforeSnapshot!)).toMatchObject({
      taskIds: [moved.id, 'task-source-other'], totalMinutes: 30,
    });
    expect(JSON.parse(versions[0].afterSnapshot!)).toMatchObject({
      taskIds: ['task-source-other'], totalMinutes: 10,
    });
    expect(JSON.parse(versions[1].beforeSnapshot!)).toMatchObject({
      taskIds: ['task-target-other'], totalMinutes: 5,
    });
    expect(JSON.parse(versions[1].afterSnapshot!)).toMatchObject({
      taskIds: ['task-target-other', moved.id], totalMinutes: 45,
    });

    const repeated = await moveTaskToDateAction({ taskId: moved.id, targetDate: TARGET });
    expect(repeated.ok).toBe(true);
    expect(await prisma.planVersion.count()).toBe(2);
  });

  it('拖拽校验当日全集，允许合法顺序往返并同步任务版本', async () => {
    const first = await task('task-order-a', { sortOrder: 0 });
    const second = await task('task-order-b', { sortOrder: 1 });
    const input = { planDate: SOURCE, orderedIds: [second.id, first.id] };
    expect((await reorderPlanTasksAction(input)).ok).toBe(true);
    expect((await reorderPlanTasksAction(input)).ok).toBe(true);
    const firstVersion = await prisma.planVersion.findFirstOrThrow({ orderBy: { version: 'asc' } });
    expect(JSON.parse(firstVersion.beforeSnapshot!)).toMatchObject({ taskIds: [first.id, second.id] });
    expect(JSON.parse(firstVersion.afterSnapshot!)).toMatchObject({ taskIds: [second.id, first.id] });
    const rows = await prisma.planTask.findMany({ orderBy: { sortOrder: 'asc' } });
    expect(rows.map((row) => row.id)).toEqual([second.id, first.id]);
    expect(rows.every((row) => row.planVersion === firstVersion.version)).toBe(true);

    expect((await reorderPlanTasksAction({
      planDate: SOURCE, orderedIds: [first.id, second.id],
    })).ok).toBe(true);
    expect(await prisma.planVersion.count()).toBe(2);

    const incomplete = await reorderPlanTasksAction({ planDate: SOURCE, orderedIds: [second.id] });
    expect(incomplete).toMatchObject({ ok: false, code: 'PRECONDITION' });
    expect(await prisma.planVersion.count()).toBe(2);
    expect((await prisma.planTask.findMany({ orderBy: { sortOrder: 'asc' } })).map((row) => row.id))
      .toEqual([first.id, second.id]);
  });

  it('计时收尾返回的累计秒数与数据库一致', async () => {
    const startedAt = new Date('2026-11-29T02:00:00.000Z');
    const running = await task('task-timer-state', {
      timerStatus: 'RUNNING', timerStartedAt: startedAt, timerLastActiveAt: startedAt,
      timerAccumulatedSeconds: 37, timerVersion: 2,
    });
    const result = await prisma.$transaction((tx) => closeRunningSessionInTransaction(
      tx, running.id, 2, 'PAUSED', 'Asia/Singapore', new Date(startedAt.getTime() + 125_000),
    ));
    expect(result).toMatchObject({
      ok: true,
      state: {
        timerStatus: 'PAUSED', timerStartedAt: null,
        timerAccumulatedSeconds: 162, timerVersion: 3,
      },
      elapsedSeconds: 125,
    });
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: running.id } })).toMatchObject({
      timerStatus: 'PAUSED', timerAccumulatedSeconds: 162, timerVersion: 3,
    });
  });

  it('删除保留变更前快照，重复删除请求幂等', async () => {
    const removable = await task('task-delete');
    expect((await deletePlanTaskAction({ taskId: removable.id })).ok).toBe(true);
    const version = await prisma.planVersion.findFirstOrThrow();
    expect(version).toMatchObject({ changeSource: 'MANUAL_ADJUST' });
    expect(JSON.parse(version.beforeSnapshot!)).toMatchObject({
      taskIds: [removable.id], totalMinutes: 20,
    });
    expect(JSON.parse(version.afterSnapshot!)).toMatchObject({ taskIds: [], totalMinutes: 0 });
    expect((await deletePlanTaskAction({ taskId: removable.id })).ok).toBe(true);
    expect(await prisma.planVersion.count()).toBe(1);

    const protectedTask = await task('task-protected');
    await prisma.studySession.create({ data: {
      taskId: protectedTask.id, startedAt: new Date(), endedAt: new Date(), activeMinutes: 5,
      idleMinutes: 0, sessionDate: SOURCE, anomalyFlag: false, terminatedReason: 'COMPLETED',
    } });
    const result = await deletePlanTaskAction({ taskId: protectedTask.id });
    expect(result).toMatchObject({ ok: false, code: 'PRECONDITION' });
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: protectedTask.id } })).not.toBeNull();
  });

  it('将 Prisma 唯一约束和事务冲突码识别为可重试冲突', () => {
    expect(isPlanMaintenanceConflictError({ code: 'P2002' })).toBe(true);
    expect(isPlanMaintenanceConflictError({ code: 'P2028' })).toBe(true);
    expect(isPlanMaintenanceConflictError({ code: 'P1001' })).toBe(false);
  });
});
