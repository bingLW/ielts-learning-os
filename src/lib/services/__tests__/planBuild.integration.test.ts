/**
 * T07 `buildPlan()` + 确认/版本 action 主证据 —— 验收 ①–⑤。
 *
 * 为什么走真库：`buildPlan` 的被测行为（快照复用、预览零写、确认才建版本、
 * MONTH 层 8 项结构）全部发生在 `buildPlanningSnapshot` 的装配与
 * `confirmPlanVersionAction` 的写库事务里，mock 掉 prisma 等于把被测逻辑一起 mock 掉。
 *
 * 三条写测试的自我约束（`41 §1.9`）：
 * - **A-1**：「预览零写」断言前先确认初始计数；「确认建版本」断言用前后差值而非绝对值。
 * - **A-2**：期望值手抄字面量（layer='MONTH'、8 个键、parentVersionId=null），不从被测函数反查。
 * - **A-3**：每条断言都能说出"哪种错误实现会让它红"：
 *   ① 预览若误写 PlanTask → 计数断言红；② 确认漏 snapshotId → 计数断言红；
 *   ③ 幂等漏判 → CONFLICT 断言红；④ 比例分母写错 → 求和断言红；⑤ 漏 8 项结构 → 键集断言红。
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';

import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import { createDiagnosticBaselineFixture } from '@/lib/__tests__/helpers/diagnosticBaseline';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const { prisma, cleanup, path: databasePath } = await createTestDb({ connectionLimit: 4 });

const { buildPlan } = await import('@/lib/services/planBuild');
const { generatePlanPreviewAction, confirmPlanVersionAction } = await import('@/lib/actions/planner');
const diagnosticGate = await import('@/lib/services/diagnosticGate');
const aiPlanner = await import('@/lib/ai/planner');

let baselineReportId: string;
const AS_OF = '2026-11-25';
const STAGE_ID = 'stage-build';

const DAY_INPUT = { purpose: 'GENERATE' as const, asOfDate: AS_OF, horizonDays: 1, stageId: STAGE_ID };

/** ③ 用独立基准日，避免与 ② 的同输入快照复用成同一个 previewToken（会撞幂等键）。 */
const DAY_INPUT_ALT = { purpose: 'GENERATE' as const, asOfDate: '2026-11-26', horizonDays: 1, stageId: STAGE_ID };

/** MONTH 层 8 项结构的键（手抄字面量，`41 §5.2`）。 */
const MONTH_STRUCTURE_KEYS = [
  'stageGoal',
  'weeklyMilestones',
  'skillAllocation',
  'weeklyTests',
  'materialSuggestions',
  'vocabGrammarScope',
  'acceptanceCriteria',
  'adjustmentConditions',
];

beforeAll(async () => {
  ({ reportId: baselineReportId } = await createDiagnosticBaselineFixture(prisma, { active: true }));
  await prisma.stage.create({
    data: {
      id: STAGE_ID,
      code: 'S3_B1_IELTS',
      nameZh: '构建测试阶段',
      estDaysMin: 30,
      status: 'ACTIVE',
      profileCode: 'B1_B2',
    },
  });
  await prisma.plannerSettings.create({
    data: { id: 1, defaultDailyMinutes: 60, minTaskMinutes: 5, isUserConfirmed: true },
  });
  await prisma.dailyBudget.create({
    data: { date: AS_OF, plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
  });
  await prisma.dailyBudget.create({
    data: { date: '2026-11-26', plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
  });
  await prisma.dailyBudget.create({
    data: { date: '2026-11-27', plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
  });
  await prisma.dailyBudget.create({
    data: { date: '2026-11-28', plannedAvailableMinutes: 0, isRestDay: true, source: 'USER' },
  });
  await prisma.dailyBudget.create({
    data: { date: '2026-11-29', plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
  });
  await prisma.dailyBudget.create({
    data: { date: '2026-11-30', plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
  });
  await prisma.dailyBudget.create({
    data: { date: '2026-12-06', plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
  });
  await prisma.dailyBudget.create({
    data: { date: '2026-12-07', plannedAvailableMinutes: 0, isRestDay: true, source: 'USER' },
  });
  await prisma.dailyBudget.create({
    data: { date: '2026-12-08', plannedAvailableMinutes: 0, isRestDay: true, source: 'USER' },
  });
  await prisma.learningGoal.create({
    data: {
      goalType: 'GENERAL_ENGLISH',
      name: '通用英语',
      status: 'ACTIVE',
      targetValue: 'B2',
      targetDate: '2027-01-01',
    },
  });
});

afterAll(async () => {
  await prisma.$disconnect();
  cleanup();
});

describe('T07 buildPlan（预览零写 + 取舍 + MONTH 结构）', () => {
  it('① 预览 → PlanTask / PlanVersion 行数不变（Q4：预览不落库）', async () => {
    const planTaskBefore = await prisma.planTask.count();
    const planVersionBefore = await prisma.planVersion.count();
    const snapshotBefore = await prisma.planningSnapshot.count();

    const result = await buildPlan({ ...DAY_INPUT, persistSnapshot: false });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(await prisma.planTask.count()).toBe(planTaskBefore);
    expect(await prisma.planVersion.count()).toBe(planVersionBefore);
    expect(await prisma.planningSnapshot.count()).toBe(snapshotBefore);
  });

  it('事务内未提交的预算与候选立即可见，且 allowAi=false 不触碰 AI 或日志', async () => {
    const planDate = '2026-12-10';
    const rollback = new Error('rollback transaction visibility fixture');
    const aiAvailableSpy = vi.spyOn(aiPlanner, 'planAiAvailable');
    const aiLogsBefore = await prisma.aICallLog.count();
    let aiAvailableCalls = 0;
    let built: Awaited<ReturnType<typeof buildPlan>> | undefined;
    try {
      await expect(prisma.$transaction(async (tx) => {
        await tx.dailyBudget.create({
          data: { date: planDate, plannedAvailableMinutes: 17, isRestDay: false, source: 'USER' },
        });
        await tx.reviewTask.create({
          data: {
            id: 'review-transaction-visibility',
            targetType: 'VOCAB_WORD',
            targetId: 'word-transaction-visibility',
            targetLabel: '事务内到期复习',
            intervalCode: 'D1',
            dueDate: planDate,
            estMinutes: 5,
          },
        });
        built = await buildPlan({
          purpose: 'GENERATE',
          asOfDate: planDate,
          timeZone: 'Asia/Singapore',
          horizonDays: 1,
          stageId: STAGE_ID,
          persistSnapshot: false,
          allowAi: false,
          db: tx,
        });
        throw rollback;
      })).rejects.toBe(rollback);
    } finally {
      aiAvailableCalls = aiAvailableSpy.mock.calls.length;
      aiAvailableSpy.mockRestore();
    }

    expect(built?.ok, built?.ok ? undefined : built?.error).toBe(true);
    if (!built?.ok) return;
    expect(built.data.aiMode).toBe('off');
    expect(built.data.days[0].budgetMinutes).toBe(17);
    expect(built.data.days[0].tasks.some((task) => task.title.includes('事务内到期复习'))).toBe(true);
    expect(aiAvailableCalls).toBe(0);
    expect(await prisma.aICallLog.count()).toBe(aiLogsBefore);
    expect(await prisma.dailyBudget.findUnique({ where: { date: planDate } })).toBeNull();
    expect(await prisma.reviewTask.findUnique({ where: { id: 'review-transaction-visibility' } })).toBeNull();
  });

  it('④ tradeoffs.p0Ratio / coreRatio / extensiveRatio 之和 ≈ 1', async () => {
    const result = await buildPlan({ ...DAY_INPUT, persistSnapshot: false });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { p0Ratio, coreRatio, extensiveRatio } = result.data.tradeoffs;
    // 三比例把「已安排总分钟」完整切分为 P0 / (P1+P2) / P3，之和必须为 1
    expect(Math.abs(p0Ratio + coreRatio + extensiveRatio - 1)).toBeLessThan(1e-9);
  });

  it('② 确认 → 新增 1 条 PlanVersion(snapshotId 非空)', async () => {
    const preview = await generatePlanPreviewAction(DAY_INPUT);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    const before = await prisma.planVersion.count({ where: { snapshotId: { not: null } } });

    const confirm = await confirmPlanVersionAction({
      ...DAY_INPUT,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(confirm.ok, confirm.ok ? undefined : confirm.error).toBe(true);
    if (!confirm.ok) return;

    const after = await prisma.planVersion.count({ where: { snapshotId: { not: null } } });
    expect(after - before).toBe(1);

    const header = await prisma.planVersion.findUnique({ where: { id: confirm.data.versionId } });
    expect(header).not.toBeNull();
    expect(header?.snapshotId).toBeTruthy();
    expect(header?.snapshotId).toBe(preview.data.snapshotId);
    expect(JSON.parse(header?.afterSnapshot ?? '{}')).toMatchObject({ baselineReportId });

    // P1-1/P1-5：确认行始终携带完整估时与 Expected Output（含无候选回落任务）。
    const written = await prisma.planTask.findMany({ where: { planDate: AS_OF, planVersion: confirm.data.version } });
    expect(written.length).toBeGreaterThan(0);
    for (const task of written) {
      const decision = JSON.parse(task.decisionJson ?? '{}');
      expect(decision.expectedOutput).toEqual(expect.any(String));
      expect(decision.expectedOutput.length).toBeGreaterThan(0);
      expect(decision.estimate).toMatchObject({
        basis: expect.stringMatching(/^(ESTIMATE|CALIBRATED)$/),
        modelVersion: 'estimate-range-v2.7.1', ruleVersion: 'v2.7.2',
      });
    }
  });

  it('③ 同 previewToken 重复确认 → 第二次 fail(CONFLICT)', async () => {
    const preview = await generatePlanPreviewAction(DAY_INPUT_ALT);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    const confirmInput = {
      ...DAY_INPUT_ALT,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    };

    const first = await confirmPlanVersionAction(confirmInput);
    expect(first.ok).toBe(true);

    const second = await confirmPlanVersionAction(confirmInput);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('CONFLICT');
  });

  it('已有任务占用纳入预览/确认预算，历史版本 taskIds 不重复计入', async () => {
    const planDate = '2026-11-30';
    await prisma.planTask.create({
      data: {
        id: 'existing-budget-task',
        stageId: STAGE_ID,
        planDate,
        module: 'READING',
        skill: 'READING',
        plannedMinutes: 40,
        actualMinutes: 0,
        status: 'TODO',
        priority: 'P1',
        sourceKind: 'MANUAL_ADD',
        splittable: true,
        minChunkMinutes: 5,
        sortOrder: 0,
        planVersion: 1,
        track: 'GENERAL_ENGLISH',
        primarySkill: 'READING',
      },
    });
    await prisma.planVersion.create({
      data: {
        planDate,
        version: 2,
        changeSource: 'REPLAN',
        reason: '历史版本测试',
        afterSnapshot: JSON.stringify({ taskIds: ['existing-budget-task'], taskCount: 99, totalMinutes: 9999 }),
      },
    });
    const input = { purpose: 'GENERATE' as const, asOfDate: planDate, horizonDays: 1, stageId: STAGE_ID };
    const preview = await generatePlanPreviewAction(input);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    const newMinutes = preview.data.days[0].tasks.reduce((sum, task) => sum + task.plannedMinutes, 0);
    expect(newMinutes).toBeGreaterThan(0);
    expect(newMinutes).toBeLessThanOrEqual(20);

    const confirm = await confirmPlanVersionAction({
      ...input,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(confirm.ok).toBe(true);
    if (!confirm.ok) return;
    const version = await prisma.planVersion.findUniqueOrThrow({ where: { id: confirm.data.versionId } });
    const after = JSON.parse(version.afterSnapshot ?? '{}') as { taskIds: string[]; taskCount: number; totalMinutes: number };
    expect(after.taskIds).toContain('existing-budget-task');
    expect(after.totalMinutes).toBe(40 + newMinutes);
    expect(after.taskCount).toBe(await prisma.planTask.count({ where: { planDate, status: { notIn: ['CANCELLED', 'DEFERRED'] } } }));
  });

  it('显式预算进入快照 hash/JSON，确认持久化同一预算且不同覆盖值不能复用 token', async () => {
    const planDate = '2026-12-06';
    const input = { purpose: 'GENERATE' as const, asOfDate: planDate, horizonDays: 1, stageId: STAGE_ID };
    const baseline = await generatePlanPreviewAction(input);
    expect(baseline.ok, baseline.ok ? undefined : baseline.error).toBe(true);
    if (!baseline.ok) return;
    const dailyBefore = await prisma.dailyBudget.findUniqueOrThrow({ where: { date: planDate } });
    const snapshotsBefore = await prisma.planningSnapshot.count();

    const preview = await generatePlanPreviewAction({ ...input, budgetOverrideMinutes: 15 });
    expect(preview.ok, preview.ok ? undefined : preview.error).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.days[0].budgetMinutes).toBe(15);
    expect(preview.data.inputHash).not.toBe(baseline.data.inputHash);
    expect(await prisma.dailyBudget.findUniqueOrThrow({ where: { date: planDate } })).toEqual(dailyBefore);
    expect(await prisma.planningSnapshot.count()).toBe(snapshotsBefore);

    const changed = await confirmPlanVersionAction({
      ...input,
      budgetOverrideMinutes: 30,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(changed.ok).toBe(false);
    if (!changed.ok) expect(changed.code).toBe('CONFLICT');
    expect(await prisma.dailyBudget.findUniqueOrThrow({ where: { date: planDate } })).toEqual(dailyBefore);
    expect(await prisma.planningSnapshot.count()).toBe(snapshotsBefore);

    const confirm = await confirmPlanVersionAction({
      ...input,
      budgetOverrideMinutes: 15,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(confirm.ok, confirm.ok ? undefined : confirm.error).toBe(true);
    if (!confirm.ok) return;
    expect(await prisma.dailyBudget.findUniqueOrThrow({ where: { date: planDate } })).toMatchObject({
      plannedAvailableMinutes: 15,
      isRestDay: false,
      source: 'USER',
    });
    const version = await prisma.planVersion.findUniqueOrThrow({ where: { id: confirm.data.versionId } });
    expect(version.budgetMinutes).toBe(15);
    const snapshot = await prisma.planningSnapshot.findUniqueOrThrow({ where: { id: version.snapshotId! } });
    expect(snapshot.inputHash).toBe(preview.data.inputHash);
    expect(JSON.parse(snapshot.budgetJson ?? '{}')).toMatchObject({ minutes: 15, isRestDay: false, source: 'USER' });
  });

  it('⑤ horizonDays=30 → layer=MONTH 版本 + 8 项结构 + parentVersionId=null（无 CYCLE）', async () => {
    const monthInput = { purpose: 'GENERATE' as const, asOfDate: '2026-11-27', horizonDays: 30, stageId: STAGE_ID };
    const preview = await generatePlanPreviewAction(monthInput);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    expect(preview.data.layer).toBe('MONTH');
    expect(preview.data.layerStructure).not.toBeNull();
    expect(preview.data.days).toHaveLength(0); // MONTH 只产结构，不排明细任务

    const confirm = await confirmPlanVersionAction({
      ...monthInput,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(confirm.ok, confirm.ok ? undefined : confirm.error).toBe(true);
    if (!confirm.ok) return;

    const version = await prisma.planVersion.findUnique({ where: { id: confirm.data.versionId } });
    expect(version).not.toBeNull();
    expect(version?.layer).toBe('MONTH');
    expect(version?.snapshotId).toBe(preview.data.snapshotId);
    expect(version?.parentVersionId).toBeNull();

    const parsed = JSON.parse(version!.afterSnapshot ?? '{}') as Record<string, unknown>;
    // `layer` 是与 8 项并存的元数据键（`PlanLayerStructure.layer`），8 项必须一个不少
    const keys = Object.keys(parsed);
    for (const key of MONTH_STRUCTURE_KEYS) {
      expect(keys).toContain(key);
    }
    expect(parsed.layer).toBe('MONTH');
    expect(Array.isArray(parsed.weeklyMilestones)).toBe(true);
    expect((parsed.weeklyMilestones as unknown[]).length).toBe(4);

    // 无 CYCLE 时 confirm 应带 warning（`41 §5.4`）
    expect(confirm.data.warnings.length).toBeGreaterThan(0);
    expect(confirm.data.warnings.some((w) => w.includes('无'))).toBe(true);
  });

  it('MONTH 预览后新增 CYCLE 父版本时旧令牌返回 CONFLICT 且零写入', async () => {
    const monthInput = { purpose: 'GENERATE' as const, asOfDate: '2026-12-11', horizonDays: 30, stageId: STAGE_ID };
    await prisma.planVersion.create({
      data: {
        id: 'cycle-parent-a', planDate: '2026-12-01', version: 1, changeSource: 'GENERATE',
        reason: '父版本 A', budgetMinutes: 0, actualMinutesAtChange: 0, layer: 'CYCLE',
      },
    });
    const preview = await generatePlanPreviewAction(monthInput);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    await prisma.planVersion.create({
      data: {
        id: 'cycle-parent-b', planDate: '2026-12-11', version: 2, changeSource: 'GENERATE',
        reason: '父版本 B', budgetMinutes: 0, actualMinutesAtChange: 0, layer: 'CYCLE',
      },
    });
    const versionsBefore = await prisma.planVersion.count();
    const result = await confirmPlanVersionAction({
      ...monthInput,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(result).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await prisma.planVersion.count()).toBe(versionsBefore);
  });

  it('⑥ WEEK 主日期无新任务时仍生成主版本头，批量写入不产生 P2028', async () => {
    const weekInput = { purpose: 'GENERATE' as const, asOfDate: '2026-11-28', horizonDays: 7, stageId: STAGE_ID };
    const preview = await generatePlanPreviewAction(weekInput);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.layer).toBe('WEEK');
    expect(preview.data.days[0].tasks).toHaveLength(0);
    expect(preview.data.days.slice(1).some((day) => day.tasks.length > 0)).toBe(true);

    const confirm = await confirmPlanVersionAction({
      ...weekInput,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(confirm.ok).toBe(true);
    if (!confirm.ok) return;

    const primary = await prisma.planVersion.findUniqueOrThrow({ where: { id: confirm.data.versionId } });
    expect(primary.planDate).toBe('2026-11-28');
    expect(primary.idempotencyKey).toBe(preview.data.previewToken);
    const after = JSON.parse(primary.afterSnapshot ?? '{}') as { taskCount: number; totalMinutes: number; taskIds: string[] };
    expect(after).toMatchObject({ taskCount: 0, totalMinutes: 0, taskIds: [] });
    expect(await prisma.planVersion.count({ where: { idempotencyKey: { startsWith: preview.data.previewToken } } })).toBeGreaterThanOrEqual(2);
  });

  it('零任务确认仍在主事务内重查门禁，失败时快照、版本和预算均零写入', async () => {
    const input = { purpose: 'GENERATE' as const, asOfDate: '2026-12-07', horizonDays: 1, stageId: STAGE_ID };
    const preview = await generatePlanPreviewAction(input);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.days[0].tasks).toHaveLength(0);

    const gate = await diagnosticGate.assertDiagnosticGate(prisma);
    if (!gate.ok) throw new Error(gate.error);
    const gateSpy = vi.spyOn(diagnosticGate, 'assertDiagnosticGate')
      .mockResolvedValueOnce(gate)
      .mockResolvedValueOnce({ ok: false, code: 'PRECONDITION', error: '事务内基线已失效' });
    const snapshotsBefore = await prisma.planningSnapshot.count();
    const versionsBefore = await prisma.planVersion.count();
    const budgetBefore = await prisma.dailyBudget.findUniqueOrThrow({ where: { date: input.asOfDate } });
    try {
      const result = await confirmPlanVersionAction({
        ...input,
        snapshotId: preview.data.snapshotId,
        previewToken: preview.data.previewToken,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('PRECONDITION');
      expect(gateSpy).toHaveBeenCalledTimes(2);
      expect(await prisma.planningSnapshot.count()).toBe(snapshotsBefore);
      expect(await prisma.planVersion.count()).toBe(versionsBefore);
      expect(await prisma.dailyBudget.findUniqueOrThrow({ where: { date: input.asOfDate } })).toEqual(budgetBefore);
    } finally {
      gateSpy.mockRestore();
    }
  });

  it('预览后跨连接证据写入使确认事务内版本校验失败，计划相关表零增量', async () => {
    const planDate = '2026-12-09';
    await prisma.dailyBudget.create({
      data: { date: planDate, plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
    });
    const input = { purpose: 'GENERATE' as const, asOfDate: planDate, horizonDays: 1, stageId: STAGE_ID };
    const preview = await generatePlanPreviewAction(input);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    const tasksBefore = await prisma.planTask.count();
    const versionsBefore = await prisma.planVersion.count();
    const snapshotsBefore = await prisma.planningSnapshot.count();
    const external = new PrismaClient({ datasources: { db: { url: `file:${databasePath}?connection_limit=4` } } });
    const originalTransaction = prisma.$transaction.bind(prisma);
    let injectedEvidenceId: string | undefined;
    const transactionSpy = vi.spyOn(prisma, '$transaction').mockImplementationOnce((async (
      callback: (tx: Prisma.TransactionClient) => Promise<unknown>,
    ) => {
      const evidence = await external.evidenceRecord.create({
        data: {
          skill: 'READING', evidenceType: 'PRACTICE', assistanceLevel: 'A0', score: 1,
          outputText: '确认事务开始前由其他连接提交的有效证据',
          conditionJson: JSON.stringify({ toolsAllowed: [] }),
          createdAt: new Date(`${planDate}T12:00:00.000Z`),
        },
        select: { id: true },
      });
      injectedEvidenceId = evidence.id;
      return originalTransaction(callback);
    }) as typeof prisma.$transaction);
    try {
      const result = await confirmPlanVersionAction({
        ...input,
        snapshotId: preview.data.snapshotId,
        previewToken: preview.data.previewToken,
      });
      expect(result).toMatchObject({ ok: false, code: 'CONFLICT' });
      expect(injectedEvidenceId).toBeTruthy();
      expect(await external.evidenceRecord.findUnique({ where: { id: injectedEvidenceId! } })).not.toBeNull();
      expect(await prisma.planTask.count()).toBe(tasksBefore);
      expect(await prisma.planVersion.count()).toBe(versionsBefore);
      expect(await prisma.planningSnapshot.count()).toBe(snapshotsBefore);
    } finally {
      transactionSpy.mockRestore();
      await external.$disconnect();
    }
  });

  it('预览后确认基线变化使 token 失效，旧预览不能创建正式版本', async () => {
    const input = { purpose: 'GENERATE' as const, asOfDate: '2026-12-08', horizonDays: 1, stageId: STAGE_ID };
    const preview = await generatePlanPreviewAction(input);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    await prisma.placementReport.update({ where: { id: baselineReportId }, data: { status: 'SUPERSEDED' } });
    const replacement = await createDiagnosticBaselineFixture(prisma, { active: true });
    const versionsBefore = await prisma.planVersion.count();
    const snapshotsBefore = await prisma.planningSnapshot.count();

    const result = await confirmPlanVersionAction({
      ...input,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('CONFLICT');
    expect(await prisma.planVersion.count()).toBe(versionsBefore);
    expect(await prisma.planningSnapshot.count()).toBe(snapshotsBefore);
    expect(await prisma.placementReport.findUniqueOrThrow({ where: { id: replacement.reportId } })).toMatchObject({ status: 'ACTIVE_BASELINE' });
  });
});
