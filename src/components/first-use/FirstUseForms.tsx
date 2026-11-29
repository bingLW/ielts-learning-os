'use client';

/** 首次向导的目标、预算、隐私三个表单；服务端负责全部校验与顺序保护。 */

import { useState } from 'react';
import {
  saveFirstUseBudgetAction,
  saveFirstUseGoalAction,
  saveFirstUsePrivacyAction,
} from '@/lib/actions/firstUse';
import { BUDGET_MINUTES_MAX } from '@/lib/constants';
import { DIAG_DISCLAIMER_ZH } from '@/lib/diagnostic/constants';
import {
  FIRST_USE_EXAM_LABEL_ZH,
  FIRST_USE_EXAM_TYPES,
  FIRST_USE_GOAL_LABEL_ZH,
  FIRST_USE_GOALS,
  type FirstUseGoal,
} from '@/lib/schema/firstUse';
import type { FirstUseContext } from '@/lib/services/firstUse';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { FormField, inputClass, selectClass } from '@/components/ui/FormField';
import { useFirstUseSubmission } from './useFirstUseSubmission';

function StepError({ error }: { error: string | null }) {
  return error ? <p role="alert" className="mt-2 text-xs font-medium text-red-700">{error}</p> : null;
}

export function FirstUseGoalStep({ context }: { context: FirstUseContext }) {
  const [primaryGoal, setPrimaryGoal] = useState<FirstUseGoal>((context.goals[0] as FirstUseGoal | undefined) ?? 'GENERAL');
  const [examType, setExamType] = useState(context.examType ?? 'UNCERTAIN');
  const { pending, error, submit } = useFirstUseSubmission();

  return (
    <Card title="确认主学习目标" description="主目标决定正式计划的轨道与目标相关度，不会直接变成能力等级。">
      <FormField label="主学习目标" required>
        <div className="grid gap-2 sm:grid-cols-2">
          {FIRST_USE_GOALS.map((goal) => (
            <label key={goal} className="flex items-start gap-2 rounded-md border border-line p-2 text-xs text-ink">
              <input
                type="radio"
                name="first-use-primary-goal"
                className="mt-0.5"
                checked={primaryGoal === goal}
                onChange={() => setPrimaryGoal(goal)}
              />
              <span>{FIRST_USE_GOAL_LABEL_ZH[goal]}</span>
            </label>
          ))}
        </div>
      </FormField>
      <FormField label="雅思考试类型意向" htmlFor="first-use-exam-type" hint="尚未决定也可以继续；诊断不会因此跳过。" className="mt-3">
        <select id="first-use-exam-type" className={selectClass} value={examType} onChange={(event) => setExamType(event.target.value)}>
          {FIRST_USE_EXAM_TYPES.map((type) => (
            <option key={type} value={type}>{FIRST_USE_EXAM_LABEL_ZH[type]}</option>
          ))}
        </select>
      </FormField>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={pending} onClick={() => submit(() => saveFirstUseGoalAction({ goals: [primaryGoal], examType }))}>
          {pending ? '正在保存…' : '保存目标，下一步'}
        </Button>
        <span className="text-[11px] text-inkMuted">后续可在设置中调整目标；能力画像仍以诊断证据为准。</span>
      </div>
      <StepError error={error} />
    </Card>
  );
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function FirstUseBudgetStep({ context }: { context: FirstUseContext }) {
  const initialProfiles = context.budget.weekdayProfiles;
  const [defaultDailyMinutes, setDefaultDailyMinutes] = useState(context.budget.defaultDailyMinutes);
  const [weekdayProfiles, setWeekdayProfiles] = useState(initialProfiles);
  const initialTotal = initialProfiles.reduce((sum, value) => sum + value, 0);
  const [weeklyMinutes, setWeeklyMinutes] = useState(context.budget.weeklyTargetMinutes ?? initialTotal);
  const total = weekdayProfiles.reduce((sum, value) => sum + value, 0);
  const mismatch = total !== weeklyMinutes;
  const { pending, error, submit } = useFirstUseSubmission();

  function updateDay(index: number, value: number) {
    setWeekdayProfiles((current) => current.map((minutes, day) => day === index ? value : minutes));
  }

  return (
    <Card title="确认个人时间与每周预算" description="复用 Planner 的星期模板与周目标；0 分钟表示休息日，不把旧版 240 分钟当作默认值。">
      <div className="grid gap-3 md:grid-cols-2">
        <FormField label="默认学习日时长（分钟）" htmlFor="first-use-daily-minutes" hint="仅作为新配置的默认值；实际每日预算以下方星期模板为准。">
          <input
            id="first-use-daily-minutes"
            className={inputClass}
            type="number"
            min={1}
            max={BUDGET_MINUTES_MAX}
            value={defaultDailyMinutes}
            onChange={(event) => setDefaultDailyMinutes(Number(event.target.value))}
          />
        </FormField>
        <FormField label="每周预算（分钟）" htmlFor="first-use-weekly-minutes" error={mismatch ? `必须等于七天预算之和：${total} 分钟` : undefined}>
          <input
            id="first-use-weekly-minutes"
            className={inputClass}
            type="number"
            min={1}
            max={BUDGET_MINUTES_MAX * 7}
            value={weeklyMinutes}
            onChange={(event) => setWeeklyMinutes(Number(event.target.value))}
          />
        </FormField>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        {WEEKDAYS.map((day, index) => (
          <FormField key={day} label={day}>
            <input
              className={inputClass}
              aria-label={`${day}预算分钟`}
              type="number"
              min={0}
              max={BUDGET_MINUTES_MAX}
              value={weekdayProfiles[index] ?? 0}
              onChange={(event) => updateDay(index, Number(event.target.value))}
            />
          </FormField>
        ))}
      </div>
      <div className="mt-3 rounded-md bg-surfaceAlt p-2 text-xs text-inkMuted">
        当前七天合计 <strong className="text-ink">{total} 分钟</strong>。常用学习日预算为 15 / 30 / 45 / 60 / 90 / 120 / 180 / 240 分钟，也支持合法自定义值。
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={pending || mismatch || weeklyMinutes < 1} onClick={() => submit(() => saveFirstUseBudgetAction({ defaultDailyMinutes, weekdayProfiles, weeklyMinutes }))}>
          {pending ? '正在保存…' : '确认预算，下一步'}
        </Button>
        {!mismatch && (
          <Button disabled={pending} onClick={() => {
            setDefaultDailyMinutes(60);
            setWeekdayProfiles([60, 60, 60, 60, 60, 60, 0]);
            setWeeklyMinutes(360);
          }}>
            使用每周 360 分钟建议
          </Button>
        )}
      </div>
      <StepError error={error} />
    </Card>
  );
}

export function FirstUsePrivacyStep({ context }: { context: FirstUseContext }) {
  const [privacyNoticeAccepted, setPrivacyNoticeAccepted] = useState(false);
  const [recordingConsent, setRecordingConsent] = useState(context.recordingConsent);
  const [externalAiConsent, setExternalAiConsent] = useState(context.externalAiConsent);
  const { pending, error, submit } = useFirstUseSubmission();

  return (
    <Card title="诊断规则与隐私确认" description="建立有效基线是必需步骤；录音与外部 AI 是分别授权的可选项。">
      <div className="space-y-2 text-xs text-inkMuted">
        <p>{DIAG_DISCLAIMER_ZH}</p>
        <ul className="list-disc space-y-1 pl-5">
          <li>诊断包含听力、阅读、口语、写作；客观题按题库答案确定性评分，开放任务引用原始证据与 Rubric。</li>
          <li>技术失败标为无效，不会当成能力不足；低置信度或未覆盖维度需要补测，不会自动判为 Pre-A1。</li>
          <li>原始作答、录音与报告保存在本地；删除诊断会话会按现有隐私删除流程处理。</li>
          <li>未授权外部 AI 时，开放任务保持待评估并进入补测，不会用模拟模型伪造正式等级。</li>
        </ul>
      </div>
      <div className="mt-4 space-y-3">
        <label className="flex items-start gap-2 text-xs text-ink">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={privacyNoticeAccepted}
            onChange={(event) => setPrivacyNoticeAccepted(event.target.checked)}
          />
          <span>我已阅读并同意上述诊断与隐私说明，理解报告不是官方认证。</span>
        </label>
        <label className="flex items-start gap-2 text-xs text-ink">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={recordingConsent}
            onChange={(event) => setRecordingConsent(event.target.checked)}
          />
          <span>同意在口语任务中录音，仅用于本机诊断与复核；不勾选也可用文字作答。</span>
        </label>
        <label className="flex items-start gap-2 text-xs text-ink">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={externalAiConsent}
            onChange={(event) => setExternalAiConsent(event.target.checked)}
          />
          <span>同意在启用外部 AI 时，将完成评分所需的最少作答内容发送给已配置的模型服务。</span>
        </label>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={pending || !privacyNoticeAccepted} onClick={() => submit(() => saveFirstUsePrivacyAction({ privacyNoticeAccepted, recordingConsent, externalAiConsent }))}>
          {pending ? '正在保存…' : '同意并进入基线诊断'}
        </Button>
      </div>
      <StepError error={error} />
    </Card>
  );
}
