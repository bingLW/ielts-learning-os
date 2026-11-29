import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DiagnosticError, DiagnosticEvaluation } from '../../src/lib/ai/structured';
import {
  ERROR_FIXTURE,
  PLAN_FIXTURE,
  SYNTHETIC_CANDIDATES,
  WRITING_FIXTURE,
  validateErrorFixture,
  validatePlanPicks,
  validateWritingFixture,
} from '../fixtures/provider-smoke.mts';

const writing: DiagnosticEvaluation = {
  estimated_level: 'A2',
  level_range: ['A2', 'B1'],
  dimensions: [{ criterion: '连贯与衔接', score: 1, evidence: 'short daily study sessions' }],
  strengths: ['观点清晰'],
  issues: [],
  confidence: 'LOW',
  limitations: 'Synthetic short sample only.',
  needs_follow_up: true,
};

const grammar: DiagnosticError = {
  categories: ['主谓一致', '一般过去时'],
  evidence: ['He go to school every day.', 'Yesterday I buy a new notebook.'],
  confidence: 'HIGH',
};

test('写作 fixture 要求每个维度都有输入内证据', () => {
  assert.equal(validateWritingFixture(writing).ok, true);
  assert.equal(validateWritingFixture({
    ...writing,
    dimensions: [{ criterion: '词汇', score: 1, evidence: '' }],
  }).ok, false);
  assert.equal(validateWritingFixture({
    ...writing,
    dimensions: [{ criterion: '词汇', score: 1, evidence: 'this quote does not exist' }],
  }).ok, false);
});

test('语法 fixture 校验证据锚定和预期错误类别', () => {
  assert.equal(validateErrorFixture(grammar).ok, true);
  assert.equal(validateErrorFixture({ ...grammar, evidence: ['invented sentence'] }).ok, false);
  assert.equal(validateErrorFixture({ ...grammar, categories: ['拼写'] }).ok, false);
  assert.equal(validateErrorFixture({ ...grammar, categories: [], evidence: [] }).ok, false);
  assert.match(ERROR_FIXTURE.learnerAnswer, /He go/);
});

test('规划 fixture 拒绝池外 key、重复候选和超预算建议', () => {
  const picks = [
    { candidateKey: SYNTHETIC_CANDIDATES[0].candidateKey, why: '先修复语法', order: 1 },
    { candidateKey: SYNTHETIC_CANDIDATES[1].candidateKey, why: '再做口语', order: 2 },
  ];
  const valid = validatePlanPicks(picks);
  assert.equal(valid.ok, true);
  if (valid.ok) assert.deepEqual(valid.details, { pickCount: 2, estimatedMinutes: 22 });

  assert.equal(validatePlanPicks([
    { candidateKey: 'REVIEW:not-in-pool|none:GRAMMAR', why: '伪造', order: 1 },
  ]).ok, false);
  assert.equal(validatePlanPicks([picks[0], picks[0]]).ok, false);
  assert.equal(validatePlanPicks(picks, SYNTHETIC_CANDIDATES, 10).ok, false);
  assert.ok(PLAN_FIXTURE.budgetMinutes >= 22);
  assert.equal(WRITING_FIXTURE.learnerAnswer.includes('I prefer short daily study sessions'), true);
});
