/** v2.1 预算设定输入契约；Action 与首次使用向导共用。 */

import { z } from 'zod';
import { BUDGET_INITIAL_SUGGESTION, BUDGET_MINUTES_MAX } from '@/lib/constants';

export const updatePlannerSettingsSchema = z.object({
  defaultDailyMinutes: z.coerce
    .number()
    .int('必须为整数')
    .min(0, '不得为负数；0 表示休息日')
    .max(BUDGET_MINUTES_MAX, `不得超过 ${BUDGET_MINUTES_MAX} 分钟`)
    .optional(),
  weekdayProfiles: z
    .array(
      z.coerce
        .number()
        .int('必须为整数')
        .min(0, '不得为负数')
        .max(BUDGET_MINUTES_MAX, `不得超过 ${BUDGET_MINUTES_MAX} 分钟`),
    )
    .length(7, '必须提供 7 个值（周日..周六）')
    .optional(),
  weeklyTargetMinutes: z.coerce
    .number()
    .int()
    .min(0, '不得为负数')
    .nullable()
    .optional(),
});

export type UpdatePlannerSettingsInput = z.infer<typeof updatePlannerSettingsSchema>;

export const setWeeklyTargetSchema = z.object({
  weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必须为 YYYY-MM-DD'),
  targetMinutes: z.coerce.number().int().min(1, '周目标必须大于 0'),
  note: z.string().max(500, '备注不得超过 500 字').optional(),
});

export type SetWeeklyTargetInput = z.infer<typeof setWeeklyTargetSchema>;

/** 新建规划配置时与既有 Action 完全一致的默认值。 */
export const DEFAULT_WEEKDAY_PROFILES = [60, 60, 60, 60, 60, 60, 0];
export const DEFAULT_PLANNER_DAILY_MINUTES = BUDGET_INITIAL_SUGGESTION;
