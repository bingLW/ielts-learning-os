/**
 * `buildPlanningSnapshot` 的集成测试（T02 ⑬⑭ + ⑨ 的落库侧断言）。
 *
 * 三条硬要求：
 * - **⑬ 幂等**：同 `(purpose, asOfDate)` 同输入二次调用 → `reused=true`，`PlanningSnapshot` 行数不变；
 * - **⑭ 缺阶段阻断**：没有 ACTIVE 阶段 → `fail('PRECONDITION')`，且不允许写任何快照行；
 * - **⑨ 落库侧**：`SkillGap` 表**没有** `stale` / `staleFlag` 列（`stale` 是派生 DTO 字段）。
 *
 * 另外钉一条约束⑦：`inputHash` 与落库 JSON 必须来自**同一个归一化对象** ——
 * 两次调用后快照行里的 `budgetJson` 必须逐字相同（如果落库写原值、哈希写归一值，
 * 这里会出现「hash 相同、内容不同」）。
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays } from '@/lib/date';
import { WEAKNESS_MIN_QUESTIONS } from '@/lib/constants';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import { createDiagnosticBaselineFixture } from '@/lib/__tests__/helpers/diagnosticBaseline';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const { prisma, cleanup } = await createTestDb();

const { buildPlanningSnapshot } = await import('@/lib/services/planningSnapshot');

const AS_OF = '2025-10-20';
const TIME_ZONE = 'UTC';

beforeAll(async () => {
  await prisma.planningSnapshot.deleteMany({});
  await prisma.skillProfile.deleteMany({});
  await prisma.evidenceRecord.deleteMany({});
  /**
   * **目标行必须自己建，不能依赖外部种子**（`41 §10.1`）。
   *
   * 不建的话 `goalRow` 取到的是库里恰好存在（或不存在）的那条 ACTIVE 目标，
   * 于是"`parseSkillTargets` 有没有丢掉 `null`"这件事**根本没被执行** ——
   * 删掉调用点那道 `.filter` 也观测不到差别（`41 §1.9` A-3 第 2 层：
   * 变异没打中被测代码）。
   *
   * `minReading: 7` 其余 `null` 是**真实形状**：用户建档时往往只填关心的那一两项。
   * 这条夹具是唯一能区分「`parseSkillTargets` 丢掉 null」与「调用点先 `.filter`」的输入。
   */
  await prisma.learningGoal.deleteMany({});
  await prisma.learningGoal.create({
    data: {
      goalType: 'IELTS',
      name: '集成测试目标（只填阅读）',
      status: 'ACTIVE',
      targetValue: '6.5',
      targetDate: '2026-06-01',
      minReading: 7,
      minListening: null,
      minWriting: null,
      minSpeaking: null,
    },
  });
});

afterAll(async () => {
  await prisma.planningSnapshot.deleteMany({});
  await prisma.$disconnect();
  cleanup();
});

/** 确保有 ACTIVE 阶段。 */
async function ensureStage(): Promise<void> {
  const stage = await prisma.stage.findFirst({ where: { status: 'ACTIVE' } });
  if (stage) return;
  await prisma.stage.create({
    data: { code: 'S3_B1_IELTS', nameZh: 'B1→IELTS 过渡', estDaysMin: 30, status: 'ACTIVE', sortOrder: 0 },
  });
}

describe('⑬ 同 inputHash 二次调用 → 复用，不新建快照行', () => {
  it('第二次返回 reused=true，PlanningSnapshot 行数不变，且落库 JSON 逐字相同', async () => {
    await ensureStage();

    const first = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 7 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.reused).toBe(false);

    const rowsAfterFirst = await prisma.planningSnapshot.count();
    const before = await prisma.planningSnapshot.findUnique({
      where: { id: first.data.snapshotId },
      select: { budgetJson: true, configJson: true, inputHash: true },
    });

    const second = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 7 });
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    expect(second.data.reused, '同输入同规则 → 必须复用').toBe(true);
    expect(second.data.snapshotId).toBe(first.data.snapshotId);
    expect(second.data.inputHash).toBe(first.data.inputHash);
    expect(await prisma.planningSnapshot.count(), '不应新增行').toBe(rowsAfterFirst);

    const after = await prisma.planningSnapshot.findUnique({
      where: { id: first.data.snapshotId },
      select: { budgetJson: true, configJson: true, inputHash: true },
    });
    expect(after).toEqual(before);
  });

  it('改视野（horizonDays）→ 换 hash、新建一行（输入确实变了）', async () => {
    await ensureStage();
    const before = await prisma.planningSnapshot.count();
    const wider = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 30 });
    expect(wider.ok).toBe(true);
    if (!wider.ok) return;
    expect(wider.data.reused).toBe(false);
    expect(await prisma.planningSnapshot.count()).toBe(before + 1);
  });

  it('显式预算进入快照 hash 与 budgetJson，但快照装配不写 DailyBudget', async () => {
    await ensureStage();
    const date = '2025-10-21';
    await prisma.dailyBudget.upsert({
      where: { date },
      create: { date, plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
      update: { plannedAvailableMinutes: 60, isRestDay: false, source: 'USER' },
    });
    try {
      const baseline = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: date, timeZone: TIME_ZONE, horizonDays: 1 });
      const explicit = await buildPlanningSnapshot({
        purpose: 'GENERATE', asOfDate: date, timeZone: TIME_ZONE, horizonDays: 1, budgetOverrideMinutes: 15,
      });
      expect(baseline.ok, baseline.ok ? undefined : baseline.error).toBe(true);
      expect(explicit.ok, explicit.ok ? undefined : explicit.error).toBe(true);
      if (!baseline.ok || !explicit.ok) return;

      expect(explicit.data.context.budgetDays[0]).toMatchObject({ date, minutes: 15, isRestDay: false });
      expect(explicit.data.inputHash).not.toBe(baseline.data.inputHash);
      const row = await prisma.planningSnapshot.findUniqueOrThrow({ where: { id: explicit.data.snapshotId } });
      expect(JSON.parse(row.budgetJson ?? '{}')).toMatchObject({ minutes: 15, isRestDay: false, source: 'USER' });
      expect(await prisma.dailyBudget.findUniqueOrThrow({ where: { date } })).toMatchObject({
        plannedAvailableMinutes: 60, isRestDay: false, source: 'USER',
      });
    } finally {
      await prisma.dailyBudget.deleteMany({ where: { date } });
    }
  });

  it('传入事务客户端时快照与解释行写入同一事务，回滚后零残留', async () => {
    await ensureStage();
    const date = '2025-10-22';
    const rollback = new Error('rollback snapshot transaction fixture');
    let snapshotId: string | undefined;

    await expect(prisma.$transaction(async (tx) => {
      const result = await buildPlanningSnapshot({
        purpose: 'GENERATE',
        asOfDate: date,
        timeZone: TIME_ZONE,
        horizonDays: 1,
        persist: true,
        db: tx,
      });
      expect(result.ok, result.ok ? undefined : result.error).toBe(true);
      if (!result.ok) throw new Error(result.error);
      snapshotId = result.data.snapshotId;
      expect(await tx.planningSnapshot.count({ where: { id: snapshotId } })).toBe(1);
      throw rollback;
    })).rejects.toBe(rollback);

    if (!snapshotId) throw new Error('事务内快照未返回 ID');
    expect(await prisma.planningSnapshot.count({ where: { id: snapshotId } })).toBe(0);
    expect(await prisma.skillGap.count({ where: { snapshotId } })).toBe(0);
    expect(await prisma.taskCandidate.count({ where: { snapshotId } })).toBe(0);
  });
});

describe('⑭ 首次使用的 S0 预览与缺 Stage 阻断', () => {
  it('没有 ACTIVE 阶段时使用未激活的 S0_PREP 预览，且不自动激活阶段', async () => {
    const saved = await prisma.stage.findMany({ where: { status: 'ACTIVE' } });
    await prisma.stage.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'NOT_STARTED' } });
    const s0 = await prisma.stage.upsert({
      where: { code: 'S0_PREP' },
      create: { code: 'S0_PREP', nameZh: '准备阶段', estDaysMin: 7, status: 'NOT_STARTED', profileCode: 'PREPARATION' },
      update: { status: 'NOT_STARTED' },
    });

    const before = await prisma.planningSnapshot.count();
    const result = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 7 });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.context.stage.code).toBe('S0_PREP');
    expect(await prisma.stage.findUniqueOrThrow({ where: { id: s0.id } })).toMatchObject({ status: 'NOT_STARTED' });
    expect(await prisma.planningSnapshot.count()).toBe(before + 1);

    for (const row of saved) {
      await prisma.stage.update({ where: { id: row.id }, data: { status: 'ACTIVE' } });
    }
  });

  it('S0 也不存在时阻断且不写快照', async () => {
    const saved = await prisma.stage.findMany({ where: { status: 'ACTIVE' } });
    const s0 = await prisma.stage.findUnique({ where: { code: 'S0_PREP' } });
    await prisma.stage.updateMany({ where: { status: 'ACTIVE' }, data: { status: 'NOT_STARTED' } });
    if (s0) await prisma.stage.delete({ where: { id: s0.id } });

    const before = await prisma.planningSnapshot.count();
    const result = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 7 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('PRECONDITION');
    expect(await prisma.planningSnapshot.count()).toBe(before);

    if (s0) await prisma.stage.create({ data: s0 });
    for (const row of saved) {
      await prisma.stage.update({ where: { id: row.id }, data: { status: 'ACTIVE' } });
    }
  });
});

describe('⑨ 落库侧：SkillGap 没有 stale / staleFlag 列', () => {
  it('PRAGMA table_info("SkillGap") 里不存在 stale / staleFlag', async () => {
    const columns = await prisma.$queryRawUnsafe<{ name: string }[]>(
      'PRAGMA table_info("SkillGap")',
    );
    const names = columns.map((row) => row.name);
    expect(names).not.toContain('stale');
    expect(names).not.toContain('staleFlag');
    // 派生 stale 的两个输入必须都在
    expect(names).toContain('freshnessDays');
    expect(names).toContain('confidence');
  });
});

describe('落库内容与 hash 同源（约束⑦）', () => {
  it('每个维度在 SkillGap 里只有一行（唯一键不含 kind）', async () => {
    await ensureStage();
    const result = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 7 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const rows = await prisma.skillGap.findMany({
      where: { snapshotId: result.data.snapshotId },
      select: { skill: true, subskill: true, kind: true, dimensionKind: true },
    });
    const keys = rows.map((row) => `${row.dimensionKind}|${row.skill}|${row.subskill}`);
    expect(new Set(keys).size, '同一维度只允许一个裁决').toBe(keys.length);
  });
});

describe('端到端：真实装配路径下的缺口不能被 S6 静默抑制', () => {
  it('20 条 A0 证据、5 天前、HIGH 置信度 → 出现在 gaps 里（不是"暂无缺口"）', async () => {
    await ensureStage();
    await prisma.skillGap.deleteMany({});
    await prisma.planningSnapshot.deleteMany({});
    await prisma.studyRecord.deleteMany({});
    await prisma.evidenceRecord.deleteMany({});
    await prisma.skillProfile.deleteMany({});

    await prisma.skillProfile.create({
      data: { skill: 'READING', confidence: 'HIGH', direction: 'WEAK' },
    });
    const stage = await prisma.stage.findFirstOrThrow({ where: { status: 'ACTIVE' } });
    await prisma.studyRecord.create({
      data: {
        stageId: stage.id,
        recordDate: AS_OF,
        skill: 'READING',
        content: '真实答题记录',
        totalQuestions: 20,
        correctQuestions: 4,
      },
    });
    await prisma.studyRecord.create({
      data: {
        stageId: stage.id,
        recordDate: AS_OF,
        skill: 'LISTENING',
        content: '对照答题记录',
        totalQuestions: 20,
        correctQuestions: 16,
      },
    });
    const recent = new Date(`${AS_OF}T00:00:00.000Z`);
    for (let index = 0; index < 20; index += 1) {
      await prisma.evidenceRecord.create({
        data: {
          skill: 'READING',
          evidenceType: 'PRACTICE',
          assistanceLevel: 'A0',
          score: 2,
          outputText: '阅读作答与评分依据',
          conditionJson: JSON.stringify({ toolsAllowed: [] }),
          createdAt: recent,
        },
      });
    }

    const result = await buildPlanningSnapshot({
      purpose: 'GENERATE',
      asOfDate: AS_OF,
      timeZone: TIME_ZONE,
      horizonDays: 7,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const rows = await prisma.skillGap.findMany({
      where: { snapshotId: result.data.snapshotId, skill: 'READING' },
      select: { kind: true, severity: true },
    });
    expect(rows, '真实缺口不能被当成"没有缺口"').toHaveLength(1);
    expect(rows[0].kind).toBe('GAP');
    expect(rows[0].severity).toBeGreaterThan(0.15);
  });
});

describe('目标装配（A-4）：`parseSkillTargets` 自己丢掉 `null`，不靠调用点 pre-filter', () => {
  it('`skillTargets` 恰好只有真正设了目标的那一科；缺键 ≠ 值 0', async () => {
    const result = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 7 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const targets = result.data.context.goal?.skillTargets;
    expect(targets).toEqual({ READING: 7 });
    // 三条 `null` 不许变成三个 0 —— 0 会被读侧当成"目标 0 分，已完全达标"
    expect('LISTENING' in (targets ?? {})).toBe(false);
    expect('WRITING' in (targets ?? {})).toBe(false);
    expect('SPEAKING' in (targets ?? {})).toBe(false);
  });
});

describe('首次主目标决定正式规划轨道', () => {
  afterEach(async () => {
    await prisma.learningGoal.deleteMany();
    await prisma.learnerProfile.deleteMany();
    await prisma.learningGoal.create({
      data: {
        goalType: 'IELTS',
        name: '集成测试目标（只填阅读）',
        status: 'ACTIVE',
        targetValue: '6.5',
        targetDate: '2026-06-01',
        minReading: 7,
      },
    });
  });

  it.each([
    ['GENERAL', 'GENERAL_ENGLISH', 'GENERAL_ENGLISH', 'B2'],
    ['WORK_STUDY', 'GENERAL_ENGLISH', 'GENERAL_ENGLISH', 'B2'],
    ['IELTS', 'IELTS', 'IELTS_PREPARATION', '6.5'],
    ['MEDIATED', 'ENGLISH_MEDIATED_LEARNING', 'ENGLISH_MEDIATED_LEARNING', null],
  ] as const)('%s 只激活对应目标并按正确轨道装配', async (primaryGoal, goalType, track, targetValue) => {
    await ensureStage();
    await prisma.learningGoal.deleteMany();
    await prisma.learnerProfile.deleteMany();
    await prisma.learningGoal.createMany({
      data: [
        { goalType: 'GENERAL_ENGLISH', name: '通用英语', status: 'ACTIVE', targetValue: 'B2' },
        { goalType: 'IELTS', name: '雅思', status: 'ACTIVE', targetValue: '7.0' },
        { goalType: 'ENGLISH_MEDIATED_LEARNING', name: '媒介学习', status: 'ACTIVE' },
      ],
    });
    await prisma.learningGoal.updateMany({
      where: { goalType: { not: goalType } },
      data: { status: 'PAUSED' },
    });
    await prisma.learningGoal.update({
      where: { goalType },
      data: { status: 'ACTIVE', targetValue },
    });
    await prisma.learnerProfile.create({
      data: {
        id: 'default',
        goalsJson: JSON.stringify([primaryGoal]),
        backgroundJson: JSON.stringify({ primaryGoal, examType: primaryGoal === 'IELTS' ? 'ACADEMIC' : 'UNCERTAIN' }),
      },
    });

    const result = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 1, persist: false });
    expect(result.ok, result.ok ? undefined : result.error).toBe(true);
    if (!result.ok) return;
    expect(result.data.context.goal).toMatchObject({ track, targetValue });
    expect(await prisma.learningGoal.count({ where: { status: 'ACTIVE' } })).toBe(1);
  });

  it('尚未选择主目标且三条种子目标均暂停时不冒充 ACTIVE 目标', async () => {
    await ensureStage();
    await prisma.learningGoal.deleteMany();
    await prisma.learnerProfile.deleteMany();
    await prisma.learningGoal.createMany({
      data: [
        { goalType: 'GENERAL_ENGLISH', name: '通用英语', status: 'PAUSED', targetValue: 'B2' },
        { goalType: 'IELTS', name: '雅思', status: 'PAUSED' },
        { goalType: 'ENGLISH_MEDIATED_LEARNING', name: '媒介学习', status: 'PAUSED' },
      ],
    });
    const result = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 1, persist: false });
    expect(result.ok, result.ok ? undefined : result.error).toBe(true);
    if (!result.ok) return;
    expect(result.data.context.goal).toBeNull();
  });
});

describe('规划快照证据有效性与独立性', () => {
  it('排除归档、未来、无效、技术失败、损坏条件、非法评分和无依据样本', async () => {
    await ensureStage();
    await prisma.evidenceRecord.deleteMany();
    const base = {
      skill: 'READING',
      evidenceType: 'PRACTICE',
      assistanceLevel: 'A0',
      score: 2,
      outputText: '有效阅读作答',
      conditionJson: JSON.stringify({ toolsAllowed: [] }),
      createdAt: new Date(`${AS_OF}T10:00:00.000Z`),
    };
    const invalidCases = [
      ['归档', { archivedAt: new Date(`${AS_OF}T11:00:00.000Z`) }],
      ['未来', { createdAt: new Date(`${addDays(AS_OF, 1)}T00:00:00.000Z`) }],
      ['无效标记', { conditionJson: JSON.stringify({ toolsAllowed: [], invalid: true }) }],
      ['中止标记', { conditionJson: JSON.stringify({ toolsAllowed: [], aborted: true }) }],
      ['技术失败', { conditionJson: JSON.stringify({ status: 'INVALID' }) }],
      ['条件损坏', { conditionJson: '{broken' }],
      ['工具条件损坏', { conditionJson: JSON.stringify({ toolsAllowed: 'none' }) }],
      ['非法评分', { score: 6 }],
      ['缺少依据', { outputText: null }],
      ['辅助样本', { evidenceType: 'ASSISTED' }],
      ['未评分', { score: null }],
    ] as const;

    for (const [label, overrides] of invalidCases) {
      await prisma.evidenceRecord.deleteMany();
      await prisma.evidenceRecord.create({ data: { ...base, ...overrides } });
      const result = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 1, persist: false });
      expect(result.ok, result.ok ? undefined : result.error).toBe(true);
      if (!result.ok) return;
      const reading = [...result.data.context.gaps, ...result.data.context.uncertainties, ...result.data.context.unknowns]
        .find((row) => row.skill === 'READING');
      expect(reading, label).toMatchObject({ evidenceCount: 0, independentCount: 0, evidenceQuestions: 0 });
      expect(result.data.context.validation.missing.some((row) => row.key === 'EVIDENCE'), label).toBe(true);
    }

    await prisma.evidenceRecord.deleteMany();
    await prisma.evidenceRecord.createMany({
      data: [base, { ...base, conditionJson: null }],
    });
    const valid = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 1, persist: false });
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;
    const reading = [...valid.data.context.gaps, ...valid.data.context.uncertainties, ...valid.data.context.unknowns]
      .find((row) => row.skill === 'READING');
    expect(reading).toMatchObject({ evidenceCount: 2, evidenceQuestions: 2, independentCount: 1 });
    expect(valid.data.context.validation.missing.some((row) => row.key === 'EVIDENCE')).toBe(false);
  });
});

describe('P1-1 历史实际耗时校准（仅日拆分真值）', () => {
  it('完成且非异常的在窗 session 才校准；模型/规则版本随决策快照落库', async () => {
    await ensureStage();
    await prisma.studySession.deleteMany({});
    await prisma.planningSnapshot.deleteMany({});
    const prompt = await prisma.speakingPrompt.create({
      data: { taskType: 'TOPIC_MONOLOGUE', title: '估时校准口语题', prompt: 'Talk for two minutes.', active: true },
    });
    const before = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 1 });
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    const beforeCandidate = await prisma.taskCandidate.findFirstOrThrow({
      where: { snapshotId: before.data.snapshotId, sourceRef: `speaking:${prompt.id}` },
      include: { decision: true },
    });
    expect(JSON.parse(beforeCandidate.decision!.factorsJson).meta.estimate).toMatchObject({
      basis: 'ESTIMATE', sampleCount: 0, modelVersion: 'estimate-range-v2.7.1', ruleVersion: 'v2.7.2',
    });

    async function session(input: {
      terminatedReason: 'COMPLETED' | 'PAUSED';
      anomalyFlag: boolean;
      date: string;
      splits: number[];
    }) {
      const row = await prisma.studySession.create({
        data: {
          startedAt: new Date(`${input.date}T10:00:00.000Z`),
          endedAt: new Date(`${input.date}T11:00:00.000Z`),
          activeMinutes: input.splits.reduce((sum, minutes) => sum + minutes, 0),
          terminatedReason: input.terminatedReason,
          sessionDate: input.date,
          skill: 'SPEAKING',
          anomalyFlag: input.anomalyFlag,
          daySplits: {
            create: input.splits.map((minutes, index) => ({
              date: addDays(input.date, index), minutes,
            })),
          },
        },
      });
      return row;
    }
    await session({ terminatedReason: 'COMPLETED', anomalyFlag: false, date: '2025-10-18', splits: [5, 5] });
    await session({ terminatedReason: 'COMPLETED', anomalyFlag: false, date: '2025-10-19', splits: [10, 10] });
    await session({ terminatedReason: 'COMPLETED', anomalyFlag: false, date: '2025-10-19', splits: [20, 20] });
    await session({ terminatedReason: 'COMPLETED', anomalyFlag: true, date: '2025-10-20', splits: [1000] });
    await session({ terminatedReason: 'PAUSED', anomalyFlag: false, date: '2025-10-20', splits: [1000] });
    await session({ terminatedReason: 'COMPLETED', anomalyFlag: false, date: '2025-01-01', splits: [1000] });

    const after = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: '2025-10-21', timeZone: TIME_ZONE, horizonDays: 1 });
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    const calibrated = await prisma.taskCandidate.findFirstOrThrow({
      where: { snapshotId: after.data.snapshotId, sourceRef: `speaking:${prompt.id}` },
      include: { decision: true },
    });
    expect(calibrated.estMinutes).toBe(20);
    expect(calibrated.minMinutes).toBe(20);
    expect(JSON.parse(calibrated.decision!.factorsJson).meta.estimate).toEqual({
      pointMinutes: 20, minMinutes: 15, maxMinutes: 30, basis: 'CALIBRATED',
      modelVersion: 'estimate-range-v2.7.1', ruleVersion: 'v2.7.2', sampleCount: 3,
      calibrationKey: 'skill:SPEAKING',
    });
    const config = JSON.parse((await prisma.planningSnapshot.findUniqueOrThrow({
      where: { id: after.data.snapshotId },
    })).configJson ?? '{}');
    expect(config).toMatchObject({
      estimateModelVersion: 'estimate-range-v2.7.1', estimateMinSamples: 3, estimateWindowDays: 90,
    });

    // 后来新增异常/未完成样本不得回写旧快照。
    await session({ terminatedReason: 'COMPLETED', anomalyFlag: true, date: '2025-10-21', splits: [9999] });
    const oldDecision = await prisma.taskPriorityDecision.findUniqueOrThrow({ where: { candidateId: calibrated.id } });
    expect(JSON.parse(oldDecision.factorsJson).meta.estimate.pointMinutes).toBe(20);
  });

  it('同一候选至少三个身份样本时优先精确校准，不被技能级样本稀释', async () => {
    await ensureStage();
    await prisma.studySession.deleteMany({});
    await prisma.planningSnapshot.deleteMany({});
    const prompt = await prisma.speakingPrompt.create({
      data: { taskType: 'TOPIC_MONOLOGUE', title: '精确校准口语题', prompt: 'Talk about a change.', active: true },
    });
    const before = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: AS_OF, timeZone: TIME_ZONE, horizonDays: 1 });
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    const beforeCandidate = await prisma.taskCandidate.findFirstOrThrow({
      where: { snapshotId: before.data.snapshotId, sourceRef: `speaking:${prompt.id}` },
    });
    const task = await prisma.planTask.create({
      data: {
        stageId: before.data.context.stage.id,
        planDate: AS_OF,
        module: 'SPEAKING',
        skill: 'SPEAKING',
        plannedMinutes: beforeCandidate.estMinutes,
        candidateId: beforeCandidate.id,
      },
    });

    async function sample(minutes: number, taskId: string | null) {
      await prisma.studySession.create({
        data: {
          taskId,
          startedAt: new Date('2025-10-19T10:00:00.000Z'),
          endedAt: new Date('2025-10-19T11:00:00.000Z'),
          activeMinutes: 9999,
          terminatedReason: 'COMPLETED',
          sessionDate: '2025-10-19',
          skill: 'SPEAKING',
          daySplits: { create: [{ date: '2025-10-19', minutes }] },
        },
      });
    }
    await sample(10, task.id);
    await sample(20, task.id);
    await sample(30, task.id);
    await sample(100, null);
    await sample(200, null);
    await sample(300, null);

    const after = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: '2025-10-21', timeZone: TIME_ZONE, horizonDays: 1 });
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    const calibrated = await prisma.taskCandidate.findFirstOrThrow({
      where: { snapshotId: after.data.snapshotId, sourceRef: `speaking:${prompt.id}` },
      include: { decision: true },
    });
    expect(calibrated.estMinutes).toBe(20);
    expect(JSON.parse(calibrated.decision!.factorsJson).meta.estimate).toEqual({
      pointMinutes: 20,
      minMinutes: 15,
      maxMinutes: 25,
      basis: 'CALIBRATED',
      modelVersion: 'estimate-range-v2.7.1',
      ruleVersion: 'v2.7.2',
      sampleCount: 3,
      calibrationKey: `candidate:${beforeCandidate.candidateKey}`,
    });
  });
});

describe('IANA 业务日：证据新鲜度', () => {
  it('同一 UTC 时刻按用户时区归日，跨东八区日界时 freshnessDays 不同', async () => {
    await ensureStage();
    await prisma.studyRecord.deleteMany({});
    await prisma.evidenceRecord.deleteMany({});
    await prisma.skillProfile.deleteMany({});
    await prisma.skillProfile.create({
      data: { skill: 'READING', confidence: 'HIGH', direction: 'WEAK' },
    });
    const stage = await prisma.stage.findFirstOrThrow({ where: { status: 'ACTIVE' } });
    for (const [skill, correct] of [['READING', 4], ['LISTENING', 16]] as const) {
      await prisma.studyRecord.create({
        data: {
          stageId: stage.id,
          recordDate: '2025-10-20',
          skill,
          content: '真实答题记录',
          totalQuestions: 20,
          correctQuestions: correct,
        },
      });
    }
    await prisma.evidenceRecord.createMany({
      data: Array.from({ length: 20 }, () => ({
        skill: 'READING',
        evidenceType: 'PRACTICE',
        assistanceLevel: 'A0',
        score: 2,
        outputText: '阅读复测作答',
        conditionJson: JSON.stringify({ toolsAllowed: [] }),
        createdAt: new Date('2025-10-20T16:30:00.000Z'),
      })),
    });

    const shanghai = await buildPlanningSnapshot({
      purpose: 'GENERATE', asOfDate: '2025-10-22', timeZone: 'Asia/Shanghai', horizonDays: 1, persist: false,
    });
    const losAngeles = await buildPlanningSnapshot({
      purpose: 'GENERATE', asOfDate: '2025-10-22', timeZone: 'America/Los_Angeles', horizonDays: 1, persist: false,
    });
    expect(shanghai.ok).toBe(true);
    expect(losAngeles.ok).toBe(true);
    if (!shanghai.ok || !losAngeles.ok) return;

    const shanghaiGap = shanghai.data.context.gaps.find((row) => row.skill === 'READING');
    const losAngelesGap = losAngeles.data.context.gaps.find((row) => row.skill === 'READING');
    expect(shanghaiGap?.freshnessDays).toBe(1);
    expect(losAngelesGap?.freshnessDays).toBe(2);
  });
});

describe('v2.7.2 已确认诊断覆盖率与基线身份', () => {
  it('真实 coverageRatio 进入缺口，缺失保持 null，基线变化产生新 hash', async () => {
    await ensureStage();
    const date = '2025-10-22';
    await prisma.studyRecord.deleteMany({});
    const stage = await prisma.stage.findFirstOrThrow({ where: { status: 'ACTIVE' } });
    await prisma.studyRecord.createMany({
      data: [
        { stageId: stage.id, recordDate: date, skill: 'READING', content: '阅读正确率', totalQuestions: 20, correctQuestions: 4 },
        { stageId: stage.id, recordDate: date, skill: 'LISTENING', content: '听力正确率', totalQuestions: 20, correctQuestions: 16 },
      ],
    });
    const first = await createDiagnosticBaselineFixture(prisma, { active: true });
    const baseline = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: date, timeZone: TIME_ZONE, horizonDays: 1 });
    expect(baseline.ok, baseline.ok ? undefined : baseline.error).toBe(true);
    if (!baseline.ok) return;
    expect(baseline.data.context.baselineReportId).toBe(first.reportId);
    const baselineGaps = await prisma.skillGap.findMany({ where: { snapshotId: baseline.data.snapshotId, dimensionKind: 'OFFICIAL' } });
    expect(baselineGaps).toHaveLength(4);
    expect(baselineGaps.every((row) => row.coverageRatio === 0.75)).toBe(true);
    const profile = JSON.parse((await prisma.planningSnapshot.findUniqueOrThrow({ where: { id: baseline.data.snapshotId } })).profileJson ?? '{}');
    expect(profile.baselineReportId).toBe(first.reportId);
    const persistedReading = [...profile.gaps, ...profile.uncertainties, ...profile.unknowns]
      .find((row: { skill: string }) => row.skill === 'READING');
    expect(persistedReading).toBeDefined();
    expect(persistedReading.accuracyDelta).toBeCloseTo(0.3, 10);
    expect(persistedReading.gapDirection).toBe('SEVERITY');

    await prisma.placementReport.update({
      where: { id: first.reportId },
      data: { coverageJson: JSON.stringify([{ skill: 'LISTENING' }, { skill: 'SPEAKING' }, { skill: 'WRITING' }]) },
    });
    await prisma.skillProfileSnapshot.updateMany({
      where: { sessionId: first.sessionId, skill: 'READING' },
      data: { coverageJson: '{}' },
    });
    const missing = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: date, timeZone: TIME_ZONE, horizonDays: 1 });
    expect(missing.ok).toBe(true);
    if (!missing.ok) return;
    const reading = await prisma.skillGap.findFirstOrThrow({ where: { snapshotId: missing.data.snapshotId, skill: 'READING' } });
    expect(reading.coverageRatio).toBeNull();
    expect(missing.data.inputHash).not.toBe(baseline.data.inputHash);

    await prisma.placementReport.update({ where: { id: first.reportId }, data: { status: 'SUPERSEDED' } });
    const replacement = await createDiagnosticBaselineFixture(prisma, { active: true });
    const changed = await buildPlanningSnapshot({ purpose: 'GENERATE', asOfDate: date, timeZone: TIME_ZONE, horizonDays: 1 });
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.data.context.baselineReportId).toBe(replacement.reportId);
    expect(changed.data.inputHash).not.toBe(missing.data.inputHash);
  });

  it('accuracyDelta 变化进入输入哈希，未知值与已知 0 不互换', async () => {
    await ensureStage();
    const date = '2025-10-23';
    await prisma.studyRecord.deleteMany({});
    const stage = await prisma.stage.findFirstOrThrow({ where: { status: 'ACTIVE' } });
    await prisma.skillProfile.upsert({
      where: { skill: 'READING' },
      create: { skill: 'READING', confidence: 'HIGH' },
      update: { confidence: 'HIGH' },
    });
    await prisma.evidenceRecord.createMany({
      data: Array.from({ length: WEAKNESS_MIN_QUESTIONS }, () => ({
        skill: 'READING', evidenceType: 'PRACTICE', assistanceLevel: 'A0', score: 1,
        outputText: '阅读练习作答', conditionJson: JSON.stringify({ toolsAllowed: [] }),
        createdAt: new Date(`${date}T01:00:00.000Z`),
      })),
    });
    const reading = await prisma.studyRecord.create({
      data: { stageId: stage.id, recordDate: date, skill: 'READING', content: '阅读', totalQuestions: 10, correctQuestions: 5 },
    });
    await prisma.studyRecord.create({
      data: { stageId: stage.id, recordDate: date, skill: 'LISTENING', content: '听力', totalQuestions: 10, correctQuestions: 5 },
    });
    await prisma.mistake.createMany({
      data: Array.from({ length: WEAKNESS_MIN_QUESTIONS }, (_, index) => ({
        stageId: stage.id, studyRecordId: reading.id, sourceType: 'STUDY_RECORD',
        originalQuestion: `细节题 ${index}`, correctAnswer: 'A', errorReason: '定位错误',
        knowledgePoint: 'DETAIL', errorCategory: 'CARELESS', createdAt: new Date(`${date}T02:00:00.000Z`),
      })),
    });
    const input = { purpose: 'GENERATE' as const, asOfDate: date, timeZone: TIME_ZONE, horizonDays: 1, persist: false };
    const knownZero = await buildPlanningSnapshot(input);
    expect(knownZero.ok).toBe(true);
    if (!knownZero.ok) return;
    const zeroGap = [...knownZero.data.context.gaps, ...knownZero.data.context.uncertainties, ...knownZero.data.context.unknowns]
      .find((row) => row.skill === 'READING');
    expect(zeroGap?.accuracyDelta).toBe(0);

    await prisma.studyRecord.update({ where: { id: reading.id }, data: { correctQuestions: 8 } });
    const changed = await buildPlanningSnapshot(input);
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    const changedGap = [...changed.data.context.gaps, ...changed.data.context.uncertainties, ...changed.data.context.unknowns]
      .find((row) => row.skill === 'READING');
    expect(changedGap?.accuracyDelta).toBeCloseTo(-0.15, 10);
    expect(changed.data.inputHash).not.toBe(knownZero.data.inputHash);
  });
});
