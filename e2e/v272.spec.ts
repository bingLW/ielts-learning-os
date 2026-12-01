import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { businessToday } from '../src/lib/businessTime';
import { createDiagnosticSession } from '../src/lib/diagnostic/service';
import { addDays, isoWeek, splitAcrossMidnight, startOfIsoWeek, toBusinessDate, toUtcInstant } from '../src/lib/date';
import {
  answerCurrentDiagnostic,
  captureAction,
  captureBrowserDiagnostics,
  completeDiagnosticUi,
  createOverdueCarryoverFixture,
  currentDiagnosticItem,
  db,
  evidence,
  fillCurrentDiagnosticAnswer,
  invokeAction,
  log,
  postAction,
  setAiMode,
  submitCurrentDiagnosticUi,
  waitForDiagnosticAdvance,
  type ActionResultLike,
} from './helpers';
import { storageRoot } from './env';

const actionIds: Record<string, string> = {};
let originalBaselineAnswer = '';
const browserDiagnostics = new WeakMap<TestInfo, () => Promise<void>>();

function actionData<T>(result: ActionResultLike): T {
  expect(result.ok, result.error).toBe(true);
  return result.data as T;
}

async function saveSettings(page: Page, timezone: string, reviewDow = 0): Promise<void> {
  await page.goto('/settings');
  await page.locator('#timezone').selectOption(timezone);
  await page.locator('#review-dow').selectOption(String(reviewDow));
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await expect(page.getByText('设置已保存', { exact: true })).toBeVisible();
}

test.describe.serial('v2.7.3 Playwright browser E2E-01–10', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    const finalize = captureBrowserDiagnostics(page);
    browserDiagnostics.set(testInfo, () => finalize(testInfo));
  });

  test.afterEach(async ({}, testInfo) => {
    await browserDiagnostics.get(testInfo)?.();
  });

  test('E2E-01 empty install, static seed, homepage and first-use wizard', async ({ page }, testInfo) => {
    const prisma = db();
    const initial = {
      stages: await prisma.stage.count(),
      studyRecords: await prisma.studyRecord.count(),
      mistakes: await prisma.mistake.count(),
      planTasks: await prisma.planTask.count(),
      reports: await prisma.placementReport.count(),
      attempts: await prisma.diagnosticAttempt.count(),
      evidence: await prisma.evidenceRecord.count(),
    };
    expect(initial.stages).toBeGreaterThan(0);
    for (const key of ['studyRecords', 'mistakes', 'planTasks', 'reports', 'attempts', 'evidence'] as const) {
      expect(initial[key], key).toBe(0);
    }
    evidence(testInfo, 'empty-install-counts', initial);

    await page.goto('/');
    await expect(page).toHaveURL(/\/first-use$/);
    await expect(page.getByRole('button', { name: '开始健康检查', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '开始健康检查', exact: true }).click();
    await expect(page.getByRole('button', { name: '保存目标，下一步', exact: true })).toBeVisible();
    await page.getByLabel('雅思（IELTS）', { exact: true }).check();
    await page.getByLabel('雅思考试类型意向').selectOption('ACADEMIC');
    await page.getByRole('button', { name: '保存目标，下一步', exact: true }).click();
    await expect(page.getByRole('button', { name: '确认预算，下一步', exact: true })).toBeVisible();
    await page.getByLabel('默认学习日时长（分钟）').fill('60');
    await page.getByLabel('每周预算（分钟）').fill('360');
    for (const day of ['周日', '周一', '周二', '周三', '周四', '周五', '周六']) {
      await page.getByLabel(`${day}预算分钟`, { exact: true }).fill(day === '周日' ? '0' : '60');
    }
    await page.getByRole('button', { name: '确认预算，下一步', exact: true }).click();
    await expect(page.getByRole('button', { name: '同意并进入基线诊断', exact: true })).toBeVisible();
    await page.getByLabel('我已阅读并同意上述诊断与隐私说明，理解报告不是官方认证。', { exact: true }).check();
    await page.getByLabel('同意在启用外部 AI 时，将完成评分所需的最少作答内容发送给已配置的模型服务。', { exact: true }).check();
    await page.getByRole('button', { name: '同意并进入基线诊断', exact: true }).click();
    await expect(page.getByRole('button', { name: '开始基线诊断', exact: true })).toBeVisible();
    expect(await prisma.planTask.count()).toBe(0);
    log('E2E-01 passed', initial);
  });

  test('E2E-02 diagnosis gate blocks formal planning but maintenance remains recordable', async ({ page }, testInfo) => {
    const prisma = db();
    const asOfDate = await businessToday();
    await page.goto('/plan');
    await expect(page.getByText('Legacy 计划查看与执行入口', { exact: false }).first()).toBeVisible();
    expect(await prisma.planTask.count()).toBe(0);

    await page.goto('/records?new=1');
    await page.locator('#content').fill('E2E maintenance: reviewed a static reference list');
    await page.locator('#plannedMinutes').fill('5');
    await page.locator('#actualMinutes').fill('5');
    await page.locator('#outputText').fill('Maintenance output preserved without a personalized plan.');
    await page.getByRole('button', { name: '保存记录', exact: true }).click();
    await expect(page.getByText('记录已保存', { exact: true })).toBeVisible();
    expect(await prisma.studyRecord.count()).toBe(1);

    await page.goto('/planner');
    await expect(page.locator('[data-block="no-diagnosis"]')).toBeVisible();
    await page.goto('/planner/build?horizon=7');
    await expect(page.getByTestId('no-diagnosis-notice')).toBeVisible();
    const preview = await captureAction(page, () => page.getByRole('button', { name: '生成预览', exact: true }).click());
    actionIds.preview = preview.id;
    await expect(page.getByText('正式个性化计划需要已确认的有效基线', { exact: false })).toBeVisible();
    const direct = await invokeAction(page, preview.id, preview.payload[0]);
    expect(direct.ok).toBe(false);
    expect(direct.code).toBe('PRECONDITION');
    expect(direct.error).toContain('尚未完成基线诊断');
    expect(await prisma.planTask.count()).toBe(0);
    evidence(testInfo, 'gate-results', { asOfDate, direct, planTaskCount: 0, maintenanceRecordCount: 1 });
    log('E2E-02 passed', { previewAction: preview.id });
  });

  test('E2E-03 real UI four-skill diagnosis, evidence, baseline, low-confidence retest and history', async ({ page }, testInfo) => {
    const prisma = db();
    await setAiMode('valid');
    await page.goto('/first-use');
    await page.getByRole('button', { name: '开始基线诊断', exact: true }).click();
    await expect(page).toHaveURL(/\/diagnostics\/[^/]+$/);
    const sessionId = page.url().split('/').pop()!;

    const firstItem = await fillCurrentDiagnosticAnswer(page, sessionId);
    if (!firstItem) throw new Error('基线诊断没有当前题');
    const firstSubmit = await captureAction(page, () => submitCurrentDiagnosticUi(page));
    actionIds.submit = firstSubmit.id;
    await waitForDiagnosticAdvance(page, sessionId, firstItem);
    for (let index = 0; index < 40; index += 1) {
      if (!(await answerCurrentDiagnostic(page, sessionId))) break;
      if (index === 39) throw new Error('诊断队列超过 40 项');
    }
    const finalize = await captureAction(page, () => page.getByRole('button', { name: '生成能力画像与报告', exact: true }).first().click());
    actionIds.finalize = finalize.id;
    await expect(page).toHaveURL(/\/diagnostics\/report\/[^/]+$/);
    const reportId = page.url().split('/').pop()!;

    const report = await prisma.placementReport.findUniqueOrThrow({ where: { id: reportId }, include: { session: { include: { attempts: { include: { item: true, evidence: true, assessment: true } } } } } });
    const skills = new Set(report.session.attempts.map((attempt) => attempt.item.skill));
    for (const skill of ['LISTENING', 'READING', 'SPEAKING', 'WRITING', 'GRAMMAR', 'VOCABULARY']) {
      expect([...skills], `missing ${skill}`).toContain(skill);
    }
    expect(report.status).toBe('FINAL');
    expect(report.confidence).toBe('MEDIUM');
    expect(report.session.attempts.every((attempt) => attempt.status === 'SCORED')).toBe(true);
    expect(report.session.attempts.filter((attempt) => attempt.item.taskType === 'OPEN_TASK').every((attempt) => attempt.evidence && attempt.assessment)).toBe(true);
    originalBaselineAnswer = report.session.attempts.find((attempt) => attempt.item.skill === 'WRITING')!.responseText!;
    await expect(page.getByText(originalBaselineAnswer, { exact: false }).first()).toBeVisible();

    const baseline = await captureAction(page, () => page.getByRole('button', { name: '确认为当前有效基线', exact: true }).click());
    actionIds.baseline = baseline.id;
    await expect(page).toHaveURL(/\/first-use$/);
    expect((await prisma.placementReport.findUniqueOrThrow({ where: { id: reportId } })).status).toBe('ACTIVE_BASELINE');
    await page.getByRole('button', { name: '我已知晓，进入 Planner 预览并确认', exact: true }).click();
    await expect(page).toHaveURL(/\/planner\/build/);
    expect(await prisma.planTask.count()).toBe(0);

    await page.goto(`/diagnostics/report/${reportId}`);
    const retest = await captureAction(page, () => page.getByRole('button', { name: '发起补测', exact: true }).click());
    actionIds.retest = retest.id;
    await expect(page).toHaveURL(/\/diagnostics\/[^/]+$/);
    const retestSessionId = page.url().split('/').pop()!;
    await setAiMode('low');
    await completeDiagnosticUi(page, retestSessionId);
    const retestReportId = page.url().split('/').pop()!;
    const retestReport = await prisma.placementReport.findUniqueOrThrow({ where: { id: retestReportId }, include: { session: { include: { snapshots: true } } } });
    expect(retestReport.status).toBe('PROVISIONAL');
    expect(retestReport.session.snapshots.some((snapshot) => snapshot.needsFollowUp)).toBe(true);
    await expect(page.getByText('暂定：建议补测', { exact: true }).first()).toBeVisible();
    expect(await prisma.placementReport.count()).toBe(2);
    expect((await prisma.diagnosticAttempt.findFirstOrThrow({ where: { sessionId, item: { skill: 'WRITING' } } })).responseText).toBe(originalBaselineAnswer);
    await setAiMode('valid');
    evidence(testInfo, 'diagnostic-history', {
      reportId, retestReportId, status: retestReport.status,
      attempts: report.session.attempts.map((attempt) => ({ code: attempt.item.itemCode, skill: attempt.item.skill, response: attempt.responseText, evidenceId: attempt.evidenceId })),
      actionIds: { submit: firstSubmit.id, finalize: finalize.id, baseline: baseline.id, retest: retest.id },
    });
    log('E2E-03 passed', { reportId, retestReportId, sessionId, retestSessionId });
  });

  test('E2E-04 draft budgets 30/60/90, preview, exactly-once confirmation, idempotency and history', async ({ page }, testInfo) => {
    const duplicateKeyErrors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && message.text().includes('same key')) duplicateKeyErrors.push(message.text());
    });
    const prisma = db();
    const asOfDate = await businessToday();
    const baseline = await prisma.placementReport.findFirstOrThrow({ where: { status: 'ACTIVE_BASELINE' } });
    const proposal = await prisma.planProposal.findFirstOrThrow({
      where: { reportId: baseline.id, status: 'DRAFT' }, orderBy: { createdAt: 'desc' },
    });
    await page.goto(`/planner/build?horizon=7&proposal=${encodeURIComponent(proposal.id)}`);
    await page.getByRole('button', { name: '保存草稿', exact: true }).click();
    await expect(page.getByText('草稿已保存', { exact: false })).toBeVisible();
    const beforeDraft = await prisma.planTask.count();
    expect(beforeDraft).toBe(0);

    const previews: unknown[] = [];
    for (const budget of [30, 60, 90]) {
      await page.getByRole('spinbutton', { name: /当日预算/ }).fill(String(budget));
      await page.getByRole('button', { name: '生成预览', exact: true }).click();
      await expect(page.getByTestId('plan-preview')).toBeVisible();
      await expect(page.getByText('预览：7 天', { exact: false })).toBeVisible();
      expect(await prisma.planTask.count()).toBe(0);
      previews.push({ budget, snapshot: await page.getByTestId('plan-preview').innerText() });
    }
    await page.getByRole('spinbutton', { name: /当日预算/ }).fill('90');
    await page.getByRole('button', { name: '生成预览', exact: true }).click();
    await expect(page.getByTestId('plan-preview')).toBeVisible();
    const stageConsent = page.getByRole('checkbox', { name: /确认激活「.*」阶段/ });
    if (await stageConsent.isVisible()) await stageConsent.check();
    const beforeConfirm = await prisma.planTask.count();
    const confirm = await captureAction(page, () => page.getByRole('button', { name: '确认写入计划', exact: true }).click());
    actionIds.confirm = confirm.id;
    await expect(page.getByText('已确认：版本', { exact: false })).toBeVisible();
    const afterConfirm = await prisma.planTask.count();
    const written = afterConfirm - beforeConfirm;
    expect(written).toBeGreaterThan(0);
    expect(await prisma.firstUseState.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({
      status: 'COMPLETED', currentStep: 'COMPLETED', completedAt: expect.any(Date),
    });
    const duplicate = await invokeAction(page, confirm.id, confirm.payload[0]);
    expect(duplicate.ok).toBe(false);
    expect(duplicate.code).toBe('CONFLICT');
    expect(await prisma.planTask.count()).toBe(afterConfirm);
    expect(await prisma.planVersion.count({ where: { idempotencyKey: (confirm.payload[0] as { previewToken: string }).previewToken } })).toBe(1);
    expect(await prisma.planningSnapshot.count()).toBeGreaterThanOrEqual(2);
    await page.goto('/planner/history');
    await expect(page.getByText(asOfDate, { exact: false }).first()).toBeVisible();
    expect(duplicateKeyErrors).toEqual([]);
    evidence(testInfo, 'plan-confirmation', { asOfDate, previews, written, duplicate, confirmAction: confirm.id, duplicateKeyErrors });
    log('E2E-04 passed', { asOfDate, written, tasks: afterConfirm });
  });

  test('E2E-05 real timer, result, original evidence, mistake/review and correct Dashboard/weekly totals', async ({ page }, testInfo) => {
    test.setTimeout(600_000);
    const prisma = db();
    const asOfDate = await businessToday();
    const task = await prisma.planTask.findFirstOrThrow({ where: { planDate: asOfDate, status: { in: ['TODO', 'IN_PROGRESS'] } }, orderBy: { sortOrder: 'asc' } });
    await page.goto('/plan');
    const activeRow = page.getByTestId(`plan-task-${task.id}`);
    await activeRow.getByRole('button', { name: '开始计时', exact: true }).click();
    await expect(activeRow.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
    const runningState = await prisma.planTask.findUniqueOrThrow({ where: { id: task.id } });
    expect(runningState.timerStatus).toBe('RUNNING');
    expect(runningState.timerStartedAt).not.toBeNull();
    expect(runningState.timerVersion).toBeGreaterThan(task.timerVersion);
    await page.reload();
    await expect(activeRow.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      timerStatus: 'RUNNING',
      timerStartedAt: runningState.timerStartedAt,
      timerVersion: runningState.timerVersion,
    });
    const secondTab = await page.context().newPage();
    await secondTab.goto('/plan');
    await expect(secondTab.getByTestId(`plan-task-${task.id}`).getByRole('button', { name: '暂停', exact: true })).toBeVisible();
    expect(await prisma.planTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
      timerStatus: 'RUNNING',
      timerStartedAt: runningState.timerStartedAt,
      timerVersion: runningState.timerVersion,
    });
    await secondTab.close();
    await page.waitForTimeout(62_000);
    await activeRow.getByRole('button', { name: '暂停', exact: true }).click();
    await expect(page.getByText(/低于有效阈值.*记为误触/)).toBeVisible();
    const shortSession = await prisma.studySession.findFirstOrThrow({ where: { taskId: task.id }, orderBy: { createdAt: 'desc' }, include: { daySplits: true } });
    expect(shortSession.anomalyFlag).toBe(true);
    expect(shortSession.daySplits.reduce((sum, split) => sum + split.minutes, 0)).toBe(0);

    await activeRow.getByRole('button', { name: '继续计时', exact: true }).click();
    await expect(activeRow.getByRole('button', { name: '暂停', exact: true })).toBeVisible();
    await page.waitForTimeout(370_000);
    await activeRow.getByRole('button', { name: '暂停', exact: true }).click();
    await expect(page.getByText(/已记录 [1-9]\d* 分钟/)).toBeVisible();
    await activeRow.getByRole('button', { name: '标记结果', exact: true }).click();
    await activeRow.getByRole('button', { name: '已完成', exact: true }).click();
    await expect(page.getByText('已标记为「已完成」', { exact: true })).toBeVisible();
    const session = await prisma.studySession.findFirstOrThrow({ where: { taskId: task.id }, orderBy: { createdAt: 'desc' }, include: { daySplits: true } });
    const net = session.daySplits.reduce((sum, split) => sum + split.minutes, 0);
    expect(net).toBeGreaterThanOrEqual(1);
    expect((await prisma.planTask.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('DONE');

    const artifactPath = resolve(storageRoot, 'uploads', 'e2e-original-answer.txt');
    mkdirSync(dirname(artifactPath), { recursive: true });
    const originalAnswer = 'Original E2E answer: The library closes at six, but the meeting moved to the main hall.';
    writeFileSync(artifactPath, originalAnswer);
    await page.goto('/evidence');
    await page.getByRole('button', { name: '录入证据', exact: true }).click();
    await page.locator('#ev-type').selectOption('APPLIED_TASK');
    await page.locator('#ev-output').fill(originalAnswer);
    await page.locator('#ev-anchor').fill('sentence 1');
    await page.getByLabel('附加录音 / 作文 / 评分单等文件', { exact: true }).check();
    await page.locator('#ev-file').fill(artifactPath);
    await page.locator('#ev-file-type').selectOption('WRITING');
    await page.getByRole('button', { name: '保存证据', exact: true }).click();
    await expect(page.getByText('实际应用已保存', { exact: false })).toBeVisible();
    const savedEvidence = await prisma.evidenceRecord.findFirstOrThrow({ where: { outputText: originalAnswer }, orderBy: { createdAt: 'desc' } });
    expect(savedEvidence.outputText).toBe(originalAnswer);
    const attachment = await prisma.evidenceAttachment.findFirstOrThrow({ where: { linkedEntity: 'EVIDENCE_RECORD', linkedId: savedEvidence.id } });
    expect(attachment.fileUri).toBe('storage/uploads/e2e-original-answer.txt');

    await page.goto('/mistakes');
    await page.getByRole('button', { name: '录入错题', exact: true }).click();
    await page.locator('#mk-point').fill('E2E 定语从句关系词');
    await page.locator('#mk-question').fill('The book ___ I bought was useful.');
    await page.locator('#mk-my').fill('who');
    await page.locator('#mk-correct').fill('which');
    await page.locator('#mk-reason').fill('把指物的先行词误当成指人，忽略了宾语位置。');
    await page.getByRole('button', { name: '录入错题', exact: true }).last().click();
    await expect(page.getByText('错题已录入', { exact: true })).toBeVisible();
    const mistake = await prisma.mistake.findFirstOrThrow({ where: { knowledgePoint: 'E2E 定语从句关系词' } });
    const review = await prisma.reviewTask.findFirstOrThrow({ where: { targetType: 'MISTAKE', targetId: mistake.id } });
    expect(review.dueDate > asOfDate).toBe(true);
    await page.goto('/review');
    const reviewRow = page.locator('li').filter({ hasText: mistake.knowledgePoint }).first();
    await expect(reviewRow).toContainText(review.dueDate);
    await reviewRow.getByRole('button', { name: '通过', exact: true }).click();
    await expect(page.getByText(`已记录：${review.targetLabel}`, { exact: true })).toBeVisible();
    expect((await prisma.reviewTask.findUniqueOrThrow({ where: { id: review.id } })).status).toBe('DONE');

    await page.goto('/');
    const dashboardNet = page.getByText('今日 · 实际净时长', { exact: true }).locator('..').locator('..');
    await expect(dashboardNet).toContainText(`${net} 分`);
    await page.goto('/weekly');
    const weeklyNet = page.getByText('净学习时长', { exact: true }).first().locator('..');
    await expect(weeklyNet).toContainText(`${net} 分`);
    const splitTotal = await prisma.studySessionDaySplit.aggregate({ where: { session: { taskId: task.id } }, _sum: { minutes: true } });
    expect(splitTotal._sum.minutes).toBe(net);
    evidence(testInfo, 'study-session', { taskId: task.id, sessionId: session.id, startedAt: session.startedAt, endedAt: session.endedAt, net, evidenceId: savedEvidence.id, mistakeId: mistake.id, reviewId: review.id });
    log('E2E-05 passed', { taskId: task.id, net });
  });

  test('E2E-06 carryover PROMOTE DEMOTE BACKLOG ABANDON and duplicate confirmation', async ({ page }, testInfo) => {
    const prisma = db();
    const asOfDate = await businessToday();
    await createOverdueCarryoverFixture(asOfDate);
    const fixtureTaskIds = ['e2e-promote', 'e2e-demote', 'e2e-backlog', 'e2e-abandon'];
    const fixtureSessions = await prisma.studySession.findMany({ where: { taskId: { in: fixtureTaskIds } }, include: { daySplits: true } });
    expect(fixtureSessions).toHaveLength(1);
    expect(fixtureSessions[0].taskId).toBe('e2e-promote');
    expect(fixtureSessions[0].daySplits.reduce((sum, split) => sum + split.minutes, 0)).toBe(20);
    expect(await prisma.studySession.count({ where: { taskId: { in: fixtureTaskIds.filter((id) => id !== 'e2e-promote') } } })).toBe(0);
    await page.goto(`/planner/build?horizon=1&date=${asOfDate}&budget=200`);
    await page.getByRole('spinbutton', { name: /当日预算/ }).fill('200');
    await page.getByRole('button', { name: '生成预览', exact: true }).click();
    const preview = page.getByTestId('plan-preview');
    await expect(preview).toBeVisible();
    await expect(page.getByTestId('carryover-preview')).toContainText('今日纳入');
    await expect(page.getByTestId('carryover-preview')).toContainText('降低优先级后纳入');
    await expect(page.getByTestId('carryover-preview')).toContainText('进入 Backlog');
    await expect(page.getByTestId('carryover-preview')).toContainText('本次放弃');
    const confirm = await captureAction(page, () => page.getByRole('button', { name: '确认写入计划', exact: true }).click());
    actionIds.confirm = confirm.id;
    await expect(page.getByText('已确认：版本', { exact: false })).toBeVisible();
    const states = await Promise.all(['e2e-promote', 'e2e-demote', 'e2e-backlog', 'e2e-abandon'].map((id) => prisma.planTask.findUniqueOrThrow({ where: { id } })));
    expect(states[0]).toMatchObject({ planDate: asOfDate, status: 'TODO', priority: 'P0', movedCount: 1, plannedMinutes: 10, actualMinutes: 0 });
    expect(states[1]).toMatchObject({ planDate: asOfDate, status: 'TODO', priority: 'P1', movedCount: 1 });
    expect(states[2]).toMatchObject({ status: 'DEFERRED', movedCount: 1 });
    expect(states[3]).toMatchObject({ status: 'CANCELLED', movedCount: 2 });
    const duplicate = await invokeAction(page, confirm.id, confirm.payload[0]);
    expect(duplicate.ok).toBe(false);
    expect(duplicate.code).toBe('CONFLICT');
    expect((await prisma.planTask.findUniqueOrThrow({ where: { id: 'e2e-promote' } })).movedCount).toBe(1);
    evidence(testInfo, 'carryover-states', { asOfDate, states, duplicate, fixtureSessions, actualSource: 'StudySessionDaySplit.minutes' });
    log('E2E-06 passed', { asOfDate });
  });

  test('E2E-07 timezone, midnight, ISO week and DST boundaries with browser attribution', async ({ page }, testInfo) => {
    const prisma = db();
    const realTimerBoundaryCoverage = {
      status: 'SERVICE_INTEGRATION_COVERED_BROWSER_RESTORE_COVERED',
      reason: 'Cross-midnight, pause/resume, idempotency and DST use injected clocks in timerService.integration.test.ts; browser reload and second-tab restore are covered in E2E-05.',
    };
    testInfo.annotations.push({ type: 'coverage', description: realTimerBoundaryCoverage.reason });
    await saveSettings(page, 'Asia/Shanghai', 0);
    expect((await prisma.userProfile.findUniqueOrThrow({ where: { id: 1 } })).timezone).toBe('Asia/Shanghai');
    expect(toBusinessDate(new Date('2026-10-31T15:59:00Z'), 'Asia/Shanghai')).toBe('2026-10-31');
    expect(toBusinessDate(new Date('2026-10-31T16:00:00Z'), 'Asia/Shanghai')).toBe('2026-11-01');
    await saveSettings(page, 'America/New_York', 0);
    expect((await prisma.userProfile.findUniqueOrThrow({ where: { id: 1 } })).timezone).toBe('America/New_York');
    const shanghaiToday = await businessToday();
    expect(shanghaiToday).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    expect(startOfIsoWeek('2026-11-01')).toBe('2026-10-26');
    expect(isoWeek('2026-11-01')).toEqual({ isoYear: 2026, isoWeek: 44 });
    expect(() => toUtcInstant('2026-03-08', '02:30', 'America/New_York')).toThrow();
    const spring = splitAcrossMidnight('2026-03-08T06:30:00Z', 90, 'America/New_York');
    const fall = splitAcrossMidnight('2026-11-01T04:30:00Z', 90, 'America/New_York');
    expect(spring).toEqual([{ date: '2026-03-08', minutes: 90 }]);
    expect(fall).toEqual([{ date: '2026-11-01', minutes: 90 }]);
    const midnight = splitAcrossMidnight('2026-10-31T15:50:00Z', 20, 'Asia/Shanghai');
    expect(midnight).toEqual([{ date: '2026-10-31', minutes: 10 }, { date: '2026-11-01', minutes: 10 }]);

    const stage = await prisma.stage.findFirstOrThrow({ where: { status: 'ACTIVE' } });
    const task = await prisma.planTask.create({ data: {
      id: 'e2e-midnight-task', stageId: stage.id, planDate: '2026-11-01', module: 'LISTENING', skill: 'LISTENING',
      primarySkill: 'LISTENING', plannedMinutes: 20, status: 'TODO', sourceKind: 'MANUAL', track: 'GENERAL_ENGLISH',
    } });
    // Browser attribution fixture only: this is not presented as a real timer
    // start/end chain because the server clock cannot be injected in E2E.
    const session = await prisma.studySession.create({ data: {
      taskId: task.id, startedAt: new Date('2026-10-31T15:50:00Z'), endedAt: new Date('2026-10-31T16:10:00Z'),
      activeMinutes: 20, sessionDate: '2026-10-31', terminatedReason: 'COMPLETED', skill: 'LISTENING',
      daySplits: { create: [{ date: '2026-10-31', minutes: 10 }, { date: '2026-11-01', minutes: 10 }] },
    } });
    await prisma.reviewTask.create({ data: {
      id: 'e2e-midnight-review', targetType: 'MISTAKE', targetId: 'e2e-midnight-mistake', targetLabel: '跨午夜复习样本',
      intervalCode: 'MANUAL', dueDate: '2026-11-01', status: 'PENDING', estMinutes: 5,
    } });
    await page.goto('/weekly?year=2026&week=44');
    await expect(page.getByText('净学习时长', { exact: true }).first().locator('..')).toContainText('10 分');
    await page.goto('/plan?date=2026-11-01');
    await expect(page.getByText('学习计划 · 2026-11-01', { exact: true })).toBeVisible();
    await page.goto('/review');
    await expect(page.getByText('跨午夜复习样本', { exact: true })).toBeVisible();
    await expect(page.getByText('到期 2026-11-01', { exact: true })).toBeVisible();
    await saveSettings(page, 'Asia/Singapore', 0);
    evidence(testInfo, 'timezone-boundaries', { shanghaiToday, spring, fall, midnight, sessionId: session.id, taskId: task.id, realTimerBoundaryCoverage });
    log('E2E-07 partial passed', { spring, fall, midnight, realTimerBoundaryCoverage });
  });

  test('E2E-08 provider failures, invalid AI, upload rejection/failure, conflicts, transaction rollback and duplicate submit', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    const prisma = db();
    expect(actionIds.submit, 'E2E-03 must capture submit action first').toBeTruthy();
    expect(actionIds.preview, 'E2E-02/04 must capture preview action first').toBeTruthy();
    expect(actionIds.confirm, 'E2E-04 must capture confirm action first').toBeTruthy();
    await page.goto('/diagnostics');
    const providerResults: unknown[] = [];
    const advanceToOpenTask = async (sessionId: string) => {
      let item = await currentDiagnosticItem(sessionId);
      if (!item) throw new Error(`诊断会话 ${sessionId} 没有当前题`);
      for (let index = 0; index < 15 && item !== null && item.taskType !== 'OPEN_TASK'; index += 1) {
        const itemId = item.id;
        const result = await invokeAction(page, actionIds.submit, {
          sessionId, itemId,
          responseText: item.correctAnswer ?? '',
          timeSpentSec: 20, clientRequestId: randomUUID(),
        });
        expect(result.ok, result.error).toBe(true);
        item = await currentDiagnosticItem(sessionId);
      }
      if (!item) throw new Error('诊断队列意外结束');
      expect(item.taskType).toBe('OPEN_TASK');
      return item;
    };
    const faultExpectations = {
      unavailable: { code: 'SERVER_ERROR', status: 'ERROR', attempts: 2, usage: null },
      'invalid-json': { code: 'JSON_PARSE_ERROR', status: 'INVALID_OUTPUT', attempts: 1, usage: { input: 10, output: 5 } },
      'invalid-schema': { code: 'SCHEMA_VALIDATION_ERROR', status: 'INVALID_OUTPUT', attempts: 1, usage: { input: 10, output: 5 } },
    } as const;
    for (const mode of ['unavailable', 'invalid-json', 'invalid-schema'] as const) {
      await setAiMode(mode);
      const created = await createDiagnosticSession(prisma, {
        includeEmlr: false, goals: ['IELTS'],
        background: { examType: 'ACADEMIC', recordingConsent: false, externalAiConsent: true },
      });
      const item = await advanceToOpenTask(created.sessionId);
      const answer = `Preserved provider failure answer ${mode} ${item.itemCode}. This original response must remain available even when the configured provider cannot return a valid evaluation.`;
      const logsBefore = await prisma.aICallLog.count();
      const planCountsBefore = {
        tasks: await prisma.planTask.count(),
        versions: await prisma.planVersion.count(),
        snapshots: await prisma.planningSnapshot.count(),
        evidence: await prisma.evidenceRecord.count(),
        turns: await prisma.aILearningTurn.count(),
      };
      const result = await invokeAction(page, actionIds.submit, {
        sessionId: created.sessionId, itemId: item.id, responseText: answer,
        timeSpentSec: 30, clientRequestId: randomUUID(),
      });
      expect(result.ok, result.error).toBe(true);
      expect(actionData<{ status: string; pendingEvaluation: boolean }>(result)).toMatchObject({ status: 'NEEDS_REVIEW', pendingEvaluation: true });
      const attempt = await prisma.diagnosticAttempt.findFirstOrThrow({ where: { sessionId: created.sessionId, itemId: item.id }, orderBy: { sequence: 'desc' } });
      expect(attempt.responseText).toBe(answer);
      expect(attempt.evidenceId).toBeNull();

      const expected = faultExpectations[mode];
      const logs = await prisma.aICallLog.findMany({ orderBy: { createdAt: 'asc' }, skip: logsBefore });
      expect(logs).toHaveLength(expected.attempts);
      expect(new Set(logs.map((log) => log.requestId)).size).toBe(expected.attempts);
      for (const log of logs) {
        expect(log.provider).toBe('openai-compatible');
        expect(log.model).toBe('e2e-local-fixture');
        expect(log.status).toBe(expected.status);
        expect(log.errorCode).toBe(expected.code);
        expect(log.redactedMetadataJson).not.toContain('e2e-local-fixture-key');
        if (expected.usage === null) {
          expect(log.inputTokens).toBeNull();
          expect(log.outputTokens).toBeNull();
          expect(log.estimatedCostUsd).toBeNull();
        } else {
          expect(log.inputTokens).toBe(expected.usage.input);
          expect(log.outputTokens).toBe(expected.usage.output);
          expect(log.estimatedCostUsd).not.toBeNull();
        }
      }
      expect({
        tasks: await prisma.planTask.count(),
        versions: await prisma.planVersion.count(),
        snapshots: await prisma.planningSnapshot.count(),
        evidence: await prisma.evidenceRecord.count(),
        turns: await prisma.aILearningTurn.count(),
      }).toEqual(planCountsBefore);
      providerResults.push({
        mode, sessionId: created.sessionId, attemptId: attempt.id, status: attempt.status,
        preserved: true, errorCode: expected.code, callStatus: expected.status,
        attempts: logs.length, requestIds: logs.map((log) => log.requestId),
        unknownMetering: expected.usage === null, businessWritesUnchanged: true,
      });
    }
    await setAiMode('valid');

    const recoveredSession = await createDiagnosticSession(prisma, {
      includeEmlr: false, goals: ['IELTS'],
      background: { examType: 'ACADEMIC', recordingConsent: false, externalAiConsent: true },
    });
    const recoveredItem = await advanceToOpenTask(recoveredSession.sessionId);
    const recoveredAnswer = 'After the provider recovered, I wrote a new independent response and kept the original text intact. This answer describes a short trip I took last summer with my family near the sea.';
    const evidenceBeforeRecovery = await prisma.evidenceRecord.count();
    const logsBeforeRecovery = await prisma.aICallLog.count();
    const planCountsBeforeRecovery = {
      tasks: await prisma.planTask.count(),
      versions: await prisma.planVersion.count(),
      snapshots: await prisma.planningSnapshot.count(),
    };
    const recovered = await invokeAction(page, actionIds.submit, {
      sessionId: recoveredSession.sessionId, itemId: recoveredItem.id, responseText: recoveredAnswer,
      timeSpentSec: 30, clientRequestId: randomUUID(),
    });
    expect(recovered.ok, recovered.error).toBe(true);
    expect(actionData<{ status: string; pendingEvaluation: boolean }>(recovered)).toMatchObject({ status: 'SCORED', pendingEvaluation: false });
    const recoveredAttempt = await prisma.diagnosticAttempt.findFirstOrThrow({
      where: { sessionId: recoveredSession.sessionId, itemId: recoveredItem.id }, orderBy: { sequence: 'desc' },
    });
    expect(recoveredAttempt.responseText).toBe(recoveredAnswer);
    expect(recoveredAttempt.evidenceId).not.toBeNull();
    const recoveredEvidence = await prisma.evidenceRecord.findUniqueOrThrow({ where: { id: recoveredAttempt.evidenceId! } });
    expect(recoveredEvidence.outputText).toContain(recoveredAnswer);
    expect(await prisma.evidenceRecord.count()).toBe(evidenceBeforeRecovery + 1);
    const recoveryLogs = await prisma.aICallLog.findMany({ orderBy: { createdAt: 'asc' }, skip: logsBeforeRecovery });
    expect(recoveryLogs).toHaveLength(1);
    expect(recoveryLogs[0]).toMatchObject({ status: 'OK', errorCode: null, inputTokens: 10, outputTokens: 5 });
    expect(recoveryLogs[0].estimatedCostUsd).not.toBeNull();
    expect({
      tasks: await prisma.planTask.count(),
      versions: await prisma.planVersion.count(),
      snapshots: await prisma.planningSnapshot.count(),
    }).toEqual(planCountsBeforeRecovery);
    providerResults.push({
      mode: 'valid-recovery', sessionId: recoveredSession.sessionId, attemptId: recoveredAttempt.id,
      status: recoveredAttempt.status, evidenceId: recoveredAttempt.evidenceId, preserved: true,
      attempts: recoveryLogs.length, requestIds: recoveryLogs.map((log) => log.requestId),
      businessWritesUnchanged: true,
    });

    const duplicateSession = await createDiagnosticSession(prisma, {
      includeEmlr: false, goals: ['IELTS'], background: { examType: 'ACADEMIC', recordingConsent: false, externalAiConsent: true },
    });
    const duplicateItem = await currentDiagnosticItem(duplicateSession.sessionId);
    if (!duplicateItem) throw new Error('重复提交诊断会话没有当前题');
    const requestId = randomUUID();
    const duplicatePayload = { sessionId: duplicateSession.sessionId, itemId: duplicateItem.id, responseText: duplicateItem.correctAnswer, timeSpentSec: 10, clientRequestId: requestId };
    const first = await invokeAction(page, actionIds.submit, duplicatePayload);
    const second = await invokeAction(page, actionIds.submit, duplicatePayload);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(await prisma.diagnosticAttempt.count({ where: { sessionId: duplicateSession.sessionId, itemId: duplicateItem.id } })).toBe(1);

    const invalidForm = new FormData();
    invalidForm.append('file', new Blob(['not audio'], { type: 'audio/mpeg' }), 'rejected.mp3');
    invalidForm.append('meta', JSON.stringify({ title: 'rejected E2E audio' }));
    const rejectedUpload = await page.request.post('/api/upload-audio', { multipart: invalidForm, failOnStatusCode: false });
    expect(rejectedUpload.status()).toBe(400);
    expect((await rejectedUpload.json()).ok).toBe(false);

    const wav = Buffer.alloc(44 + 32_000);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(32_000, 40);
    const uploadsBefore = await prisma.audioAsset.count();
    chmodSync(resolve(storageRoot, 'uploads'), 0o500);
    try {
      const failedForm = new FormData();
      failedForm.append('file', new Blob([wav], { type: 'audio/wav' }), 'failure.wav');
      failedForm.append('meta', JSON.stringify({ title: 'storage failure E2E audio' }));
      const failed = await page.request.post('/api/upload-audio', { multipart: failedForm, failOnStatusCode: false });
      expect(failed.status()).toBe(500);
      expect((await failed.json()).ok).toBe(false);
    } finally {
      chmodSync(resolve(storageRoot, 'uploads'), 0o700);
    }
    expect(await prisma.audioAsset.count()).toBe(uploadsBefore);

    const filesBeforeMetadataFailure = readdirSync(resolve(storageRoot, 'uploads')).sort();
    await prisma.$executeRawUnsafe('CREATE TRIGGER e2e_fail_audio_metadata BEFORE INSERT ON "AudioAsset" BEGIN SELECT RAISE(ABORT, \'e2e injected audio metadata failure\'); END');
    try {
      const metadataForm = new FormData();
      metadataForm.append('file', new Blob([wav], { type: 'audio/wav' }), 'metadata-failure.wav');
      metadataForm.append('meta', JSON.stringify({ title: 'metadata failure E2E audio' }));
      const metadataFailure = await page.request.post('/api/upload-audio', { multipart: metadataForm, failOnStatusCode: false });
      expect(metadataFailure.status()).toBe(500);
      expect((await metadataFailure.json()).ok).toBe(false);
      expect(await prisma.audioAsset.count()).toBe(uploadsBefore);
      expect(readdirSync(resolve(storageRoot, 'uploads')).sort()).toEqual(filesBeforeMetadataFailure);
      evidence(testInfo, 'audio-metadata-rollback', { status: metadataFailure.status(), audioAssetCount: uploadsBefore, physicalFilesUnchanged: true });
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_fail_audio_metadata');
    }

    const asOfDate = await businessToday();
    const staleDate = addDays(asOfDate, 21);
    const previewInput = { purpose: 'GENERATE', asOfDate: staleDate, horizonDays: 1, budgetOverrideMinutes: 120, allowAi: false };
    const stalePreview = actionData<{ snapshotId: string; previewToken: string }>(await invokeAction(page, actionIds.preview, previewInput));
    const stage = await prisma.stage.findFirstOrThrow({ where: { status: 'ACTIVE' } });
    const raceId = `e2e-race-${Date.now()}`;
    await prisma.planTask.create({ data: {
      id: raceId, stageId: stage.id, planDate: addDays(staleDate, -1), module: 'READING', skill: 'READING', primarySkill: 'READING',
      plannedMinutes: 10, status: 'MISSED', priority: 'P1', sourceKind: 'MANUAL', track: 'GENERAL_ENGLISH',
    } });
    const conflict = await invokeAction(page, actionIds.confirm, { ...previewInput, snapshotId: stalePreview.snapshotId, previewToken: stalePreview.previewToken });
    expect(conflict.ok).toBe(false);
    expect(conflict.code).toBe('CONFLICT');
    await prisma.planTask.delete({ where: { id: raceId } });

    const raceDate = addDays(asOfDate, 14);
    const raceInput = { purpose: 'REPLAN' as const, asOfDate: raceDate, horizonDays: 1, budgetOverrideMinutes: 120, allowAi: false };
    const racePreview = actionData<{ snapshotId: string; previewToken: string }>(await invokeAction(page, actionIds.preview, raceInput));
    expect(await prisma.planTask.count({ where: { planDate: raceDate } })).toBe(0);
    const tasksBeforeRace = await prisma.planTask.count();
    const versionsBeforeRace = await prisma.planVersion.count();
    const racePayload = { ...raceInput, snapshotId: racePreview.snapshotId, previewToken: racePreview.previewToken };
    // All requests are started before awaiting any response and carry the same token.
    const confirmations = await Promise.all(Array.from({ length: 4 }, () => invokeAction(page, actionIds.confirm, racePayload)));
    const successful = confirmations.filter((result) => result.ok);
    const rejectedConfirmations = confirmations.filter((result) => !result.ok);
    expect(successful).toHaveLength(1);
    expect(rejectedConfirmations).toHaveLength(3);
    for (const result of rejectedConfirmations) expect(result.code, result.error).toBe('CONFLICT');
    const committed = actionData<{ version: number; versionId: string; writtenTaskCount: number }>(successful[0]);
    const raceVersions = await prisma.planVersion.findMany({ where: { idempotencyKey: racePreview.previewToken } });
    const raceTasks = await prisma.planTask.findMany({ where: { planDate: raceDate } });
    expect(raceVersions).toHaveLength(1);
    expect(raceVersions[0].id).toBe(committed.versionId);
    expect(raceTasks).toHaveLength(committed.writtenTaskCount);
    expect(raceTasks.every((task) => task.planVersion === committed.version)).toBe(true);
    expect(await prisma.planVersion.count()).toBe(versionsBeforeRace + 1);
    expect(await prisma.planTask.count()).toBe(tasksBeforeRace + committed.writtenTaskCount);
    expect(await prisma.planningSnapshot.count({ where: { id: racePreview.snapshotId } })).toBe(1);
    evidence(testInfo, 'same-token-concurrency', {
      raceDate, previewToken: racePreview.previewToken, requestCount: confirmations.length,
      successCount: successful.length, conflictCount: rejectedConfirmations.length, committed,
      versionCount: raceVersions.length, taskCount: raceTasks.length,
    });

    const transactionDate = addDays(raceDate, 1);
    const transactionInput = { purpose: 'REPLAN' as const, asOfDate: transactionDate, horizonDays: 1, budgetOverrideMinutes: 120, allowAi: false };
    const transactionPreview = actionData<{ snapshotId: string; previewToken: string }>(await invokeAction(page, actionIds.preview, transactionInput));
    const tasksBeforeFailure = await prisma.planTask.count();
    const versionsBeforeFailure = await prisma.planVersion.count();
    const snapshotsBeforeFailure = await prisma.planningSnapshot.count();
    await prisma.$executeRawUnsafe('CREATE TRIGGER e2e_fail_plan_task BEFORE INSERT ON "PlanTask" BEGIN SELECT RAISE(ABORT, \'e2e injected transaction failure\'); END');
    try {
      const failedConfirm = await postAction(page, actionIds.confirm, { ...transactionInput, snapshotId: transactionPreview.snapshotId, previewToken: transactionPreview.previewToken });
      expect([500, 200]).toContain(failedConfirm.status);
      if (failedConfirm.status === 200) expect(failedConfirm.text).toContain('"ok":false');
      expect(await prisma.planTask.count()).toBe(tasksBeforeFailure);
      expect(await prisma.planVersion.count()).toBe(versionsBeforeFailure);
      expect(await prisma.planningSnapshot.count()).toBe(snapshotsBeforeFailure);
      evidence(testInfo, 'transaction-failure-response', { status: failedConfirm.status, response: failedConfirm.text.slice(0, 2000) });
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS e2e_fail_plan_task');
    }
    evidence(testInfo, 'failure-matrix', {
      providerResults, duplicateAttemptCount: 1, rejectedUploadStatus: rejectedUpload.status(), conflict,
      sameTokenConcurrency: { successCount: successful.length, conflictCount: rejectedConfirmations.length, versionCount: raceVersions.length, taskCount: raceTasks.length },
      transactionRollback: true,
    });
    log('E2E-08 passed', { providerModes: providerResults, conflictCode: conflict.code, concurrentSuccesses: successful.length, concurrentConflicts: rejectedConfirmations.length });
  });

  test('E2E-09 due delayed retest completion and persisted weekly review', async ({ page }, testInfo) => {
    const prisma = db();
    const asOfDate = await businessToday();
    const baseline = await prisma.placementReport.findFirstOrThrow({
      where: { status: 'ACTIVE_BASELINE' },
      include: { session: { include: { attempts: { include: { evidence: true } } } } },
    });
    const baselineEvidence = baseline.session.attempts.find((attempt) => attempt.evidence?.evidenceType === 'BASELINE')?.evidence;
    if (!baselineEvidence?.outputText) throw new Error('有效基线缺少可复测的原始证据');
    const schedule = await prisma.retestSchedule.create({
      data: {
        parentEvidenceId: baselineEvidence.id,
        retestType: 'DELAYED',
        status: 'PENDING',
        dueDate: asOfDate,
        estMinutes: 10,
        idempotencyKey: `e2e-delayed-retest-${baselineEvidence.id}`,
        note: 'E2E 合成到期复测夹具；用于验证完成复测与证据链，不代表产品自动排期',
      },
    });

    await page.goto('/retest');
    const retestRow = page.locator('section').filter({ hasText: baselineEvidence.outputText.slice(0, 60) }).first();
    await expect(retestRow).toContainText(`到期 ${asOfDate}`);
    await retestRow.getByRole('link', { name: '完成复测', exact: true }).click();
    await expect(page.getByRole('heading', { name: '完成复测：延迟复测（平行材料）', exact: true })).toBeVisible();
    const retestOutput = 'Delayed E2E retest: I independently explained the library schedule change using two complete sentences without assistance.';
    await page.locator('#ev-output').fill(retestOutput);
    await page.locator('#ev-anchor').fill('sentence 1-2');
    await page.getByRole('button', { name: '保存证据', exact: true }).click();
    await expect(page).toHaveURL(/\/retest$/);
    await expect(page.getByText(/已完成 1/)).toBeVisible();
    const completed = await prisma.retestSchedule.findUniqueOrThrow({ where: { id: schedule.id } });
    expect(completed).toMatchObject({ status: 'DONE', completedEvidenceId: expect.any(String), completedAt: expect.any(Date) });
    const retestEvidence = await prisma.evidenceRecord.findUniqueOrThrow({ where: { id: completed.completedEvidenceId! } });
    expect(retestEvidence).toMatchObject({
      parentEvidenceId: baselineEvidence.id, chainRootId: baselineEvidence.chainRootId ?? baselineEvidence.id,
      evidenceType: 'DELAYED_RETEST', assistanceLevel: 'A0', outputText: retestOutput,
    });

    const week = isoWeek(asOfDate);
    await page.goto(`/weekly?year=${week.isoYear}&week=${week.isoWeek}`);
    for (let index = 0; index < 3; index += 1) {
      await page.locator(`#top3-name-${index}`).fill(`E2E 薄弱点 ${index + 1}`);
      await page.locator(`#top3-evidence-${index}`).fill(`合成复测样本 ${index + 1}：下周用平行材料复核`);
    }
    await page.locator('#weekly-note').fill('E2E 合成周复盘：保持独立作答，并在下周复核三个薄弱点。');
    await page.getByRole('button', { name: '保存周复盘', exact: true }).click();
    await expect(page.getByText('周复盘已保存', { exact: true })).toBeVisible();
    const weekly = await prisma.weeklyReview.findUniqueOrThrow({ where: { isoYear_isoWeek: week } });
    expect(weekly.isPartial).toBe(true);
    expect(Object.keys(JSON.parse(weekly.metrics) as Record<string, unknown>)).toHaveLength(13);
    expect(JSON.parse(weekly.top3Weaknesses)).toHaveLength(3);
    expect(weekly.reviewNote).toContain('E2E 合成周复盘');
    evidence(testInfo, 'retest-and-weekly-review', {
      baselineEvidenceId: baselineEvidence.id, scheduleId: schedule.id, retestEvidenceId: retestEvidence.id,
      retestStatus: completed.status, weeklyReviewId: weekly.id, week,
    });
    log('E2E-09 passed', { scheduleId: schedule.id, retestEvidenceId: retestEvidence.id, weeklyReviewId: weekly.id });
  });

  test('E2E-10 zero-minute budget and configured rest day create no tasks', async ({ page }, testInfo) => {
    const prisma = db();
    await page.goto('/planner/build');
    const asOfDate = await businessToday();
    const weekday = new Date(`${asOfDate}T00:00:00Z`).getUTCDay();
    const restDate = addDays(asOfDate, (7 - weekday) % 7);
    let zeroDate = '';
    for (let offset = 1; offset <= 90; offset += 1) {
      const candidate = addDays(asOfDate, offset);
      if (new Date(`${candidate}T00:00:00Z`).getUTCDay() === 0) continue;
      if (await prisma.planTask.count({ where: { planDate: candidate } }) === 0) {
        zeroDate = candidate;
        break;
      }
    }
    expect(zeroDate).not.toBe('');
    const todayTasksBefore = await prisma.planTask.count({ where: { planDate: asOfDate } });
    const overBudget = await invokeAction(page, actionIds.preview, {
      purpose: 'GENERATE', asOfDate, horizonDays: 1, budgetOverrideMinutes: 0, allowAi: false,
    });
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) expect(overBudget.code).toBe('PRECONDITION');
    expect(await prisma.planTask.count({ where: { planDate: asOfDate } })).toBe(todayTasksBefore);

    const zero = actionData<{ snapshotId: string; previewToken: string }>(await invokeAction(page, actionIds.preview, {
      purpose: 'GENERATE', asOfDate: zeroDate, horizonDays: 1, budgetOverrideMinutes: 0, allowAi: false,
    }));
    expect(zero.snapshotId).toBeTruthy();
    expect(await prisma.planTask.count({ where: { planDate: zeroDate } })).toBe(0);
    expect((await invokeAction(page, actionIds.confirm, {
      purpose: 'GENERATE', asOfDate: zeroDate, horizonDays: 1, budgetOverrideMinutes: 0, allowAi: false,
      snapshotId: zero.snapshotId, previewToken: zero.previewToken,
    })).ok).toBe(true);
    expect(await prisma.planTask.count({ where: { planDate: zeroDate } })).toBe(0);
    const rest = actionData<{ snapshotId: string; previewToken: string }>(await invokeAction(page, actionIds.preview, {
      purpose: 'GENERATE', asOfDate: restDate, horizonDays: 1, allowAi: false,
    }));
    expect(rest.snapshotId).toBeTruthy();
    expect((await invokeAction(page, actionIds.confirm, {
      purpose: 'GENERATE', asOfDate: restDate, horizonDays: 1, allowAi: false,
      snapshotId: rest.snapshotId, previewToken: rest.previewToken,
    })).ok).toBe(true);
    expect(await prisma.planTask.count({ where: { planDate: restDate } })).toBe(0);
    await page.goto(`/plan?date=${restDate}`);
    await expect(page.getByText(`学习计划 · ${restDate}`, { exact: true })).toBeVisible();
    await expect(page.locator('[data-testid^="plan-task-"]')).toHaveCount(0);
    evidence(testInfo, 'zero-and-rest-day', {
      asOfDate, zeroDate, restDate, overBudgetCode: overBudget.ok ? null : overBudget.code,
      zeroPreview: zero.snapshotId, restPreview: rest.snapshotId, createdTasks: 0,
    });
    log('E2E-10 passed', { asOfDate, zeroDate, restDate });
  });
});
