/**
 * 系统设置 zod 契约。
 *
 * 时区使用 IANA 名称；历史 UTC 时间戳不因修改设置而重写。
 */

import { z } from 'zod';
import { BUDGET_MINUTES_MAX } from '../constants';
import { isValidTimeZone } from '../date';
import { dateString, optionalText } from './common';

/** 0.5 步进的 Band 分。 */
const bandField = z.coerce
  .number()
  .min(0, '不得小于 0')
  .max(9, '不得大于 9')
  .refine((value) => Math.round(value * 2) === value * 2, '必须为 0.5 的整数倍');

export const updateProfileSchema = z.object({
  targetBandOverall: bandField,
  targetBandListen: bandField.optional(),
  targetBandRead: bandField.optional(),
  targetBandWrite: bandField.optional(),
  targetBandSpeak: bandField.optional(),
  /** v2.0 兼容字段：仍写入 UserProfile.dailyMinutes，但采用当前 0 或 1–600 分钟合法范围。 */
  dailyMinutes: z.coerce
    .number()
    .int('必须为整数')
    .min(0, '每日时长不得为负数；0 表示休息日')
    .max(BUDGET_MINUTES_MAX, `每日时长不得超过 ${BUDGET_MINUTES_MAX} 分钟`),
  weeklyReviewDow: z.coerce.number().int().min(0).max(6),
  timezone: z.string().refine(isValidTimeZone, '请选择有效的 IANA 时区').optional(),
  examDate: z.union([dateString, z.literal('')]).optional(),
  aiEnabled: z.boolean().optional(),
  longTermGoalLabel: optionalText(120),
});
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
