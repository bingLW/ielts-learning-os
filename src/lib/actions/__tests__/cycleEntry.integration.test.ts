import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '@/lib/__tests__/helpers/testDb';
import { createDiagnosticBaselineFixture } from '@/lib/__tests__/helpers/diagnosticBaseline';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const { prisma, cleanup } = await createTestDb();
const { createCycleAction } = await import('@/lib/actions/cycle');

beforeAll(async () => {
  const unrelated = await prisma.evidenceRecord.create({
    data: { skill: 'READING', evidenceType: 'BASELINE', outputText: '未确认的孤立基线' },
  });
  expect(unrelated.id).toBeTruthy();
});

afterAll(async () => {
  await prisma.$disconnect();
  cleanup();
});

describe('v2.7.2 周期统一诊断门禁', () => {
  it('无有效基线时零写入，不把孤立 BASELINE 证据当成已确认基线', async () => {
    const rejected = await createCycleAction({
      title: '未确认基线周期', goal: '完成雅思四技能系统训练', startDate: '2026-11-28',
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.code).toBe('PRECONDITION');
    expect(await prisma.learningCycle.count()).toBe(0);
  });

  it('有效基线允许建周期，且只绑定完整证据链中的基线证据', async () => {
    const { reportId } = await createDiagnosticBaselineFixture(prisma, { active: true });
    const unrelated = await prisma.evidenceRecord.findFirstOrThrow({
      where: { outputText: '未确认的孤立基线' },
    });
    const accepted = await createCycleAction({
      title: '已确认基线周期', goal: '完成雅思四技能系统训练', startDate: '2026-11-28',
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    const cycle = await prisma.learningCycle.findUniqueOrThrow({ where: { id: accepted.data.cycleId } });
    const refs = JSON.parse(cycle.baselineRefs ?? '[]') as string[];
    expect(refs).toHaveLength(8);
    expect(refs).not.toContain(unrelated.id);
    const linked = await prisma.diagnosticAttempt.findMany({
      where: { evidenceId: { in: refs }, session: { report: { id: reportId } } },
      select: { evidenceId: true },
    });
    expect(linked).toHaveLength(refs.length);
  });
});
