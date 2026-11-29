/**
 * v2.7 T08 `previewReplan()` + `confirmReplan()` —— dry-run 与确认。
 *
 * 铁律（`41 §2.7` / PRD §5.1）：
 * 1. **预览零写库**：不建 `PlanTask` / `PlanVersion` / `PlanningSnapshot`，也不写。
 * 2. **直接复用 `replanDailyTasks()`**（`domain/replan.ts` 纯函数），禁止写第二套简化重排。
 * 3. **无状态 `previewToken`** 保证「预览 == 实际」：确认时重新计算，不等 → `CONFLICT`。
 *    令牌里必须带上 `status` 与 `actualMinutes`（风险①：漏了会让计时中途确认把
 *    已发生时长算错）。
 * 4. **`diffPlan()` 只做对比**，不做任何决策。
 *
 * 与 `carryover` 的顺序（T08 风险③）：**先 carryover 决策，再 replan**。
 * 本文件只做 replan；carryover 的产物由调用方作为「当日已有任务」传入。
 */

import { createHash } from 'node:crypto';
import type { PlanTask, Prisma } from '@prisma/client';
import { MODULE_META } from '@/lib/constants';
import { RULE_VERSION } from '@/lib/domain/planningSnapshot';
import { diffPlan, type DiffRow, type ReplanDiff } from '@/lib/domain/planDiff';
import {
  replanDailyTasks,
  type BacklogItem,
  type ExistingTask,
  type NewTaskSpec,
  type ReplanAction,
} from '@/lib/domain/replan';
import { getEffectiveBudget, getPlannerSettings, type EffectiveBudget } from '@/lib/queries/budget';
import { getNetMinutesOfDate } from '@/lib/queries/plan';
import {
  loadPlanEngineContext,
  nextPlanVersion,
  primaryResourceMap,
  SKILL_TO_SUBJECT,
} from '@/lib/queries/planning';
import { getActiveStage } from '@/lib/queries/stages';
import { effectiveActualMinutesByTask } from '@/lib/services/carryoverApply';
import { reservedMinutesForTask } from '@/lib/services/planInventory';
import {
  buildPlanningSnapshot,
  type BuildPlanningSnapshotInput,
  type PlanningSnapshotResult,
} from '@/lib/services/planningSnapshot';
import { persistConfirmationSnapshotInTransaction, PlanningSnapshotIdentityError } from '@/lib/services/confirmationSnapshot';
import {
  acquireSqlitePlanningWriteLock,
  SqlitePlanningConflictError,
} from '@/lib/services/sqlitePlanningGuard';
import { assertDiagnosticGate } from '@/lib/services/diagnosticGate';
import { getBusinessTimezone } from '@/lib/businessTime';
import { prisma } from '@/lib/prisma';
import { fail, ok } from '@/lib/result';
import type {
  ActionResult,
  LearningTrack,
  ModuleId,
  TaskPriority,
  TaskSourceKind,
  TaskStatus,
} from '@/lib/types';

type ReplanReader = typeof prisma | Prisma.TransactionClient;

/** 重排预览输入（`41 §2.7`）。 */
export interface ReplanPreviewInput {
  planDate: string;
  newBudgetMinutes: number;
  isRestDay?: boolean;
  reason?: string;
  /** 用户锁定的任务（不参与重排）。 */
  lockedTaskIds?: string[];
}

/** 重排预览结果（`41 §2.7`）。 */
export interface ReplanPreviewResult {
  diff: ReplanDiff;
  /** 无状态预览令牌：确认时校验，保证「预览 == 实际」。 */
  previewToken: string;
  snapshotId: string;
}

export interface ConfirmReplanInput extends ReplanPreviewInput {
  previewToken: string;
  idempotencyKey: string;
}

/** 一次 dry-run 的完整中间产物（preview 与 confirm 共用同一份计算）。 */
interface ReplanDryRun {
  stageId: string;
  baselineReportId: string;
  timeZone: string;
  budget: EffectiveBudget;
  existingTasks: ExistingTask[];
  nextVersion: number;
  actualMinutesToday: number;
  diff: ReplanDiff;
  previewToken: string;
  snapshotId: string;
  snapshotInputHash: string;
  prepared: PlanningSnapshotResult;
  actions: ReplanAction[];
  newTasks: NewTaskSpec[];
  scheduledRetestIds: string[];
}

function mapToExistingTask(row: PlanTask): ExistingTask {
  return {
    id: row.id,
    module: row.module,
    skill: row.skill,
    plannedMinutes: row.plannedMinutes,
    actualMinutes: row.actualMinutes,
    timerStatus: row.timerStatus,
    timerVersion: row.timerVersion,
    status: row.status as TaskStatus,
    priority: (row.priority ?? 'P1') as TaskPriority,
    sourceKind: row.sourceKind as TaskSourceKind,
    splittable: row.splittable,
    minChunkMinutes: row.minChunkMinutes,
    sortOrder: row.sortOrder,
    planVersion: row.planVersion,
    movedToDate: row.movedToDate,
    movedCount: row.movedCount,
    timerRunning: row.timerStatus === 'RUNNING',
    track: row.track as LearningTrack,
    primarySkill: row.primarySkill,
    resourceId: row.resourceId,
    note: row.note,
  };
}

function moduleLabel(module: string): string {
  return MODULE_META[module as ModuleId]?.labelZh ?? module;
}

function isProtected(task: ExistingTask): boolean {
  return task.status === 'DONE' || task.status === 'PARTIAL' || task.timerRunning === true;
}

/** 与 `buildPlanningSnapshot.weightsVersionOf` 同口径（默认 'v1'）。 */
function weightsVersionOf(raw: string | null | undefined): string {
  try {
    const parsed = JSON.parse(raw ?? '{}') as Record<string, unknown>;
    return typeof parsed.weightsVersion === 'string' && parsed.weightsVersion.length > 0
      ? parsed.weightsVersion
      : 'v1';
  } catch {
    return 'v1';
  }
}

/** `before` 行。 */
function beforeRow(task: ExistingTask, planDate: string, reason: string, protectedFlag: boolean): DiffRow {
  return {
    key: task.id,
    title: moduleLabel(task.module),
    date: planDate,
    minutes: task.plannedMinutes,
    priority: task.priority,
    module: task.module as ModuleId,
    reason,
    protected: protectedFlag,
  };
}

/** `after` 行（复用 before 的键，但分钟/优先级可能已变）。 */
function afterRow(
  task: ExistingTask,
  planDate: string,
  reason: string,
  minutes: number,
): DiffRow {
  return {
    key: task.id,
    title: moduleLabel(task.module),
    date: planDate,
    minutes,
    priority: task.priority,
    module: task.module as ModuleId,
    reason,
  };
}

/** 新任务 → `after` 行（`NewTaskSpec` 无 candidateKey，用 sortOrder 作稳定键）。 */
function newTaskRow(spec: NewTaskSpec, planDate: string): DiffRow {
  return {
    key: `new:${spec.sortOrder}`,
    title: moduleLabel(spec.module),
    date: planDate,
    minutes: spec.plannedMinutes,
    priority: spec.priority,
    module: spec.module as ModuleId,
    reason: spec.rationale,
  };
}

interface BuildDiffArgs {
  planDate: string;
  newBudgetMinutes: number;
  budgetBeforeMinutes: number;
  locked: ExistingTask[];
  unlocked: ExistingTask[];
  actions: ReplanAction[];
  newTasks: NewTaskSpec[];
  backlog: BacklogItem[];
  warnings: string[];
}

function buildDiff(args: BuildDiffArgs): ReplanDiff {
  const { planDate } = args;
  const actionByTaskId = new Map(args.actions.map((action) => [action.taskId, action]));

  const before: DiffRow[] = [];
  const after: DiffRow[] = [];

  // 锁定任务：受保护，不参与重排，原样保留（before == after）。
  for (const task of args.locked) {
    const row = beforeRow(
      task,
      planDate,
      task.movedToDate === planDate && (task.movedCount ?? 0) > 0
        ? '上期滚入任务，自动锁定，不参与普通延期'
        : '用户锁定，不参与重排',
      true,
    );
    before.push(row);
    after.push({ ...row });
  }

  // 未锁定任务：按 replan 指令翻译成 before/after。
  for (const task of args.unlocked) {
    const action = actionByTaskId.get(task.id);
    // CANCELLED / DEFERRED / MISSED 是已做出的决定：不在当日计划内，也不产生 diff。
    if (!action) continue;

    const protectedFlag = isProtected(task);
    if (action.type === 'KEEP') {
      before.push(beforeRow(task, planDate, action.reason, protectedFlag));
      after.push(afterRow(task, planDate, action.reason, task.plannedMinutes));
    } else if (action.type === 'SHRINK') {
      before.push(beforeRow(task, planDate, action.reason, protectedFlag));
      after.push(afterRow(task, planDate, action.reason, action.newPlannedMinutes));
    } else {
      // DEFER：从当日移除（REMOVE），不产生 after 行。
      before.push(beforeRow(task, planDate, action.reason, protectedFlag));
    }
  }

  // 新增任务 → ADD。
  for (const spec of args.newTasks) {
    after.push(newTaskRow(spec, planDate));
  }

  const backlogMinutes = args.backlog.reduce((sum, item) => sum + Math.max(0, item.minutes), 0);

  return diffPlan({
    planDate,
    budgetMinutes: args.newBudgetMinutes,
    budgetBeforeMinutes: args.budgetBeforeMinutes,
    before,
    after,
    backlogMinutes,
    warnings: args.warnings,
  });
}

/** 计算无状态预览令牌与快照 id（`41 §2.7` 1512–1519）。 */
function fingerprintTokens(args: {
  planDate: string;
  newBudgetMinutes: number;
  isRestDay: boolean;
  weightsVersion: string;
  baselineReportId: string;
  existingTasks: ExistingTask[];
  actualMinutesToday: number;
  lockedTaskIds: string[];
  actions: ReplanAction[];
  newTasks: NewTaskSpec[];
  snapshotInputHash: string;
}): { previewToken: string; snapshotId: string } {
  const sortedTaskFingerprint = JSON.stringify(
    [...args.existingTasks]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((task) => [
        task.id,
        task.module,
        task.skill,
        task.status,
        task.timerStatus ?? 'IDLE',
        task.timerVersion ?? 0,
        task.timerRunning ?? false,
        task.plannedMinutes,
        task.actualMinutes,
        task.planVersion,
        task.movedToDate ?? null,
        task.movedCount ?? 0,
        task.priority,
        task.sourceKind,
        task.splittable,
        task.minChunkMinutes,
        task.sortOrder,
        task.track,
        task.primarySkill,
        task.resourceId,
        task.note,
      ]),
  );

  const sortedLockedIds = [...args.lockedTaskIds].sort().join(',');

  const payload = [
    'replan',
    RULE_VERSION,
    args.weightsVersion,
    args.baselineReportId,
    args.planDate,
    args.snapshotInputHash,
    String(args.newBudgetMinutes),
    args.isRestDay ? 1 : 0,
    sortedTaskFingerprint,
    String(args.actualMinutesToday),
    sortedLockedIds,
    JSON.stringify([...args.actions].sort((a, b) => a.taskId.localeCompare(b.taskId))),
    JSON.stringify(args.newTasks),
  ].join('|');

  return {
    previewToken: createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 24),
    snapshotId: createHash('sha256')
      .update(`replan-snapshot|${payload}`, 'utf8')
      .digest('hex')
      .slice(0, 24),
  };
}

/** 读库 + 调用 `replanDailyTasks()` + 组 diff + 算 token。preview 与 confirm 共用。 */
async function runReplan(
  input: ReplanPreviewInput,
  timeZone?: string,
  db: ReplanReader = prisma,
): Promise<ActionResult<ReplanDryRun>> {
  const resolvedTimeZone = timeZone ?? await getBusinessTimezone();
  const gate = await assertDiagnosticGate(db);
  if (!gate.ok) return fail(gate.code, gate.error);
  const baselineReportId = gate.data.baselineReportId!;
  const stage = await getActiveStage(db);
  if (!stage) return fail('PRECONDITION', '请先在「阶段与验收」页激活一个阶段');
  const budget = await getEffectiveBudget(input.planDate, db, input.newBudgetMinutes, input.isRestDay);

  const rows = await db.planTask.findMany({
    where: { planDate: input.planDate },
    orderBy: { sortOrder: 'asc' },
  });
  if (rows.length === 0) {
    return fail('PRECONDITION', '当日尚无任务，请直接生成计划，无需重排');
  }

  const actualByTask = await effectiveActualMinutesByTask(rows, db);
  const existingTasks = rows.map((row) => {
    const actualMinutes = actualByTask.get(row.id) ?? 0;
    return mapToExistingTask({ ...row, actualMinutes });
  });
  const lockedIds = new Set(input.lockedTaskIds ?? []);
  for (const task of existingTasks) {
    if (task.movedToDate === input.planDate && (task.movedCount ?? 0) > 0
      && (task.status === 'TODO' || task.status === 'IN_PROGRESS')) {
      lockedIds.add(task.id);
    }
  }
  const locked = existingTasks.filter((task) => lockedIds.has(task.id));
  const unlocked = existingTasks.filter((task) => !lockedIds.has(task.id));

  // 锁定任务仍占用预算：把它们「未完成尾巴」从新预算里预扣，交给引擎的剩余预算
  // 就不会把这些时间重复排给新任务（否则锁定 + 新任务会超预算）。
  const reservedByLocked = locked
    .filter((task) => !['DONE', 'PARTIAL', 'CANCELLED', 'DEFERRED'].includes(task.status))
    .reduce(
      (sum, task) => sum + Math.max(0, task.plannedMinutes - Math.max(0, task.actualMinutes)),
      0,
    );
  const taskActualMinutes = existingTasks.reduce((sum, task) => sum + Math.max(0, task.actualMinutes), 0);
  const actualMinutesToday = Math.max(await getNetMinutesOfDate(input.planDate, db), taskActualMinutes);
  const budgetAfterActual = budget.minutes - actualMinutesToday;
  if (reservedByLocked > Math.max(0, budgetAfterActual)) {
    return fail('PRECONDITION', `锁定任务剩余 ${reservedByLocked} 分钟，超过当日已发生时长后的剩余预算 ${Math.max(0, budgetAfterActual)} 分钟；请先提高预算或解锁任务`);
  }
  const effectiveBudget = budget.minutes - reservedByLocked;

  const nextVersion = await nextPlanVersion(input.planDate, db);
  const isRestDay = budget.isRestDay;

  // 未开始任务即将被 DEFER，挂在其上的复测要重新计入预算（与 v2.1 replan action 同口径）。
  const deferrableIds = unlocked
    .filter((task) => task.status === 'TODO' && task.actualMinutes <= 0)
    .map((task) => task.id);
  const planInput = await loadPlanEngineContext(input.planDate, stage, deferrableIds, db);

  const replan = replanDailyTasks({
    existingTasks: unlocked,
    newBudgetMinutes: effectiveBudget,
    isRestDay,
    planInput,
    nextVersion,
    actualMinutesToday,
  });
  if (!replan.ok) return fail('VALIDATION', replan.error);

  const [budgetBefore, settings] = await Promise.all([
    getEffectiveBudget(input.planDate, db),
    getPlannerSettings(db),
  ]);
  const weightsVersion = weightsVersionOf(settings?.priorityPolicy);

  const diff = buildDiff({
    planDate: input.planDate,
    newBudgetMinutes: budget.minutes,
    budgetBeforeMinutes: budgetBefore.minutes,
    locked,
    unlocked,
    actions: replan.actions,
    newTasks: replan.newTasks,
    backlog: replan.backlog,
    warnings: replan.warnings,
  });

  const snapshotInput: BuildPlanningSnapshotInput = {
    purpose: 'REPLAN',
    asOfDate: input.planDate,
    planDate: input.planDate,
    timeZone: resolvedTimeZone,
    horizonDays: 1,
    stageId: stage.id,
    budgetOverrideMinutes: budget.minutes,
    budgetOverrideIsRestDay: budget.isRestDay,
    existingTaskKeys: existingTasks.map((task) => task.id),
    actualMinutesToday,
    persist: false,
    db: db === prisma ? undefined : db,
  };
  const prepared = await buildPlanningSnapshot(snapshotInput);
  if (!prepared.ok) return fail(prepared.code, prepared.error);

  const tokens = fingerprintTokens({
    planDate: input.planDate,
    newBudgetMinutes: budget.minutes,
    isRestDay,
    weightsVersion,
    baselineReportId,
    existingTasks,
    actualMinutesToday,
    lockedTaskIds: [...lockedIds],
    actions: replan.actions,
    newTasks: replan.newTasks,
    snapshotInputHash: prepared.data.inputHash,
  });

  return ok({
    stageId: stage.id,
    baselineReportId,
    timeZone: resolvedTimeZone,
    budget,
    existingTasks,
    nextVersion,
    actualMinutesToday,
    diff,
    previewToken: tokens.previewToken,
    snapshotId: tokens.snapshotId,
    snapshotInputHash: prepared.data.inputHash,
    prepared: prepared.data,
    actions: replan.actions,
    newTasks: replan.newTasks,
    scheduledRetestIds: replan.scheduledRetestIds,
  });
}

class ReplanConflictError extends Error {
  constructor() {
    super('计划在预览后已变化');
    this.name = 'ReplanConflictError';
  }
}

class ReplanBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplanBudgetError';
  }
}

/**
 * 重排预览（dry-run，零写库）。
 *
 * @param input 计划日 / 新预算 / 是否休息日 / 锁定任务
 */
export async function previewReplan(
  input: ReplanPreviewInput,
): Promise<ActionResult<ReplanPreviewResult>> {
  const run = await runReplan(input);
  if (!run.ok) return fail(run.code, run.error);
  return ok({
    diff: run.data.diff,
    previewToken: run.data.previewToken,
    snapshotId: run.data.snapshotId,
  });
}

/**
 * 确认重排：重算 token → 校验 → 空版本拦截 → 幂等拦截 → 一次事务落库。
 *
 * @param input 预览输入 + 预览令牌 + 幂等键
 */
export async function confirmReplan(
  input: ConfirmReplanInput,
): Promise<ActionResult<{ version: number; applied: ReplanDiff['summary'] }>> {
  const run = await runReplan(input);
  if (!run.ok) return fail(run.code, run.error);
  const {
    baselineReportId: expectedBaselineReportId,
    timeZone,
    diff,
    previewToken,
    snapshotId: expectedSnapshotId,
    snapshotInputHash,
    prepared,
    newTasks,
  } = run.data;

  if (previewToken !== input.previewToken) {
    return fail('CONFLICT', '计划在预览后已变化，请刷新预览再确认');
  }
  if (!diff.hasChanges) {
    return fail('PRECONDITION', '没有可确认的变更（计划未变），禁止生成空版本');
  }

  const already = await prisma.planVersion.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
    select: { id: true },
  });
  if (already) return fail('CONFLICT', '该预览已确认过，请刷新预览再确认');

  if (snapshotInputHash !== prepared.inputHash) {
    return fail('CONFLICT', '计划快照输入已变化，请刷新预览再确认');
  }

  // 主材料映射是只读查询，必须在事务外取：事务内调全局 prisma 会另开连接，SQLite 死锁。
  const resourceMap = newTasks.length > 0 ? await primaryResourceMap() : {};

  try {
    const committed = await prisma.$transaction(async (tx) => {
      await acquireSqlitePlanningWriteLock(tx);
      const gate = await assertDiagnosticGate(tx, expectedBaselineReportId);
      if (!gate.ok) throw new ReplanConflictError();
      const rebuilt = await runReplan(input, timeZone, tx);
      if (!rebuilt.ok) {
        if (rebuilt.code === 'CONFLICT') throw new ReplanConflictError();
        throw new ReplanBudgetError(rebuilt.error);
      }
      if (rebuilt.data.previewToken !== previewToken
        || rebuilt.data.snapshotId !== expectedSnapshotId
        || rebuilt.data.snapshotInputHash !== snapshotInputHash) {
        throw new SqlitePlanningConflictError();
      }
      const {
        stageId,
        baselineReportId,
        budget,
        existingTasks,
        nextVersion,
        actualMinutesToday,
        diff,
        snapshotId,
        prepared,
        actions,
        newTasks,
        scheduledRetestIds,
      } = rebuilt.data;
      const moduleById = new Map(existingTasks.map((task) => [task.id, task.module]));
      const isRestDay = budget.isRestDay;
      const beforeSnapshot = JSON.stringify(
        existingTasks.map((task) => ({
          id: task.id,
          module: task.module,
          plannedMinutes: task.plannedMinutes,
          actualMinutes: task.actualMinutes,
          status: task.status,
        })),
      );
      const currentResourceMap = newTasks.length > 0 ? await primaryResourceMap(tx) : {};
      if (JSON.stringify(currentResourceMap) !== JSON.stringify(resourceMap)) {
        throw new ReplanConflictError();
      }
    const currentStage = await tx.stage.findUnique({ where: { id: stageId } });
    if (!currentStage || currentStage.status !== 'ACTIVE'
      || currentStage.code !== prepared.context.stage.code
      || currentStage.profileCode !== prepared.context.stage.profileCode
      || prepared.context.baselineReportId !== baselineReportId) {
      throw new ReplanConflictError();
    }
    const duplicate = await tx.planVersion.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      select: { id: true },
    });
    if (duplicate) throw new ReplanConflictError();
    const confirmedSnapshotId = await persistConfirmationSnapshotInTransaction(tx, prepared, {
      purpose: 'REPLAN', asOfDate: input.planDate, layer: 'DAY', snapshotId,
    });
    const currentRows = await tx.planTask.findMany({ where: { planDate: input.planDate } });
    const currentActual = await effectiveActualMinutesByTask(currentRows, tx);
    const currentFingerprint = currentRows.map((row) => ({
      ...mapToExistingTask(row),
      actualMinutes: currentActual.get(row.id) ?? 0,
    })).sort((a, b) => a.id.localeCompare(b.id));
    if (JSON.stringify(currentFingerprint) !== JSON.stringify([...existingTasks].sort((a, b) => a.id.localeCompare(b.id)))) {
      throw new ReplanConflictError();
    }

    const budgetValues = {
      plannedAvailableMinutes: budget.minutes,
      isRestDay,
      tierCode: budget.tierCode,
      budgetType: budget.budgetType,
      source: 'USER' as const,
      isInitialSuggestion: false,
    };
    await tx.dailyBudget.upsert({
      where: { date: input.planDate },
      create: { date: input.planDate, ...budgetValues },
      update: budgetValues,
    });
    const committedBudget = await getEffectiveBudget(input.planDate, tx);
    if (committedBudget.minutes !== budget.minutes || committedBudget.isRestDay !== isRestDay) {
      throw new ReplanConflictError();
    }

    const taskById = new Map(existingTasks.map((task) => [task.id, task]));
    const rawTaskById = new Map(currentRows.map((task) => [task.id, task]));
    // 逐条执行 replan 指令（与 v2.1 replan action 同口径）。
    for (const action of actions) {
      const task = taskById.get(action.taskId);
      const rawTask = rawTaskById.get(action.taskId);
      if (!task || !rawTask) throw new ReplanConflictError();
      const expectedWhere = {
        id: task.id,
        planDate: input.planDate,
        status: task.status,
        timerStatus: task.timerStatus ?? 'IDLE',
        timerVersion: task.timerVersion ?? 0,
        plannedMinutes: task.plannedMinutes,
        actualMinutes: rawTask.actualMinutes,
        planVersion: task.planVersion,
        movedToDate: task.movedToDate ?? null,
        movedCount: task.movedCount ?? 0,
        priority: task.priority,
        splittable: task.splittable,
        minChunkMinutes: task.minChunkMinutes,
      } as const;
      if (action.type === 'SHRINK') {
        const changed = await tx.planTask.updateMany({
          where: expectedWhere,
          data: {
            plannedMinutes: action.newPlannedMinutes,
            planVersion: nextVersion,
            rescheduleReason: input.reason ?? '预算变更后重新规划',
          },
        });
        if (changed.count !== 1) throw new ReplanConflictError();
      } else if (action.type === 'DEFER') {
        const changed = await tx.planTask.updateMany({
          where: expectedWhere,
          data: {
            status: 'DEFERRED',
            statusChangedAt: new Date(),
            deferReason: action.reason,
            rescheduleReason: input.reason ?? '预算变更后重新规划',
          },
        });
        if (changed.count !== 1) throw new ReplanConflictError();
        if (moduleById.get(action.taskId) === 'EVIDENCE_RETEST') {
          await tx.retestSchedule.updateMany({
            where: { planTaskId: action.taskId },
            data: { planTaskId: null },
          });
        }
      }
    }

    // 批量创建新任务（不删除旧任务，保护 StudySession 级联）。
    if (newTasks.length > 0) {
      await tx.planTask.createMany({
        data: newTasks.map((spec) => ({
          stageId,
          planDate: input.planDate,
          module: spec.module,
          skill: spec.skill,
          plannedMinutes: spec.plannedMinutes,
          actualMinutes: 0,
          status: 'TODO',
          sortOrder: spec.sortOrder,
          track: spec.track,
          primarySkill: spec.primarySkill,
          priority: spec.priority,
          sourceKind: spec.sourceKind,
          splittable: spec.splittable,
          minChunkMinutes: spec.minChunkMinutes,
          planVersion: spec.planVersion,
          originalScheduledDate: input.planDate,
          rescheduleReason: input.reason ?? '预算变更后重新规划',
          resourceId: SKILL_TO_SUBJECT[spec.skill]
            ? (resourceMap[SKILL_TO_SUBJECT[spec.skill] as string] ?? null)
            : null,
          note: spec.rationale,
        })),
      });

      // v2.2：重排新增的复测任务同样要回写排期关联。
      if (scheduledRetestIds.length > 0) {
        const retestTask = await tx.planTask.findFirst({
          where: { planDate: input.planDate, planVersion: nextVersion, module: 'EVIDENCE_RETEST' },
          select: { id: true },
        });
        if (retestTask) {
          await tx.retestSchedule.updateMany({
            where: { id: { in: scheduledRetestIds }, status: 'PENDING' },
            data: { planTaskId: retestTask.id },
          });
        }
      }
    }

    const activeRows = await tx.planTask.findMany({
      where: { planDate: input.planDate, status: { notIn: ['CANCELLED', 'DEFERRED'] } },
      orderBy: { sortOrder: 'asc' },
    });
    const actualByTask = await effectiveActualMinutesByTask(activeRows, tx);
    const taskActualMinutes = activeRows.reduce(
      (sum, task) => sum + Math.max(0, actualByTask.get(task.id) ?? 0),
      0,
    );
    const nonTaskActualMinutes = Math.max(0, actualMinutesToday - taskActualMinutes);
    const committedMinutes = activeRows.reduce(
      (sum, task) => sum + reservedMinutesForTask(task, actualByTask.get(task.id) ?? 0),
      nonTaskActualMinutes,
    );
    if (committedMinutes > committedBudget.minutes) {
      throw new ReplanBudgetError(`重排后有效任务共 ${committedMinutes} 分钟，超过预算 ${committedBudget.minutes} 分钟`);
    }

    // 写一条 REPLAN 版本（幂等键唯一，token 失效则到不了这里）。
    await tx.planVersion.create({
      data: {
        planDate: input.planDate,
        version: nextVersion,
        changeSource: 'REPLAN',
        reason: input.reason ?? '预算变更后重新规划',
        budgetMinutes: committedBudget.minutes,
        actualMinutesAtChange: actualMinutesToday,
        beforeSnapshot,
        afterSnapshot: JSON.stringify({
          summary: diff.summary,
          entries: diff.entries,
          taskIds: activeRows.map((task) => task.id),
          selectedTasks: activeRows.map((task) => ({
            id: task.id, title: task.note ?? task.module,
            minutes: task.plannedMinutes, priority: task.priority, sourceKind: task.sourceKind,
          })),
          excludedTasks: diff.entries.filter((entry) => entry.kind === 'REMOVE'),
          carryover: null,
          totalMinutes: committedMinutes,
          layer: 'DAY',
          snapshotId: confirmedSnapshotId,
          ruleVersion: prepared.ruleVersion,
          weightsVersion: prepared.weightsVersion,
          baselineReportId,
          budgetMinutes: committedBudget.minutes,
          candidateSources: [...new Set(prepared.context.candidates.map((candidate) => candidate.sourceKind))],
          scoringFactors: [...new Set(prepared.context.decisions.flatMap((decision) => Object.keys(decision.factors)))],
          confirmedAt: new Date().toISOString(),
          idempotencyKey: input.idempotencyKey,
        }),
        idempotencyKey: input.idempotencyKey,
        snapshotId: confirmedSnapshotId,
        layer: 'DAY',
      },
    });
    return { version: nextVersion, applied: diff.summary };
    },
    { maxWait: 10_000, timeout: 30_000 });
    return ok(committed);
  } catch (error) {
    if (error instanceof SqlitePlanningConflictError || error instanceof PlanningSnapshotIdentityError) {
      return fail('CONFLICT', error.message);
    }
    if (error instanceof ReplanConflictError) {
      return fail('CONFLICT', '计划在预览后已变化，请刷新预览再确认');
    }
    if (error instanceof ReplanBudgetError) return fail('PRECONDITION', error.message);
    if (typeof error === 'object' && error !== null && 'code' in error
      && ['P2002', 'P2028'].includes((error as { code?: unknown }).code as string)) {
      console.error('重排确认数据库冲突', { code: (error as { code?: unknown }).code });
      return fail('CONFLICT', '重排确认发生并发冲突，请刷新预览后重试');
    }
    throw error;
  }
}
