'use server';

import { revalidatePath } from 'next/cache';
import { fail, ok } from '@/lib/result';
import {
  retryPendingFileDeletions,
  type FileDeletionRetrySummary,
} from '@/lib/services/fileDeletionRetry';
import type { ActionResult } from '@/lib/types';

/** 设置页入口：只重试数据库里仍为 PENDING 的文件删除记录。 */
export async function retryFileDeletionsAction(): Promise<ActionResult<FileDeletionRetrySummary>> {
  try {
    const summary = await retryPendingFileDeletions();
    revalidatePath('/settings');
    return ok(summary);
  } catch {
    return fail('INTERNAL', '文件删除重试失败，请稍后再试');
  }
}
