/** `/diagnostics/report/[id]` 诊断报告：画像、证据、复测与计划草案。 */

import { notFound } from 'next/navigation';
import { DiagnosticReport } from '@/components/diagnostics/DiagnosticReport';
import { getDiagnosticReport } from '@/lib/queries/diagnostics';
import { prisma } from '@/lib/prisma';
import { getDiagnosticGate } from '@/lib/services/diagnosticGate';

export const dynamic = 'force-dynamic';

export default async function DiagnosticReportPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const [report, gate] = await Promise.all([getDiagnosticReport(id), getDiagnosticGate(prisma)]);
  if (!report) notFound();
  return (
    <DiagnosticReport
      report={report}
      baseline={{
        canConfirm: report.status === 'FINAL' && gate.status === 'REPORT_READY' && gate.reportId === report.id,
        message: report.status === 'ACTIVE_BASELINE'
          ? '该报告已是当前有效基线。'
          : report.status === 'SUPERSEDED'
            ? '该报告已被新基线取代，不能再次确认。'
            : gate.reportId === report.id
              ? gate.message
              : '当前门禁未指向这份报告；请刷新或先处理最新诊断。',
      }}
    />
  );
}
