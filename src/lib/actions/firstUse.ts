'use server';

/** v2.7.2 首次使用向导 Server Actions；步骤由服务端状态机推进。 */

import { revalidatePath } from 'next/cache';
import { prisma } from '@/lib/prisma';
import { fail, failValidation, ok } from '@/lib/result';
import {
  completeFirstUseSchema,
  saveFirstUseBudgetSchema,
  saveFirstUseGoalSchema,
  saveFirstUsePrivacySchema,
} from '@/lib/schema/firstUse';
import {
  completeFirstUse,
  getFirstUseContext,
  saveFirstUseBudget,
  saveFirstUseGoal,
  saveFirstUseHealth,
  saveFirstUsePrivacy,
  startFirstUseDiagnostic,
} from '@/lib/services/firstUse';
import type { ActionResult } from '@/lib/types';

function refresh() {
  revalidatePath('/first-use');
  revalidatePath('/');
  revalidatePath('/diagnostics');
  revalidatePath('/settings');
}

export async function runFirstUseHealthAction(): Promise<ActionResult<{ currentStep: string }>> {
  const result = await saveFirstUseHealth(prisma);
  if (!result.ok) return fail(result.code, result.error);
  refresh();
  return ok({ currentStep: result.data.currentStep });
}

export async function saveFirstUseGoalAction(raw: unknown): Promise<ActionResult<{ currentStep: string }>> {
  const parsed = saveFirstUseGoalSchema.safeParse(raw);
  if (!parsed.success) return failValidation(parsed.error);
  const result = await saveFirstUseGoal(prisma, parsed.data);
  if (!result.ok) return fail(result.code, result.error);
  refresh();
  return ok({ currentStep: result.data.currentStep });
}

export async function saveFirstUseBudgetAction(raw: unknown): Promise<ActionResult<{ currentStep: string }>> {
  const parsed = saveFirstUseBudgetSchema.safeParse(raw);
  if (!parsed.success) return failValidation(parsed.error);
  const result = await saveFirstUseBudget(prisma, parsed.data);
  if (!result.ok) return fail(result.code, result.error);
  refresh();
  return ok({ currentStep: result.data.currentStep });
}

export async function saveFirstUsePrivacyAction(raw: unknown): Promise<ActionResult<{ currentStep: string }>> {
  const parsed = saveFirstUsePrivacySchema.safeParse(raw);
  if (!parsed.success) return failValidation(parsed.error);
  const result = await saveFirstUsePrivacy(prisma, parsed.data);
  if (!result.ok) return fail(result.code, result.error);
  refresh();
  return ok({ currentStep: result.data.currentStep });
}

export async function startFirstUseDiagnosticAction(): Promise<ActionResult<{ sessionId: string }>> {
  const result = await startFirstUseDiagnostic(prisma);
  if (!result.ok) return fail(result.code, result.error);
  refresh();
  return result;
}

export async function refreshFirstUseProgressAction(): Promise<ActionResult<{ currentStep: string }>> {
  const context = await getFirstUseContext(prisma);
  refresh();
  return ok({ currentStep: context.state.currentStep });
}

export async function completeFirstUseAction(raw: unknown): Promise<ActionResult<{ proposalId: string; plannerUrl: string }>> {
  const parsed = completeFirstUseSchema.safeParse(raw);
  if (!parsed.success) return failValidation(parsed.error);
  const result = await completeFirstUse(prisma);
  if (!result.ok) return fail(result.code, result.error);
  refresh();
  return result;
}
