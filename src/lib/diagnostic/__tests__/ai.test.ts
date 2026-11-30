import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { loadEngineConfig } from '@/lib/ai/config';
import { runAiCompletion } from '@/lib/ai/orchestrator';
import { ensurePromptRegistry } from '@/lib/ai/registry';
import { evaluateOpenResponse } from '../ai';

vi.mock('@/lib/ai/config', () => ({ loadEngineConfig: vi.fn() }));
vi.mock('@/lib/ai/orchestrator', () => ({ runAiCompletion: vi.fn() }));
vi.mock('@/lib/ai/registry', () => ({ ensurePromptRegistry: vi.fn() }));

const base = {
  prisma: {} as unknown as PrismaClient,
  kind: 'diag_writing' as const,
  itemPrompt: 'Write a short paragraph about your weekend.',
  rubricSummary: '任务完成度：要点齐全；语言准确性：错误不影响理解',
  learnerAnswer: 'I went to the park with my family last Saturday.',
};

describe('诊断开放任务的外发同意', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('未同意或未声明同意时不调用外部模型', async () => {
    for (const externalAiConsent of [undefined, false]) {
      const result = await evaluateOpenResponse({ ...base, externalAiConsent });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('AI_UNAVAILABLE');
        expect(result.message).toContain('未同意');
      }
    }
  });

  it('把显式超时和诊断输出上限传入统一 AI 编排层', async () => {
    vi.mocked(ensurePromptRegistry).mockResolvedValue({} as Awaited<ReturnType<typeof ensurePromptRegistry>>);
    vi.mocked(loadEngineConfig).mockResolvedValue({ providerMode: 'external' } as Awaited<ReturnType<typeof loadEngineConfig>>);
    vi.mocked(runAiCompletion).mockResolvedValue({ ok: false, code: 'NETWORK', message: 'synthetic failure' });

    await evaluateOpenResponse({ ...base, externalAiConsent: true, timeoutMs: 12345 });

    expect(runAiCompletion).toHaveBeenCalledWith(expect.objectContaining({
      promptKind: 'diag_writing',
      timeoutMs: 12345,
      maxOutputTokens: 4096,
    }));
  });
});
