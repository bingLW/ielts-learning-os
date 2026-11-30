import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import { toBusinessDate } from '@/lib/date';

vi.mock('@/lib/businessTime', () => ({
  getBusinessTimezone: vi.fn(async () => 'Asia/Singapore'),
}));

const testDb = await createTestDb({ connectionLimit: 4 });
const prisma = testDb.prisma;
const STAGE_ID = 'stage-timer-v273';
let stopBarrier: { wait: Promise<void>; release: () => void; arrivals: number } | null = null;
const servicePrisma = new Proxy(prisma, {
  get(target, property, receiver) {
    if (property === '$transaction') {
      return async (...args: unknown[]) => {
        if (stopBarrier) {
          stopBarrier.arrivals += 1;
          if (stopBarrier.arrivals === 2) stopBarrier.release();
          await stopBarrier.wait;
        }
        return (target.$transaction as unknown as (...input: unknown[]) => unknown)(...args);
      };
    }
    const value = Reflect.get(target, property, receiver);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
(globalThis as unknown as { prisma?: unknown }).prisma = servicePrisma;
const { startTimer, touchTimer, closeRunningSession, closeRunningSessionInTransaction } =
  await import('@/lib/services/timerService');

beforeAll(async () => {
  await prisma.stage.create({
    data: { id: STAGE_ID, code: 'S0_PREP', nameZh: '计时测试阶段', estDaysMin: 30, status: 'ACTIVE' },
  });
});

beforeEach(async () => {
  await prisma.studySession.deleteMany({});
  await prisma.planTask.deleteMany({});
});

afterAll(async () => {
  await testDb.prisma.$disconnect();
  testDb.cleanup();
});

async function createTask(id: string, plannedMinutes = 20) {
  return prisma.planTask.create({
    data: {
      id, stageId: STAGE_ID, planDate: '2026-11-30', module: 'VOCAB_REVIEW', skill: 'VOCAB',
      plannedMinutes, actualMinutes: 0, sortOrder: 0, status: 'TODO', planVersion: 1,
    },
  });
}

describe('服务端权威计时边界', () => {
  it('同一天开始、心跳、停止使用注入时钟且累计秒数一致', async () => {
    const task = await createTask('timer-same-day');
    const startedAt = new Date('2026-11-30T02:00:00.000Z');
    expect(await startTimer(task.id, task.timerVersion, startedAt)).toMatchObject({
      ok: true, state: { timerStartedAt: startedAt.toISOString(), timerVersion: 1 },
    });
    expect(await touchTimer(task.id, 1, new Date('2026-11-30T02:05:00.000Z')))
      .toEqual({ ok: true, timerVersion: 1 });
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: task.id } }))
      .toMatchObject({ timerLastActiveAt: new Date('2026-11-30T02:05:00.000Z'), timerVersion: 1 });

    const result = await closeRunningSession(task.id, 1, 'COMPLETED', new Date('2026-11-30T02:25:00.000Z'));
    expect(result).toMatchObject({ ok: true, netMinutes: 25, elapsedSeconds: 1500, idleMinutes: 0 });
    expect(await prisma.studySession.findFirstOrThrow({ where: { taskId: task.id } })).toMatchObject({
      startedAt, endedAt: new Date('2026-11-30T02:25:00.000Z'), activeMinutes: 25, sessionDate: '2026-11-30',
    });
    expect(await prisma.studySessionDaySplit.findMany()).toEqual([
      expect.objectContaining({ date: '2026-11-30', minutes: 25 }),
    ]);
  });

  it('23:50 开始、00:05 心跳、00:40 停止，剔除 35 分钟 idle 后拆为 10 + 5', async () => {
    const task = await createTask('timer-idle-midnight');
    await startTimer(task.id, 0, new Date('2026-11-29T15:50:00.000Z'));
    await touchTimer(task.id, 1, new Date('2026-11-29T16:05:00.000Z'));
    const result = await closeRunningSession(task.id, 1, 'PAUSED', new Date('2026-11-29T16:40:00.000Z'));
    expect(result).toMatchObject({ ok: true, netMinutes: 15, idleMinutes: 35, elapsedSeconds: 3000 });
    const splits = await prisma.studySessionDaySplit.findMany({ orderBy: { date: 'asc' } });
    expect(splits.map(({ date, minutes }) => ({ date, minutes }))).toEqual([
      { date: '2026-11-29', minutes: 10 },
      { date: '2026-11-30', minutes: 5 },
    ]);
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: task.id } }))
      .toMatchObject({ timerAccumulatedSeconds: 3000, actualMinutes: 15, timerVersion: 2 });
  });

  it('未超过 idle 阈值的心跳间隔仍计入净时长并参与跨日拆分', async () => {
    const task = await createTask('timer-short-gap-midnight');
    await startTimer(task.id, 0, new Date('2026-11-29T15:50:00.000Z'));
    await touchTimer(task.id, 1, new Date('2026-11-29T16:05:00.000Z'));
    const result = await closeRunningSession(task.id, 1, 'PAUSED', new Date('2026-11-29T16:20:00.000Z'));
    expect(result).toMatchObject({ ok: true, netMinutes: 30, idleMinutes: 0, elapsedSeconds: 1800 });
    expect(await prisma.studySessionDaySplit.findMany({ orderBy: { date: 'asc' } })).toEqual([
      expect.objectContaining({ date: '2026-11-29', minutes: 10 }),
      expect.objectContaining({ date: '2026-11-30', minutes: 20 }),
    ]);
  });

  it('尾部 idle 四舍五入不把次日 idle 误记为学习分钟', async () => {
    const task = await createTask('timer-rounded-idle-midnight');
    await startTimer(task.id, 0, new Date('2026-11-29T15:56:30.000Z'));
    await touchTimer(task.id, 1, new Date('2026-11-29T16:00:00.000Z'));
    const result = await closeRunningSession(task.id, 1, 'PAUSED', new Date('2026-11-29T16:40:00.000Z'));
    expect(result).toMatchObject({ ok: true, netMinutes: 4, idleMinutes: 40, elapsedSeconds: 2610 });
    expect(await prisma.studySessionDaySplit.findMany()).toEqual([
      expect.objectContaining({ date: '2026-11-29', minutes: 4 }),
    ]);
  });

  it('暂停后恢复形成两段 Session，累计时长与各段汇总一致', async () => {
    const task = await createTask('timer-pause-resume');
    await startTimer(task.id, 0, new Date('2026-11-29T15:50:00.000Z'));
    expect(await closeRunningSession(task.id, 1, 'PAUSED', new Date('2026-11-29T16:05:00.000Z')))
      .toMatchObject({ ok: true, netMinutes: 15 });
    expect(await startTimer(task.id, 2, new Date('2026-11-29T16:20:00.000Z')))
      .toMatchObject({ ok: true, state: { timerVersion: 3 } });
    expect(await closeRunningSession(task.id, 3, 'COMPLETED', new Date('2026-11-29T16:40:00.000Z')))
      .toMatchObject({ ok: true, netMinutes: 20 });

    const sessions = await prisma.studySession.findMany({ orderBy: { startedAt: 'asc' } });
    expect(sessions.map((session) => session.activeMinutes)).toEqual([15, 20]);
    expect(sessions.reduce((sum, session) => sum + session.activeMinutes, 0)).toBe(35);
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: task.id } }))
      .toMatchObject({ timerAccumulatedSeconds: 2100, actualMinutes: 35, timerVersion: 4 });
  });

  it('重复 stop 幂等，旧版本并发 stop 返回 CONFLICT 且不新增记录', async () => {
    const task = await createTask('timer-idempotent');
    await startTimer(task.id, 0, new Date('2026-11-30T02:00:00.000Z'));
    const stopped = await closeRunningSession(task.id, 1, 'PAUSED', new Date('2026-11-30T02:20:00.000Z'));
    expect(stopped).toMatchObject({ ok: true, state: { timerVersion: 2 } });
    expect(await closeRunningSession(task.id, 2, 'PAUSED', new Date('2026-11-30T02:21:00.000Z')))
      .toMatchObject({ ok: true, sessionId: null, netMinutes: 0 });
    expect(await closeRunningSession(task.id, 1, 'PAUSED', new Date('2026-11-30T02:22:00.000Z')))
      .toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await prisma.studySession.count()).toBe(1);
  });

  it('开始重放不新建状态，过期版本和过期心跳返回 CONFLICT', async () => {
    const task = await createTask('timer-start-cas');
    const now = new Date('2026-11-30T02:00:00.000Z');
    expect(await startTimer(task.id, 0, now)).toMatchObject({ ok: true, state: { timerVersion: 1 } });
    expect(await startTimer(task.id, 1, new Date('2026-11-30T02:01:00.000Z')))
      .toMatchObject({ ok: true, state: { timerVersion: 1, timerStartedAt: now.toISOString() } });
    expect(await startTimer(task.id, 0, now)).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await touchTimer(task.id, 0, now)).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: task.id } }))
      .toMatchObject({ timerVersion: 1, timerStartedAt: now });
  });

  it('两个并发停止竞争同一版本时仅一个成功，另一个返回 CONFLICT', async () => {
    const task = await createTask('timer-concurrent-stop');
    await startTimer(task.id, 0, new Date('2026-11-30T02:00:00.000Z'));
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const barrier = { wait, release, arrivals: 0 };
    stopBarrier = barrier;
    try {
      const results = await Promise.all([
        closeRunningSession(task.id, 1, 'PAUSED', new Date('2026-11-30T02:20:00.000Z')),
        closeRunningSession(task.id, 1, 'PAUSED', new Date('2026-11-30T02:20:00.000Z')),
      ]);
      expect(barrier.arrivals).toBe(2);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok && result.code === 'CONFLICT')).toHaveLength(1);
      expect(await prisma.studySession.count({ where: { taskId: task.id } })).toBe(1);
      expect(await prisma.planTask.findUniqueOrThrow({ where: { id: task.id } }))
        .toMatchObject({ timerVersion: 2, actualMinutes: 20 });
    } finally {
      stopBarrier = null;
      release();
    }
  });

  it.each([
    { zone: 'America/New_York', start: '2026-03-08T05:00:00.000Z', end: '2026-03-09T04:00:00.000Z', date: '2026-03-08', minutes: 1380 },
    { zone: 'America/New_York', start: '2026-11-01T04:00:00.000Z', end: '2026-11-02T05:00:00.000Z', date: '2026-11-01', minutes: 1500 },
    { zone: 'Asia/Singapore', start: '2026-10-31T16:00:00.000Z', end: '2026-11-01T16:00:00.000Z', date: '2026-11-01', minutes: 1440 },
  ])('$zone 真实经过 $minutes 分钟，DST 不改变时长', async ({ zone, start, end, date, minutes }) => {
    const task = await createTask(`timer-dst-${zone}-${date}`, 2000);
    await startTimer(task.id, 0, new Date(start));
    await touchTimer(task.id, 1, new Date(end));
    const result = await prisma.$transaction((tx) => closeRunningSessionInTransaction(
      tx, task.id, 1, 'COMPLETED', zone, new Date(end),
    ));
    expect(result).toMatchObject({ ok: true, netMinutes: minutes, idleMinutes: 0 });
    expect(await prisma.studySessionDaySplit.findMany()).toEqual([
      expect.objectContaining({ date, minutes }),
    ]);
  });

  it('历史事件保持 UTC instant，业务日与展示时区可独立解释', async () => {
    const task = await createTask('timer-history-zone');
    const start = new Date('2026-11-29T15:50:00.000Z');
    const end = new Date('2026-11-29T16:10:00.000Z');
    await startTimer(task.id, 0, start);
    await closeRunningSession(task.id, 1, 'PAUSED', end);
    const session = await prisma.studySession.findFirstOrThrow({ where: { taskId: task.id } });
    expect(session.startedAt).toEqual(start);
    expect(session.endedAt).toEqual(end);
    expect(session.sessionDate).toBe('2026-11-29');
    expect(toBusinessDate(session.startedAt, 'Asia/Singapore')).toBe('2026-11-29');
    expect(toBusinessDate(session.startedAt, 'America/Los_Angeles')).toBe('2026-11-29');
    expect(session.startedAt.toISOString()).toBe('2026-11-29T15:50:00.000Z');
  });
});
