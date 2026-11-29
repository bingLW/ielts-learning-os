/**
 * T07 AC-9 主证据 —— 验收 ⑥–⑧。
 *
 * - ⑥ 未确认草稿零 `PlanTask`（预览不落库的 action 侧证明）
 * - ⑦ 确认后 `changeSource ∈ {GENERATE, MANUAL_ADJUST}`
 * - ⑧ `PlanVersion.beforeSnapshot/afterSnapshot` 均可 JSON 解析
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import { createDiagnosticBaselineFixture } from '@/lib/__tests__/helpers/diagnosticBaseline';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const { prisma, cleanup } = await createTestDb();

const { generatePlanPreviewAction, confirmPlanVersionAction, saveDraftAction, promoteCandidateAction } = await import('@/lib/actions/planner');

const AS_OF = '2026-11-25';
const STAGE_ID = 'stage-confirm';
const INPUT = { purpose: 'GENERATE' as const, asOfDate: AS_OF, horizonDays: 1, stageId: STAGE_ID };

/** ⑧ 用独立基准日，避免与 ⑦ 的同输入快照复用成同一个 previewToken（会撞幂等键）。 */
const INPUT_ALT = { purpose: 'GENERATE' as const, asOfDate: '2026-11-26', horizonDays: 1, stageId: STAGE_ID };
const INPUT_OVERRIDE = { purpose: 'GENERATE' as const, asOfDate: '2026-11-27', horizonDays: 1, stageId: STAGE_ID };

beforeAll(async () => {
  await createDiagnosticBaselineFixture(prisma, { active: true });
  await prisma.stage.create({
    data: {
      id: STAGE_ID,
      code: 'S3_B1_IELTS',
      nameZh: '确认测试阶段',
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
    data: { date: '2026-11-27', plannedAvailableMinutes: 90, isRestDay: false, source: 'USER' },
  });
  await prisma.dailyBudget.create({
    data: { date: '2026-11-30', plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
  });
  await prisma.learningGoal.create({
    data: { goalType: 'GENERAL_ENGLISH', name: '通用英语', status: 'ACTIVE', targetValue: 'B2' },
  });
});

afterAll(async () => {
  await prisma.$disconnect();
  cleanup();
});

describe('T07 确认/版本 action（AC-9）', () => {
  it('⑥ 未确认草稿零 PlanTask', async () => {
    const preview = await generatePlanPreviewAction(INPUT);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    // 预览已产出草稿，但还没确认 → 零 PlanTask
    expect(await prisma.planTask.count()).toBe(0);
  });

  it('⑦ 确认后 changeSource ∈ {GENERATE, MANUAL_ADJUST}', async () => {
    const preview = await generatePlanPreviewAction(INPUT);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    const confirm = await confirmPlanVersionAction({
      ...INPUT,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(confirm.ok).toBe(true);
    if (!confirm.ok) return;

    const versions = await prisma.planVersion.findMany();
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      expect(['GENERATE', 'MANUAL_ADJUST']).toContain(version.changeSource);
    }
  });

  it('⑨ 预览预算 60、确认预算 90 返回 CONFLICT 且零写入', async () => {
    const preview = await generatePlanPreviewAction({ ...INPUT_OVERRIDE, budgetOverrideMinutes: 60 });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    const tasksBefore = await prisma.planTask.count();
    const versionsBefore = await prisma.planVersion.count();

    const confirm = await confirmPlanVersionAction({
      ...INPUT_OVERRIDE,
      budgetOverrideMinutes: 90,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(confirm.ok).toBe(false);
    if (confirm.ok) return;
    expect(confirm.code).toBe('CONFLICT');
    expect(await prisma.planTask.count()).toBe(tasksBefore);
    expect(await prisma.planVersion.count()).toBe(versionsBefore);
  });

  it('⑧ PlanVersion.beforeSnapshot / afterSnapshot 均可 JSON 解析', async () => {
    const preview = await generatePlanPreviewAction(INPUT_ALT);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;

    const confirm = await confirmPlanVersionAction({
      ...INPUT_ALT,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(confirm.ok).toBe(true);
    if (!confirm.ok) return;

    // 头版本（带 snapshotId）承载前后快照
    const header = await prisma.planVersion.findUnique({ where: { id: confirm.data.versionId } });
    expect(header).not.toBeNull();

    const before = JSON.parse(header!.beforeSnapshot ?? 'null');
    const after = JSON.parse(header!.afterSnapshot ?? 'null');
    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(typeof before).toBe('object');
    expect(typeof after).toBe('object');
  });

  it('已保存草稿绑定预算与快照身份，未绑定草稿的旧预览不能静默复用', async () => {
    const input = { ...INPUT, asOfDate: '2026-11-29', budgetOverrideMinutes: 45 };
    const saved = await saveDraftAction(input);
    expect(saved.ok, saved.ok ? undefined : saved.error).toBe(true);
    if (!saved.ok) return;
    const draft = await prisma.planningSnapshot.findUniqueOrThrow({ where: { id: saved.data.draftId } });
    expect(JSON.parse(draft.budgetJson ?? '{}')).toMatchObject({ minutes: 45 });
    const savedAgain = await saveDraftAction({ ...input, draftId: saved.data.draftId });
    expect(savedAgain, savedAgain.ok ? undefined : savedAgain.error).toEqual(saved);

    const unboundPreview = await generatePlanPreviewAction(input);
    expect(unboundPreview.ok).toBe(true);
    if (!unboundPreview.ok) return;
    expect(unboundPreview.data.snapshotId).not.toBe(saved.data.draftId);
    const versionsBefore = await prisma.planVersion.count();
    const unboundConfirm = await confirmPlanVersionAction({
      ...input,
      snapshotId: unboundPreview.data.snapshotId,
      previewToken: unboundPreview.data.previewToken,
    });
    expect(unboundConfirm).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await prisma.planVersion.count()).toBe(versionsBefore);

    const preview = await generatePlanPreviewAction({ ...input, draftId: saved.data.draftId });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.snapshotId).toBe(saved.data.draftId);
    const mismatched = await confirmPlanVersionAction({
      ...input,
      draftId: 'different-draft',
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(mismatched).toMatchObject({ ok: false, code: 'CONFLICT' });

    const confirmed = await confirmPlanVersionAction({
      ...input,
      draftId: saved.data.draftId,
      snapshotId: preview.data.snapshotId,
      previewToken: preview.data.previewToken,
    });
    expect(confirmed.ok, confirmed.ok ? undefined : confirmed.error).toBe(true);
    if (!confirmed.ok) return;
    const version = await prisma.planVersion.findUniqueOrThrow({ where: { id: confirmed.data.versionId } });
    expect(version.snapshotId).toBe(saved.data.draftId);
    expect(version.budgetMinutes).toBe(45);
  });

  it('草稿候选优先级提升进入重新预览与确认，旧预览令牌失效', async () => {
    const input = { ...INPUT, asOfDate: '2026-11-30' };
    const saved = await saveDraftAction(input);
    expect(saved.ok, saved.ok ? undefined : saved.error).toBe(true);
    if (!saved.ok) return;
    const draftId = saved.data.draftId;
    const beforePromotion = await generatePlanPreviewAction({ ...input, draftId });
    expect(beforePromotion.ok, beforePromotion.ok ? undefined : beforePromotion.error).toBe(true);
    if (!beforePromotion.ok) return;
    const scheduled = beforePromotion.data.days.flatMap((day) => day.tasks)
      .find((task) => task.candidateKey && task.priority !== 'P0');
    expect(scheduled?.candidateKey).toBeTruthy();
    if (!scheduled?.candidateKey) return;
    const candidate = await prisma.taskCandidate.findFirstOrThrow({
      where: { snapshotId: draftId, candidateKey: scheduled.candidateKey },
      include: { decision: true },
    });
    expect(candidate.decision).not.toBeNull();
    const promoted = await promoteCandidateAction({ candidateId: candidate.id, priority: 'P0' });
    expect(promoted.ok, promoted.ok ? undefined : promoted.error).toBe(true);

    const versionsBefore = await prisma.planVersion.count();
    const stale = await confirmPlanVersionAction({
      ...input, draftId, snapshotId: beforePromotion.data.snapshotId,
      previewToken: beforePromotion.data.previewToken,
    });
    expect(stale).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(await prisma.planVersion.count()).toBe(versionsBefore);

    const fresh = await generatePlanPreviewAction({ ...input, draftId });
    expect(fresh.ok, fresh.ok ? undefined : fresh.error).toBe(true);
    if (!fresh.ok) return;
    const freshTask = fresh.data.days.flatMap((day) => day.tasks)
      .find((task) => task.candidateKey === scheduled.candidateKey);
    expect(freshTask).toMatchObject({ priority: 'P0', explanation: { priority: 'P0' } });
    const confirmed = await confirmPlanVersionAction({
      ...input, draftId, snapshotId: fresh.data.snapshotId, previewToken: fresh.data.previewToken,
    });
    expect(confirmed.ok, confirmed.ok ? undefined : confirmed.error).toBe(true);
    if (!confirmed.ok) return;
    const written = await prisma.planTask.findFirstOrThrow({
      where: { planVersion: confirmed.data.version, candidateId: candidate.id },
    });
    expect(JSON.parse(written.decisionJson ?? '{}')).toMatchObject({ priority: 'P0' });
    expect((await prisma.taskPriorityDecision.findUniqueOrThrow({ where: { candidateId: candidate.id } })).priority).toBe('P0');
  });
});
