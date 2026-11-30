import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { expect, type Page, type TestInfo } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { addDays } from '../src/lib/date';
import { databaseUrl, resultsDir, runDir } from './env';

let client: PrismaClient | undefined;
export function db(): PrismaClient {
  if (!client) client = new PrismaClient({ datasourceUrl: databaseUrl });
  return client;
}

export function log(event: string, data: unknown = {}): void {
  appendFileSync(resolve(resultsDir, 'scenario.log'), `${new Date().toISOString()} ${event} ${JSON.stringify(data)}\n`);
}

export function captureBrowserDiagnostics(page: Page) {
  const events: Array<{ kind: string; text: string; url?: string; status?: number }> = [];
  page.on('pageerror', (error) => events.push({ kind: 'pageerror', text: error.message }));
  page.on('console', (message) => {
    if (message.type() === 'error') events.push({ kind: 'console', text: message.text() });
  });
  page.on('requestfailed', (request) => events.push({
    kind: 'requestfailed', text: request.failure()?.errorText ?? 'request failed', url: request.url(),
  }));
  page.on('response', (response) => {
    if (response.status() >= 400) events.push({
      kind: 'http-error', text: response.statusText(), url: response.url(), status: response.status(),
    });
  });
  return async (testInfo: TestInfo): Promise<void> => {
    const screenshot = resolve(resultsDir, 'evidence', `${testInfo.title.replace(/[^a-zA-Z0-9_.-]/g, '_')}-screenshot.png`);
    mkdirSync(dirname(screenshot), { recursive: true });
    await page.screenshot({ path: screenshot, fullPage: true });
    testInfo.attach('screenshot', { path: screenshot, contentType: 'image/png' });
    evidence(testInfo, 'browser-diagnostics', events);
  };
}

export function evidence(testInfo: TestInfo, name: string, data: unknown): string {
  mkdirSync(resolve(resultsDir, 'evidence'), { recursive: true });
  const safe = name.replace(/[^a-zA-Z0-9_.-]/g, '_');
  const file = resolve(resultsDir, 'evidence', `${testInfo.title.replace(/[^a-zA-Z0-9_.-]/g, '_')}-${safe}.json`);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  testInfo.attach(`evidence:${name}`, { path: file, contentType: 'application/json' });
  return file;
}

export interface ActionResultLike {
  ok: boolean;
  code?: string;
  error?: string;
  data?: unknown;
}

export interface CapturedAction {
  id: string;
  payload: unknown[];
  responseText: string;
}

export async function captureAction(page: Page, trigger: () => Promise<void>): Promise<CapturedAction> {
  const pending = page.waitForRequest((request) => Boolean(request.headers()['next-action']));
  // A locator/action failure must surface directly instead of being masked by the
  // still-pending request listener timing out.
  pending.catch(() => undefined);
  await trigger();
  const request = await pending;
  const raw = request.postData() || '[]';
  const payload = JSON.parse(raw) as unknown[];
  const response = await request.response();
  if (!response) throw new Error('Server Action 请求没有收到响应');
  return { id: request.headers()['next-action'], payload, responseText: await response.text() };
}

function parseActionResponse(text: string): ActionResultLike {
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const payload = line.slice(colon + 1);
    if (!payload.startsWith('{')) continue;
    try {
      const value = JSON.parse(payload) as ActionResultLike;
      if (typeof value.ok === 'boolean') return value;
    } catch {
      // React Flight may split large objects across lines; the final line is tried below.
    }
  }
  const matches = text.match(/\{"ok":(?:true|false)[^\n]*/g) ?? [];
  for (const match of matches) {
    try {
      const value = JSON.parse(match) as ActionResultLike;
      if (typeof value.ok === 'boolean') return value;
    } catch {
      // Ignore non-ActionResult Flight records.
    }
  }
  throw new Error(`无法解析 Server Action 响应：${text.slice(0, 1000)}`);
}

export async function postAction(page: Page, actionId: string, payload: unknown): Promise<{ status: number; text: string }> {
  const response = await page.request.post(page.url(), {
    headers: {
      'next-action': actionId,
      accept: 'text/x-component',
      'content-type': 'text/plain;charset=UTF-8',
      origin: new URL(page.url()).origin,
    },
    data: JSON.stringify([payload]),
    failOnStatusCode: false,
  });
  return { status: response.status(), text: await response.text() };
}

export async function invokeAction(page: Page, actionId: string, payload: unknown): Promise<ActionResultLike> {
  const response = await postAction(page, actionId, payload);
  return parseActionResponse(response.text);
}

export async function setAiMode(mode: 'valid' | 'low' | 'unavailable' | 'invalid-json' | 'invalid-schema' | 'delayed'): Promise<void> {
  const response = await fetch(`http://127.0.0.1:43127/__mode?mode=${mode}`);
  if (!response.ok) throw new Error(`无法切换 AI fixture：${response.status}`);
}

export async function currentDiagnosticItem(sessionId: string) {
  const session = await db().diagnosticSession.findUnique({ where: { id: sessionId }, select: { currentItemId: true } });
  if (!session?.currentItemId) return null;
  return db().diagnosticItem.findUnique({ where: { id: session.currentItemId } });
}

type CurrentDiagnosticItem = NonNullable<Awaited<ReturnType<typeof currentDiagnosticItem>>>;

function diagnosticOptions(item: CurrentDiagnosticItem): Array<{ key: string; text: string }> {
  if (!item.optionsJson) return [];
  const parsed = JSON.parse(item.optionsJson) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`题库题 ${item.itemCode} 选项格式无效`);
  return parsed.map((option) => {
    if (typeof option !== 'object' || option === null || !('key' in option) || !('text' in option)) {
      throw new Error(`题库题 ${item.itemCode} 选项格式无效`);
    }
    return { key: String(option.key), text: String(option.text) };
  });
}

export async function fillCurrentDiagnosticAnswer(page: Page, sessionId: string): Promise<CurrentDiagnosticItem | null> {
  const item = await currentDiagnosticItem(sessionId);
  if (!item) return null;
  const main = page.getByRole('main');
  if (item.taskType === 'MCQ') {
    if (!item.correctAnswer) throw new Error(`题库题 ${item.itemCode} 缺少答案`);
    const optionIndex = diagnosticOptions(item).findIndex((option) => option.key === item.correctAnswer);
    if (optionIndex < 0) throw new Error(`题库题 ${item.itemCode} 的标准答案不在选项中`);
    // Select by the actual rendered input identity. Accessible-name matching made
    // the old helper brittle when option text changed between bank revisions.
    // Keep the adaptive sample set internally consistent: a correct B2 response
    // after correct A2/B1 responses would otherwise be aggregated as a conflict.
    const selectedIndex = item.difficulty === 4
      ? (optionIndex + 1) % diagnosticOptions(item).length
      : optionIndex;
    const radio = main.locator(`input[type="radio"][name="answer-${item.id}"]`).nth(selectedIndex);
    await expect(radio).toBeVisible();
    await radio.check();
    await expect(radio).toBeChecked();
  } else if (item.taskType === 'SHORT_ANSWER') {
    const answer = main.getByPlaceholder('填写答案（忽略大小写与首尾空格）', { exact: true });
    await answer.fill(item.correctAnswer ?? '');
    await expect(answer).toHaveValue(item.correctAnswer ?? '');
  } else {
    const original = `Synthetic original answer for ${item.itemCode}. I can explain the main idea clearly and give one relevant example from my own experience. This response is intentionally preserved as independent evidence for the browser acceptance test.`;
    const answer = main.getByPlaceholder('在这里写第一版作答；提交后不能覆盖原稿（可发起补测）。', { exact: true });
    await answer.fill(original);
    await expect(answer).toHaveValue(original);
  }
  return item;
}

export async function submitCurrentDiagnosticUi(page: Page): Promise<void> {
  const submit = page.getByRole('main').getByRole('button', { name: '提交此题', exact: true });
  await expect(submit).toBeEnabled();
  await submit.click();
}

export async function waitForDiagnosticAdvance(page: Page, sessionId: string, item: CurrentDiagnosticItem): Promise<void> {
  await expect(page.getByRole('status')).toContainText('已提交，继续下一题。');
  await expect.poll(async () => {
    const current = await db().diagnosticSession.findUnique({ where: { id: sessionId }, select: { currentItemId: true } });
    return current?.currentItemId;
  }).not.toBe(item.id);
  const next = await currentDiagnosticItem(sessionId);
  if (next?.taskType === 'MCQ') {
    await expect(page.getByRole('main').locator(`input[type="radio"][name="answer-${next.id}"]`).first()).toBeVisible();
  } else if (next) {
    await expect(page.getByRole('main').locator('textarea')).toBeVisible();
    await expect(page.getByRole('main').locator('textarea')).toHaveValue('');
  } else {
    await expect(page.getByRole('main').getByRole('button', { name: '生成能力画像与报告', exact: true }).first()).toBeVisible();
  }
  log('diagnostic-answer', { sessionId, itemCode: item.itemCode, skill: item.skill, taskType: item.taskType, nextItemId: next?.id ?? null });
}

export async function answerCurrentDiagnostic(page: Page, sessionId: string): Promise<boolean> {
  const item = await fillCurrentDiagnosticAnswer(page, sessionId);
  if (!item) return false;
  await submitCurrentDiagnosticUi(page);
  await waitForDiagnosticAdvance(page, sessionId, item);
  return true;
}

export async function completeDiagnosticUi(page: Page, sessionId: string): Promise<void> {
  for (let index = 0; index < 40; index += 1) {
    const answered = await answerCurrentDiagnostic(page, sessionId);
    if (!answered) break;
    if (index === 39) throw new Error('诊断队列超过 40 项，拒绝无限循环');
  }
  const generate = page.getByRole('button', { name: '生成能力画像与报告', exact: true }).first();
  await expect(generate).toBeVisible();
  await generate.click();
  await expect(page).toHaveURL(/\/diagnostics\/report\/[^/]+$/);
}

export async function createOverdueCarryoverFixture(asOfDate: string): Promise<void> {
  const prisma = db();
  const stage = await prisma.stage.findFirstOrThrow({ where: { status: 'ACTIVE' } });
  const definitions = [
    { id: 'e2e-promote', days: -3, minutes: 30, actual: 20, priority: 'P0' as const, movedCount: 0, splittable: true },
    { id: 'e2e-demote', days: -6, minutes: 5, actual: 0, priority: 'P0' as const, movedCount: 0, splittable: true },
    { id: 'e2e-backlog', days: -2, minutes: 10, actual: 0, priority: 'P1' as const, movedCount: 0, splittable: false },
    { id: 'e2e-abandon', days: -2, minutes: 10, actual: 0, priority: 'P3' as const, movedCount: 2, splittable: true },
  ];
  for (const [index, task] of definitions.entries()) {
    const planDate = addDays(asOfDate, task.days);
    const taskData = {
      id: task.id, stageId: stage.id, planDate, module: index === 0 ? 'LISTENING' : 'READING',
      skill: index === 0 ? 'LISTENING' : 'READING', primarySkill: index === 0 ? 'LISTENING' : 'READING',
      plannedMinutes: task.minutes, actualMinutes: task.actual, status: 'MISSED', priority: task.priority,
      sourceKind: 'CORE', splittable: task.splittable, minChunkMinutes: 5, movedCount: task.movedCount,
      originalScheduledDate: planDate, sortOrder: index, planVersion: 1, timerStatus: 'IDLE',
    };
    await prisma.$transaction(async (tx) => {
      await tx.planTask.upsert({ where: { id: task.id }, create: taskData, update: taskData });
      if (task.actual === 0) {
        // Zero-minute overdue tasks must not invent study history.
        await tx.studySession.deleteMany({ where: { taskId: task.id } });
      } else {
        const startedAt = new Date(`${planDate}T10:00:00Z`);
        const endedAt = new Date(startedAt.getTime() + task.actual * 60_000);
        const sessionData = {
          taskId: task.id, startedAt, endedAt, activeMinutes: task.actual,
          countRatio: task.actual / task.minutes, anomalyFlag: false, terminatedReason: 'PAUSED',
          sessionDate: planDate, track: 'GENERAL_ENGLISH', skill: taskData.primarySkill,
        };
        await tx.studySession.upsert({
          where: { id: `${task.id}-session` },
          create: { id: `${task.id}-session`, ...sessionData, daySplits: { create: [{ date: planDate, minutes: task.actual }] } },
          update: { ...sessionData, daySplits: { deleteMany: {}, create: [{ date: planDate, minutes: task.actual }] } },
        });
      }
    });
  }
  log('carryover-fixture', { asOfDate, tasks: definitions.map((task) => task.id), actualSource: 'StudySessionDaySplit.minutes', runDir });
}
