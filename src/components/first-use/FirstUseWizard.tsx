'use client';

/** v2.7.2 唯一首次使用向导外壳；步骤展示不提供跳转。 */

import {
  FIRST_USE_STEP_LABEL_ZH,
  FIRST_USE_STEPS,
  type FirstUseStep,
} from '@/lib/schema/firstUse';
import type { FirstUseContext } from '@/lib/services/firstUse';
import { FirstUseBudgetStep, FirstUseGoalStep, FirstUsePrivacyStep } from './FirstUseForms';
import {
  FirstUseBaselineStep,
  FirstUseDiagnosticStep,
  FirstUseHealthStep,
  FirstUsePlanStep,
  FirstUseReportStep,
} from './FirstUseJourney';

const VISIBLE_STEPS = FIRST_USE_STEPS.filter(
  (step): step is Exclude<FirstUseStep, 'COMPLETED'> => step !== 'COMPLETED',
);

function CurrentStep({ step, context }: { step: FirstUseStep; context: FirstUseContext }) {
  switch (step) {
    case 'HEALTH': return <FirstUseHealthStep context={context} />;
    case 'GOAL': return <FirstUseGoalStep context={context} />;
    case 'BUDGET': return <FirstUseBudgetStep context={context} />;
    case 'PRIVACY': return <FirstUsePrivacyStep context={context} />;
    case 'DIAGNOSTIC': return <FirstUseDiagnosticStep context={context} />;
    case 'REPORT': return <FirstUseReportStep context={context} />;
    case 'BASELINE': return <FirstUseBaselineStep context={context} />;
    case 'PLAN': return <FirstUsePlanStep context={context} />;
    case 'COMPLETED': return null;
  }
}

export function FirstUseWizard({ context }: { context: FirstUseContext }) {
  const currentIndex = VISIBLE_STEPS.findIndex((step) => step === context.state.currentStep);
  const safeIndex = currentIndex >= 0 ? currentIndex : 0;

  return (
    <div className="mx-auto max-w-4xl space-y-3">
      <header>
        <p className="text-[11px] font-medium uppercase tracking-wide text-brand">首次使用 · v2.7.2</p>
        <h1 className="mt-1 text-lg font-semibold text-ink">先建立真实基线，再生成个人计划</h1>
        <p className="mt-1 text-xs text-inkMuted">
          按顺序完成健康检查、目标、预算、隐私、诊断、报告、基线确认与计划预览。必诊步骤不能跳过；正式计划仍需你在 Planner 中确认。
        </p>
      </header>

      <nav aria-label="首次使用步骤" className="rounded-lg border border-line bg-surface p-3">
        <ol className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          {VISIBLE_STEPS.map((step, index) => {
            const current = index === safeIndex;
            const done = index < safeIndex;
            return (
              <li key={step} className="flex items-center gap-2 text-xs" aria-current={current ? 'step' : undefined}>
                <span className={[
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px]',
                  current ? 'border-brand bg-brand text-white' : done ? 'border-emerald-300 bg-emerald-50 text-emerald-700' : 'border-line text-inkMuted',
                ].join(' ')}>
                  {done ? '✓' : index + 1}
                </span>
                <span className={current ? 'font-medium text-ink' : 'text-inkMuted'}>{FIRST_USE_STEP_LABEL_ZH[step]}</span>
              </li>
            );
          })}
        </ol>
        <p className="mt-2 text-[11px] text-inkMuted">当前第 {safeIndex + 1} / {VISIBLE_STEPS.length} 步：{FIRST_USE_STEP_LABEL_ZH[context.state.currentStep]}</p>
      </nav>

      <CurrentStep step={context.state.currentStep} context={context} />
    </div>
  );
}
