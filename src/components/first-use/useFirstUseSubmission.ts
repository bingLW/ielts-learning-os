'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import type { ActionResult } from '@/lib/types';

/** 向导步骤统一提交： pending / 错误 / 刷新由同一入口处理。 */
export function useFirstUseSubmission<T>(onSuccess?: (data: T) => void) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function submit(action: () => Promise<ActionResult<T>>) {
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onSuccess?.(result.data);
      router.refresh();
    });
  }

  return { pending, error, submit };
}
