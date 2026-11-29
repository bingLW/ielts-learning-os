/** 预算设置写入服务：既有预算 Action 与首次使用向导共用同一事务逻辑。 */

import type { Prisma } from '@prisma/client';
import { BUDGET_INITIAL_SUGGESTION } from '@/lib/constants';
import {
  DEFAULT_WEEKDAY_PROFILES,
  type SetWeeklyTargetInput,
  type UpdatePlannerSettingsInput,
} from '@/lib/schema/budget';

type BudgetDb = PrismaClientLike;
type PrismaClientLike = Prisma.TransactionClient | import('@prisma/client').PrismaClient;

export async function savePlannerSettings(db: BudgetDb, input: UpdatePlannerSettingsInput): Promise<void> {
  const data: Prisma.PlannerSettingsUncheckedUpdateInput = {};
  if (typeof input.defaultDailyMinutes === 'number') data.defaultDailyMinutes = input.defaultDailyMinutes;
  if (input.weekdayProfiles) data.weekdayProfiles = JSON.stringify(input.weekdayProfiles);
  if (input.weeklyTargetMinutes !== undefined) data.weeklyTargetMinutes = input.weeklyTargetMinutes;

  await db.plannerSettings.upsert({
    where: { id: 1 },
    update: { ...data, isUserConfirmed: true },
    create: {
      id: 1,
      defaultDailyMinutes: input.defaultDailyMinutes ?? BUDGET_INITIAL_SUGGESTION,
      weekdayProfiles: JSON.stringify(input.weekdayProfiles ?? DEFAULT_WEEKDAY_PROFILES),
      minTaskMinutes: 5,
      weeklyTargetMinutes: input.weeklyTargetMinutes ?? null,
      priorityPolicy: JSON.stringify({ p0CapRatio: 0.6, coreMinRatio: 0.3 }),
      isUserConfirmed: true,
    },
  });
}

export async function saveWeeklyTarget(db: BudgetDb, input: SetWeeklyTargetInput): Promise<string> {
  const row = await db.weeklyTarget.upsert({
    where: { weekStart: input.weekStart },
    update: {
      targetMinutes: input.targetMinutes,
      note: input.note ?? null,
      status: 'ADJUSTED',
    },
    create: {
      weekStart: input.weekStart,
      targetMinutes: input.targetMinutes,
      source: 'USER',
      note: input.note ?? null,
    },
  });
  return row.id;
}
