/** v2.7.2 首次使用向导输入契约；不接收客户端指定的步骤或完成状态。 */

import { z } from 'zod';
import { BUDGET_MINUTES_MAX, BUDGET_MINUTES_MIN } from '@/lib/constants';
import { enumFrom } from './common';

export const FIRST_USE_STEPS = [
  'HEALTH',
  'GOAL',
  'BUDGET',
  'PRIVACY',
  'DIAGNOSTIC',
  'REPORT',
  'BASELINE',
  'PLAN',
  'COMPLETED',
] as const;
export type FirstUseStep = (typeof FIRST_USE_STEPS)[number];

export const FIRST_USE_STEP_LABEL_ZH: Record<FirstUseStep, string> = {
  HEALTH: '系统健康检查',
  GOAL: '学习目标',
  BUDGET: '时间预算',
  PRIVACY: '隐私与诊断说明',
  DIAGNOSTIC: '基线诊断',
  REPORT: '报告与补测',
  BASELINE: '确认基线',
  PLAN: '计划预览',
  COMPLETED: '首次设置完成',
};

export const FIRST_USE_GOALS = ['GENERAL', 'IELTS', 'MEDIATED', 'WORK_STUDY'] as const;
export type FirstUseGoal = (typeof FIRST_USE_GOALS)[number];

export const FIRST_USE_GOAL_TO_LEARNING_GOAL = {
  GENERAL: 'GENERAL_ENGLISH',
  IELTS: 'IELTS',
  MEDIATED: 'ENGLISH_MEDIATED_LEARNING',
  WORK_STUDY: 'GENERAL_ENGLISH',
} as const satisfies Record<FirstUseGoal, string>;

export const FIRST_USE_GOAL_LABEL_ZH: Record<FirstUseGoal, string> = {
  GENERAL: '通用英语（General English）',
  IELTS: '雅思（IELTS）',
  MEDIATED: '英语媒介学习（English-mediated Learning）',
  WORK_STUDY: '工作 / 学习使用',
};

export const FIRST_USE_EXAM_TYPES = ['ACADEMIC', 'GENERAL', 'UNCERTAIN'] as const;
export type FirstUseExamType = (typeof FIRST_USE_EXAM_TYPES)[number];

export const FIRST_USE_EXAM_LABEL_ZH: Record<FirstUseExamType, string> = {
  ACADEMIC: 'Academic（学术类）',
  GENERAL: 'General Training（培训类）',
  UNCERTAIN: '尚未决定',
};

const minuteValue = z.coerce
  .number()
  .int('必须为整数')
  .min(0, '不得为负数')
  .max(BUDGET_MINUTES_MAX, `单日不得超过 ${BUDGET_MINUTES_MAX} 分钟`)
  .refine((value) => value === 0 || value >= BUDGET_MINUTES_MIN, '学习日时长不得低于 1 分钟');

export const saveFirstUseGoalSchema = z.object({
  goals: z.array(enumFrom(FIRST_USE_GOALS, '主学习目标')).length(1, '请选择一个主学习目标'),
  examType: enumFrom(FIRST_USE_EXAM_TYPES, '雅思考试类型'),
});
export type SaveFirstUseGoalInput = z.infer<typeof saveFirstUseGoalSchema>;

export const saveFirstUseBudgetSchema = z.object({
  defaultDailyMinutes: minuteValue.refine((value) => value > 0, '默认学习日时长必须大于 0'),
  weekdayProfiles: z.array(minuteValue).length(7, '必须提供周日到周六的 7 个值'),
  weeklyMinutes: z.coerce
    .number()
    .int('每周预算必须为整数')
    .min(1, '每周预算必须大于 0')
    .max(BUDGET_MINUTES_MAX * 7, '每周预算不得超过 4200 分钟'),
}).refine((value) => value.weekdayProfiles.reduce((sum, minutes) => sum + minutes, 0) === value.weeklyMinutes, {
  message: '每周预算必须等于七天预算之和',
  path: ['weeklyMinutes'],
});
export type SaveFirstUseBudgetInput = z.infer<typeof saveFirstUseBudgetSchema>;

export const saveFirstUsePrivacySchema = z.object({
  privacyNoticeAccepted: z.literal(true, '请先阅读并同意隐私与诊断说明'),
  recordingConsent: z.boolean(),
  externalAiConsent: z.boolean(),
});
export type SaveFirstUsePrivacyInput = z.infer<typeof saveFirstUsePrivacySchema>;

export const completeFirstUseSchema = z.object({
  planPreviewAcknowledged: z.literal(true, '请确认已了解计划预览与激活规则'),
});
export type CompleteFirstUseInput = z.infer<typeof completeFirstUseSchema>;
