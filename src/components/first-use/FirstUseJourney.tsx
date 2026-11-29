'use client';

/** 健康、诊断、报告、基线与计划预览步骤。 */

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  completeFirstUseAction,
  refreshFirstUseProgressAction,
  runFirstUseHealthAction,
  startFirstUseDiagnosticAction,
} from '@/lib/actions/firstUse';
import { DIAG_CONFIDENCE_LABEL_ZH, DIAG_REPORT_STATUS_LABEL_ZH } from '@/lib/diagnostic/constants';
import type { FirstUseContext } from '@/lib/services/firstUse';
import { Button, buttonClass } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { useFirstUseSubmission } from './useFirstUseSubmission';

function StepError({ error }: { error: string | null }) {
  return error ? <p role="alert" className="mt-2 text-xs font-medium text-red-700">{error}</p> : null;
}

export function FirstUseHealthStep({ context }: { context: FirstUseContext }) {
  const { pending, error, submit } = useFirstUseSubmission();
  const health = context.state.health;
  return (
    <Card title="系统健康检查" description="检查数据库、存储、时区、AI Provider 与备份状态；密钥和服务地址不会显示或保存。">
      {health ? (
        <ul className="grid gap-2 md:grid-cols-2">
          {health.checks.map((check) => (
            <li key={check.code} className="rounded-md border border-line p-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-ink">{check.label}</span>
                <span className={check.status === 'PASS' ? 'text-emerald-700' : check.status === 'WARN' ? 'text-amber-700' : 'text-red-700'}>
                  {check.status === 'PASS' ? '通过' : check.status === 'WARN' ? '注意' : '阻断'}
                </span>
              </div>
              <p className="mt-1 text-inkMuted">{check.detail}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-inkMuted">尚未执行检查。检查只读取配置与文件状态，不会向 AI 服务发送请求，也不会自动创建备份。</p>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button variant="primary" disabled={pending} onClick={() => submit(runFirstUseHealthAction)}>
          {pending ? '正在检查…' : health ? '重新检查并继续' : '开始健康检查'}
        </Button>
        {health && <span className="text-[11px] text-inkMuted">检查时间：{health.checkedAt.replace('T', ' ').slice(0, 19)}</span>}
      </div>
      <StepError error={error} />
    </Card>
  );
}

export function FirstUseDiagnosticStep({ context }: { context: FirstUseContext }) {
  const router = useRouter();
  const { pending, error, submit } = useFirstUseSubmission<{ sessionId: string }>((data) => {
    router.push(`/diagnostics/${data.sessionId}`);
  });
  return (
    <Card title="进入 AI 基线诊断" description="复用现有诊断引擎、题库、Rubric 与证据模型；本步骤不能跳过。">
      <ul className="list-disc space-y-1 pl-5 text-xs text-inkMuted">
        <li>四项技能分别评估，可分段暂停；诊断结果不会直接生成正式计划任务。</li>
        <li>完成后生成报告；证据不足会进入补测，确认有效基线后才能预览正式计划。</li>
        <li>已保存的目标、考试类型、预算与隐私同意会带入现有诊断会话，不重复询问。</li>
      </ul>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {context.activeSessionId ? (
          <Link href={`/diagnostics/${context.activeSessionId}`} className={buttonClass('primary')}>
            继续当前诊断
          </Link>
        ) : (
          <Button variant="primary" disabled={pending} onClick={() => submit(startFirstUseDiagnosticAction)}>
            {pending ? '正在创建诊断…' : '开始基线诊断'}
          </Button>
        )}
        <Link href="/diagnostics" className={buttonClass('ghost')}>查看诊断入口</Link>
      </div>
      <StepError error={error} />
    </Card>
  );
}

export function FirstUseReportStep({ context }: { context: FirstUseContext }) {
  const { pending, error, submit } = useFirstUseSubmission();
  const report = context.latestReport;
  return (
    <Card title="查看诊断报告与补测" description="报告保留原始作答、评分证据、置信度与未覆盖维度；补测复用现有诊断会话。">
      {report ? (
        <div className="space-y-2 text-xs text-inkMuted">
          <p>
            最新报告：
            <span className="font-medium text-ink">
              {DIAG_REPORT_STATUS_LABEL_ZH[report.status as keyof typeof DIAG_REPORT_STATUS_LABEL_ZH] ?? report.status}
            </span>
            {' · '}整体置信度 {DIAG_CONFIDENCE_LABEL_ZH[report.confidence as keyof typeof DIAG_CONFIDENCE_LABEL_ZH] ?? report.confidence}
          </p>
          {report.provisional && <p className="text-amber-700">当前报告为暂定报告。请查看低置信度维度，并从报告页发起补测；暂定报告不能确认为正式基线。</p>}
          {context.gate.issues.length > 0 && <p>门禁原因：{context.gate.issues.join('；')}</p>}
        </div>
      ) : (
        <p className="text-xs text-inkMuted">还没有可用报告，请先完成诊断。</p>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {report && <Link href={`/diagnostics/report/${report.id}`} className={buttonClass('primary')}>查看报告 / 发起补测</Link>}
        <Button disabled={pending} onClick={() => submit(refreshFirstUseProgressAction)}>
          {pending ? '正在刷新…' : '刷新诊断进度'}
        </Button>
      </div>
      <StepError error={error} />
    </Card>
  );
}

export function FirstUseBaselineStep({ context }: { context: FirstUseContext }) {
  const { pending, error, submit } = useFirstUseSubmission();
  const reportId = context.gate.reportId ?? context.latestReport?.id;
  const ready = context.gate.status === 'REPORT_READY';
  return (
    <Card title="确认当前有效基线" description="只有证据完整的 FINAL 报告才能确认；确认操作也在报告页完成，服务端会再次校验。">
      <p className="text-xs text-inkMuted">
        {ready
          ? '四技能证据、样本、Rubric 与置信度均已通过服务端门禁。确认后旧基线会追加为 SUPERSEDED，当前报告成为 ACTIVE_BASELINE。'
          : context.gate.message}
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {reportId && <Link href={`/diagnostics/report/${reportId}#baseline`} className={buttonClass(ready ? 'primary' : 'secondary')}>前往报告页确认基线</Link>}
        <Button disabled={pending} onClick={() => submit(refreshFirstUseProgressAction)}>
          {pending ? '正在刷新…' : '刷新基线状态'}
        </Button>
      </div>
      <StepError error={error} />
    </Card>
  );
}

export function FirstUsePlanStep({ context }: { context: FirstUseContext }) {
  const router = useRouter();
  const { pending, error, submit } = useFirstUseSubmission<{ plannerUrl: string }>((data) => {
    router.push(data.plannerUrl);
  });
  const ready = context.gate.status === 'ACTIVE_BASELINE'
    && context.proposal !== null
    && ['DRAFT', 'ACTIVE'].includes(context.proposal.status);
  const reportId = context.gate.baselineReportId ?? context.latestReport?.id;
  return (
    <Card title="计划预览与激活确认" description="基线确认只开放计划草案；正式任务仍必须在 Planner 中由你预览并再次确认。">
      <div className="space-y-2 text-xs text-inkMuted">
        <p>当前基线：{context.gate.baselineReportId ?? '未确认'}；门禁状态：{context.gate.status}。</p>
        {context.proposal ? (
          <p>
            计划草案 {context.proposal.id} · {context.proposal.taskCount} 项候选任务 · 每周预算 {context.proposal.weeklyMinutes ?? '未知'} 分钟 · 状态 {context.proposal.status}。
          </p>
        ) : (
          <p>当前基线尚无计划草案，请先到报告页查看并保存草案。</p>
        )}
        <p className="font-medium text-ink">进入 Planner 后向导仍为进行中；只有正式计划确认成功、草案激活后，向导才会在同一事务内自动完成。</p>
        <p>完成本向导不会额外创建 DAY / WEEK / MONTH / CYCLE 正式计划，也不会自动激活任务。</p>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {ready && (
          <Button variant="primary" disabled={pending} onClick={() => submit(() => completeFirstUseAction({ planPreviewAcknowledged: true }))}>
            {pending ? '正在完成…' : '我已知晓，进入 Planner 预览并确认'}
          </Button>
        )}
        {reportId && <Link href={`/diagnostics/report/${reportId}`} className={buttonClass('secondary')}>查看当前基线与计划草案</Link>}
      </div>
      <StepError error={error} />
    </Card>
  );
}
