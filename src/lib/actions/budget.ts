/**
 * v2.1 预算设定 Server Actions。
 *
 * 预算变更会触发当日计划重新生成（如果当日尚未开始任何学习）。
 */

'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  BUDGET_MINUTES_MAX,
  BUDGET_MINUTES_MIN,
  tierCodeOf,
} from '@/lib/constants';
import { budgetTypeOf, clampBudgetMinutes } from '@/lib/queries/budget';
import { prisma } from '@/lib/prisma';
import { fail, failValidation, ok } from '@/lib/result';
import { dateString } from '@/lib/schema/common';
import { setWeeklyTargetSchema, updatePlannerSettingsSchema } from '@/lib/schema/budget';
import { savePlannerSettings, saveWeeklyTarget } from '@/lib/services/budgetSettings';
import type { ActionResult, BudgetSource } from '@/lib/types';

const setBudgetSchema = z.object({
  date: dateString,
  minutes: z.coerce
    .number()
    .int('必须为整数')
    .min(0, '不得为负数')
    .max(BUDGET_MINUTES_MAX, `不得超过 ${BUDGET_MINUTES_MAX} 分钟`),
  note: z.string().max(500, '备注不得超过 500 字').optional(),
});

export async function setBudgetAction(
  input: z.infer<typeof setBudgetSchema>,
): Promise<ActionResult<{ budgetId: string; replanNeeded: boolean }>> {
  const parsed = setBudgetSchema.safeParse(input);
  if (!parsed.success) return failValidation(parsed.error);
  const { date, minutes, note } = parsed.data;

  const clamped = clampBudgetMinutes(minutes);
  if (clamped === null) {
    return fail('VALIDATION', `预算必须在 ${BUDGET_MINUTES_MIN}–${BUDGET_MINUTES_MAX} 分钟之间，或为 0（休息日）`);
  }

  const isRestDay = clamped === 0;
  // 档次只由分钟数决定，不采信客户端传来的 tierCode（否则会出现「90 分钟档 + 75 分钟」的错配）
  const effectiveTier = isRestDay ? 'REST' : tierCodeOf(clamped);
  const budgetType = budgetTypeOf(effectiveTier);
  const source: BudgetSource = 'USER';

  const existing = await prisma.dailyBudget.findUnique({ where: { date } });
  let budgetId: string;
  if (existing) {
    const updated = await prisma.dailyBudget.update({
      where: { id: existing.id },
      data: {
        plannedAvailableMinutes: clamped,
        budgetType,
        tierCode: effectiveTier,
        isRestDay,
        source,
        isInitialSuggestion: false,
        note: note ?? null,
      },
    });
    budgetId = updated.id;
  } else {
    const created = await prisma.dailyBudget.create({
      data: {
        date,
        plannedAvailableMinutes: clamped,
        budgetType,
        tierCode: effectiveTier,
        isRestDay,
        source,
        isInitialSuggestion: false,
        note: note ?? null,
      },
    });
    budgetId = created.id;
  }

  const actualMinutes = await prisma.studySessionDaySplit.aggregate({
    _sum: { minutes: true },
    where: { date },
  });
  const replanNeeded = (actualMinutes._sum.minutes ?? 0) === 0;

  revalidatePath('/plan');
  revalidatePath('/settings');
  revalidatePath('/planner/budget');
  return ok({ budgetId, replanNeeded });
}

export async function updatePlannerSettingsAction(
  input: z.infer<typeof updatePlannerSettingsSchema>,
): Promise<ActionResult<void>> {
  const parsed = updatePlannerSettingsSchema.safeParse(input);
  if (!parsed.success) return failValidation(parsed.error);

  await savePlannerSettings(prisma, parsed.data);

  revalidatePath('/settings');
  revalidatePath('/plan');
  return ok(undefined);
}

export async function setWeeklyTargetAction(
  input: z.infer<typeof setWeeklyTargetSchema>,
): Promise<ActionResult<{ weeklyTargetId: string }>> {
  const parsed = setWeeklyTargetSchema.safeParse(input);
  if (!parsed.success) return failValidation(parsed.error);

  const weeklyTargetId = await saveWeeklyTarget(prisma, parsed.data);

  revalidatePath('/plan');
  revalidatePath('/weekly');
  revalidatePath('/planner/budget');
  return ok({ weeklyTargetId });
}
