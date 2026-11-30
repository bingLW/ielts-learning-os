import { describe, expect, it } from 'vitest';
import { fillTemplate, PROMPT_DEFINITIONS, renderPrompt } from '../prompts';
import { promptChecksum } from '../registry';
import { AI_PROMPT_KINDS, type AiPromptMeta } from '../types';

const meta: AiPromptMeta = {
  mode: 'SOCRATIC',
  skill: 'WRITING',
  objective: '用 4 句话描述一次旅行',
  targetLevel: 'B1',
  baseline: 'Last year I go to the beach.',
  taskInstructions: '描述一次难忘的旅行',
  diagnosisSummary: '时态不稳定',
  hintLevel: 2,
  retestQuestion: 'Describe a place you visited.',
  retestAnswer: 'I went to a small town.',
  performanceType: 'immediate_retest',
  aidLevel: 'none',
  contextSummary: '轨道：IELTS',
};

describe('提示词模板', () => {
  it('全部提示词都有唯一 promptKey 与测试样例', () => {
    const keys = new Set<string>();
    for (const kind of AI_PROMPT_KINDS) {
      const def = PROMPT_DEFINITIONS[kind];
      expect(def.promptKey).toMatch(/^ai\.(?:[a-z]+\.)*v1$/);
      expect(keys.has(def.promptKey)).toBe(false);
      keys.add(def.promptKey);
      expect(JSON.parse(def.testSamplesJson).length).toBeGreaterThan(0);
      expect(JSON.parse(def.outputSchemaJson)).toBeTypeOf('object');
    }
    expect(keys.size).toBe(AI_PROMPT_KINDS.length);
  });

  it('诊断评估提示词明确完整类型、原文证据和等级校准规则', () => {
    for (const kind of ['diag_writing', 'diag_speaking'] as const) {
      const definition = PROMPT_DEFINITIONS[kind];
      const schema = JSON.parse(definition.outputSchemaJson);
      expect(schema.properties.level_range).toMatchObject({ type: 'array', minItems: 2, maxItems: 2 });
      expect(schema.properties.dimensions.items.required).toEqual(['criterion', 'score', 'evidence']);
      expect(schema.properties.dimensions.items.properties.score).toMatchObject({ type: 'integer', minimum: 0, maximum: 2 });
      expect(schema.properties.confidence.enum).toEqual(['LOW', 'MEDIUM', 'HIGH']);
      expect(definition.systemTemplate).toContain('逐字复制的连续片段');
      expect(definition.systemTemplate).toContain('小于 1.5 为 A2');
      expect(definition.systemTemplate).toContain('"limitations":"证据与样本限制说明"');
    }
  });

  it('语法诊断提示词明确数组、原文证据与置信度枚举', () => {
    const definition = PROMPT_DEFINITIONS.diag_error;
    const schema = JSON.parse(definition.outputSchemaJson);
    expect(schema.properties.categories.type).toBe('array');
    expect(schema.properties.evidence.type).toBe('array');
    expect(schema.properties.confidence.enum).toEqual(['LOW', 'MEDIUM', 'HIGH']);
    expect(definition.systemTemplate).toContain('不能是数字');
    expect(definition.systemTemplate).toContain('"confidence":"HIGH"');
  });

  it('渲染后不残留未替换变量，且包含最小上下文', () => {
    const { system, user } = renderPrompt('hint', meta);
    expect(system).not.toContain('{{');
    expect(user).not.toContain('{{');
    expect(user).toContain('WRITING');
    expect(user).toContain('B1');
    expect(user).toContain('请求的提示级别：2');
    expect(user).toContain('<learner_answer>Last year I go to the beach.</learner_answer>');
  });

  it('长作答被截断后再进入提示词', () => {
    const longBaseline = 'x'.repeat(5000);
    const { user } = renderPrompt('diagnosis', { ...meta, baseline: longBaseline });
    expect(user).not.toContain('x'.repeat(2001));
    expect(user).toContain('x'.repeat(2000));
  });

  it('未知变量替换为空字符串', () => {
    expect(fillTemplate('a={{known}};b={{unknown}}', { known: '1' })).toBe('a=1;b=');
  });
});

describe('Prompt Registry 校验和', () => {
  it('同类稳定、异类不同，且为 16 位十六进制', () => {
    const hint = promptChecksum('hint');
    expect(hint).toBe(promptChecksum('hint'));
    expect(hint).toMatch(/^[0-9a-f]{16}$/);
    expect(hint).not.toBe(promptChecksum('diagnosis'));
  });
});