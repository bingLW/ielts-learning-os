/**
 * 技能缺口判定（S1–S7，T02）。
 *
 * 这个文件守的是「不确定不能当确定用」：
 * - S2 必须**先于** S3（低置信度 + 20 条样本 → 仍然 UNCERTAINTY）；
 * - S1 必须**先于** S2（没有基线是"不知道"，不是"不确定"）；
 * - S5 **只降级不升格**（HIGH 过期仍是 GAP，MEDIUM 过期才是 UNCERTAINTY）。
 *
 * 顺序错了不会报错，只会让系统开始给用户排他没弱到那个程度的专项训练。
 */

import { describe, expect, it } from 'vitest';
import {
  GAP_MIN_SEVERITY,
  computeGapSeverity,
  deriveGapDirection,
  splitGapsAndUncertainty,
  type SkillGapSignal,
} from '../skillGap';
import { PROFILE_REVIEW_DAYS, READINESS_COVERAGE_MIN, WEAKNESS_MIN_QUESTIONS } from '../../constants';

/** 一个"证据充分、确实弱"的基线信号（会判成 GAP）。 */
function signal(over: Partial<SkillGapSignal> = {}): SkillGapSignal {
  return {
    dimensionKind: 'OFFICIAL',
    skill: 'READING',
    subskill: 'detail_scanning',
    profileConfidence: 'HIGH',
    independentCount: 12,
    evidenceCount: 20,
    evidenceQuestions: 20,
    freshnessDays: 5,
    coverageRatio: 0.4,
    accuracyDelta: 0.2,
    repeatedErrorCount: 8,
    evidenceIds: ['ev-1', 'ev-2'],
    ...over,
  };
}

describe('S1：无 A0 无辅助基线 → UNKNOWN', () => {
  it('independentCount === 0 时即使置信度 LOW 也判 UNKNOWN（S1 先于 S2）', () => {
    const result = splitGapsAndUncertainty([
      signal({ independentCount: 0, profileConfidence: 'LOW' }),
    ]);
    expect(result.unknowns).toHaveLength(1);
    expect(result.unknowns[0].kind).toBe('UNKNOWN');
    expect(result.uncertainties, 'S1 命中后不再走 S2').toHaveLength(0);
    expect(result.gaps).toHaveLength(0);
    expect(result.unknowns[0].reason).toContain('不假定你是 0 分');
    expect(result.unknowns[0].severity, 'UNKNOWN 的严重度恒 0').toBe(0);
  });
});

describe('S2：置信度低 → UNCERTAINTY（样本再多也一样，AC-6）', () => {
  it('confidence=LOW + evidenceQuestions=20 → UNCERTAINTY 且不在 gaps 里', () => {
    const result = splitGapsAndUncertainty([
      signal({ profileConfidence: 'LOW', evidenceQuestions: 20, independentCount: 12 }),
    ]);
    expect(result.gaps, 'AC-6：低置信度不得进 ranked').toHaveLength(0);
    expect(result.uncertainties).toHaveLength(1);
    expect(result.uncertainties[0].kind).toBe('UNCERTAINTY');
    expect(result.uncertainties[0].severity).toBe(0);
  });
});

describe('S3：样本不足 → UNCERTAINTY', () => {
  it('evidenceQuestions=9（< 10）→ UNCERTAINTY，且 reason 写清差几条', () => {
    const result = splitGapsAndUncertainty([
      signal({ evidenceQuestions: WEAKNESS_MIN_QUESTIONS - 1 }),
    ]);
    expect(result.gaps).toHaveLength(0);
    expect(result.uncertainties[0].kind).toBe('UNCERTAINTY');
    expect(result.uncertainties[0].reason).toContain(`9/${WEAKNESS_MIN_QUESTIONS}`);
    expect(result.uncertainties[0].reason).toContain('还差 1 条');
  });
});

describe('S4：没有证据时间戳 → UNKNOWN', () => {
  it('freshnessDays === null → UNKNOWN（不是 UNCERTAINTY）', () => {
    const result = splitGapsAndUncertainty([signal({ freshnessDays: null })]);
    expect(result.unknowns[0].kind).toBe('UNKNOWN');
    expect(result.unknowns[0].stale, '没有时间戳时 stale 为 false（无从判断新旧）').toBe(false);
  });
});

describe('S5：画像过期——只降级不升格', () => {
  it('confidence=HIGH + freshnessDays=200 → 仍是 GAP，但 DTO stale=true', () => {
    const result = splitGapsAndUncertainty([
      signal({ profileConfidence: 'HIGH', freshnessDays: 200 }),
    ]);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0].kind).toBe('GAP');
    expect(result.gaps[0].stale).toBe(true);
    expect(result.gaps[0].reason).toContain('画像已过期');
  });

  it('confidence=MEDIUM + freshnessDays=200 → UNCERTAINTY', () => {
    const result = splitGapsAndUncertainty([
      signal({ profileConfidence: 'MEDIUM', freshnessDays: 200 }),
    ]);
    expect(result.gaps).toHaveLength(0);
    expect(result.uncertainties[0].kind).toBe('UNCERTAINTY');
    expect(result.uncertainties[0].reason).toContain(
      String(PROFILE_REVIEW_DAYS.MEDIUM),
    );
  });

  it('没过期时 stale 恒为 false', () => {
    const result = splitGapsAndUncertainty([
      signal({ profileConfidence: 'HIGH', freshnessDays: PROFILE_REVIEW_DAYS.HIGH }),
    ]);
    expect(result.gaps[0].stale, '等于阈值不算过期（严格大于才算）').toBe(false);
  });
});

describe('S6 / S7：严重度下限', () => {
  it('严重度不足 → 不发射，记入 suppressed 并说明原因', () => {
    const result = splitGapsAndUncertainty([
      signal({ accuracyDelta: 0, coverageRatio: 1, repeatedErrorCount: 0, freshnessDays: 0 }),
    ]);
    expect(result.gaps).toHaveLength(0);
    expect(result.suppressed).toHaveLength(1);
    expect(result.suppressed[0].why).toContain('低于下限');
  });

  it('严重度够高 → GAP，且 reason 把四个输入都写出来（可解释）', () => {
    const result = splitGapsAndUncertainty([signal()]);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0].kind).toBe('GAP');
    expect(result.gaps[0].severity).toBeGreaterThanOrEqual(GAP_MIN_SEVERITY);
    expect(result.gaps[0].reason).toContain('证据 20 条');
    expect(result.gaps[0].reason).toContain('覆盖 40%');
    expect(result.gaps[0].reason).toContain('重复错误 8 次');
    expect(result.gaps[0].evidenceIds).toEqual(['ev-1', 'ev-2']);
  });

  it('minSeverity 可覆盖（默认 0.15）', () => {
    expect(GAP_MIN_SEVERITY).toBe(0.15);
    const result = splitGapsAndUncertainty([signal()], { minSeverity: 0.99 });
    expect(result.gaps).toHaveLength(0);
    expect(result.suppressed).toHaveLength(1);
  });
});

describe('severity 公式（§2.2.1）', () => {
  const unknownValues = [null, undefined, NaN, Infinity, -Infinity] as const;

  it.each([
    { name: 'accuracyDelta 已知负值', over: { accuracyDelta: -0.1 }, expected: 0.225 },
    { name: 'accuracyDelta 已知 0', over: { accuracyDelta: 0 }, expected: 0.225 },
    { name: 'accuracyDelta 已知正值', over: { accuracyDelta: 0.125 }, expected: 0.45 },
    { name: 'coverageRatio 已知 0', over: { coverageRatio: 0 }, expected: 0.575 },
    { name: 'coverageRatio 已知 1', over: { coverageRatio: 1 }, expected: 0.325 },
    { name: 'coverageRatio 已知中间值', over: { coverageRatio: 0.5 }, expected: 0.45 },
    { name: 'repeatedErrorCount 已知 0', over: { repeatedErrorCount: 0 }, expected: 0.35 },
    {
      name: 'repeatedErrorCount 已知正值',
      over: { repeatedErrorCount: WEAKNESS_MIN_QUESTIONS * 2 },
      expected: 0.55,
    },
  ] satisfies Array<{ name: string; over: Partial<SkillGapSignal>; expected: number }>)(
    '$name → 按实际缺口折算',
    ({ over, expected }) => {
      const actual = computeGapSeverity(signal({
        accuracyDelta: 0.125,
        coverageRatio: 0.5,
        repeatedErrorCount: 10,
        freshnessDays: 0,
        ...over,
      }));
      expect(actual).toBeCloseTo(expected, 10);
    },
  );

  it.each(
    (['accuracyDelta', 'coverageRatio', 'repeatedErrorCount'] as const).flatMap((field) =>
      unknownValues.map((value) => ({ field, value })),
    ),
  )('$field = $value → 未知值不参与计算，按其余已知因子归一化', ({ field, value }) => {
    const actual = computeGapSeverity(signal({
      accuracyDelta: 0.125,
      coverageRatio: 0.5,
      repeatedErrorCount: 10,
      freshnessDays: 0,
      [field]: value,
    }));
    // 其余两个已知缺口因子都是 0.5，归一化到缺口项总权重 0.9 后为 0.45。
    expect(actual).toBeCloseTo(0.45, 10);
  });

  it('已知 accuracyDelta=0 与未知严格区分：0 占据权重，未知不占据权重', () => {
    const knownZero = computeGapSeverity(signal({
      accuracyDelta: 0,
      coverageRatio: 0.5,
      repeatedErrorCount: 10,
      freshnessDays: 0,
    }));
    const unknown = computeGapSeverity(signal({
      accuracyDelta: null,
      coverageRatio: 0.5,
      repeatedErrorCount: 10,
      freshnessDays: 0,
    }));
    expect(knownZero).toBeCloseTo(0.225, 10);
    expect(unknown).toBeCloseTo(0.45, 10);
    expect(unknown).not.toBe(knownZero);
  });

  it.each(unknownValues)('三项缺口因子均为 %s 时没有严重度依据，即使画像过期也不制造 GAP', (value) => {
    expect(computeGapSeverity(signal({
      accuracyDelta: value,
      coverageRatio: value,
      repeatedErrorCount: value,
      freshnessDays: 180,
    }))).toBe(0);
  });

  it('全部已知时保持原四项加权公式', () => {
    expect(computeGapSeverity(signal())).toBeCloseTo(
      0.45 * 0.8
        + 0.25 * (1 - 0.4)
        + 0.2 * (8 / (WEAKNESS_MIN_QUESTIONS * 2))
        + 0.1 * (5 / 180),
      10,
    );
  });

  it('四项都在 0..1，结果不会越界', () => {
    const extreme = computeGapSeverity(
      signal({ accuracyDelta: 99, coverageRatio: -5, repeatedErrorCount: 9999, freshnessDays: 9999 }),
    );
    expect(extreme).toBeLessThanOrEqual(1);
    expect(extreme).toBeGreaterThanOrEqual(0);
  });
});

describe('dimensionKind 分流', () => {
  it('AUXILIARY（GRAMMAR）也能产出缺口，但不带任何配比语义', () => {
    const result = splitGapsAndUncertainty([
      signal({
        dimensionKind: 'AUXILIARY',
        skill: 'GRAMMAR',
        subskill: 'articles',
        accuracyDelta: 0.3,
      }),
    ]);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0].dimensionKind).toBe('AUXILIARY');
    expect(result.gaps[0].skill).toBe('GRAMMAR');
    // 结果里没有任何"占比/分钟"字段 —— 辅助维度结构上不可能进四项分母
    expect(Object.keys(result.gaps[0])).not.toContain('allocatedMinutes');
    expect(Object.keys(result.gaps[0])).not.toContain('ratio');
  });

  it('同一批里 OFFICIAL 与 AUXILIARY 各自独立裁决，互不影响', () => {
    const result = splitGapsAndUncertainty([
      signal({ dimensionKind: 'OFFICIAL', skill: 'LISTENING', subskill: '' }),
      signal({
        dimensionKind: 'AUXILIARY',
        skill: 'VOCABULARY',
        subskill: 'collocation',
        profileConfidence: 'LOW',
      }),
    ]);
    expect(result.gaps.filter((row) => row.dimensionKind === 'OFFICIAL')).toHaveLength(1);
    expect(result.uncertainties.filter((row) => row.dimensionKind === 'AUXILIARY')).toHaveLength(1);
  });
});

describe('missingEvidence：来自 suggestProfileConfidence，不在这里重判', () => {
  it('信号带了 missingEvidence → 原样进 DTO（供 SkillGap.missingEvidenceJson 落库）', () => {
    const result = splitGapsAndUncertainty([
      signal({ profileConfidence: 'LOW', missingEvidence: ['缺 1 次限时阅读', '缺无辅助口语样本'] }),
    ]);
    expect(result.uncertainties[0].missingEvidence).toEqual([
      '缺 1 次限时阅读',
      '缺无辅助口语样本',
    ]);
  });

  it('没传时是空数组而不是 undefined（落库端不用再判空）', () => {
    const result = splitGapsAndUncertainty([signal()]);
    expect(result.gaps[0].missingEvidence).toEqual([]);
  });
});

describe('「不知道」不得当成「确认为无」（本轮修复的 bug 本体）', () => {
  it.each([null, NaN, Infinity, -Infinity])(
    'accuracyDelta = %s 时按未知处理，不与已知 0 混为同一严重度',
    (accuracyDelta) => {
      const unknown = computeGapSeverity(signal({
        accuracyDelta,
        coverageRatio: 0.5,
        repeatedErrorCount: 10,
        freshnessDays: 0,
      }));
      const knownGood = computeGapSeverity(signal({
        accuracyDelta: 0,
        coverageRatio: 0.5,
        repeatedErrorCount: 10,
        freshnessDays: 0,
      }));
      expect(unknown).toBeCloseTo(0.45, 10);
      expect(knownGood).toBeCloseTo(0.225, 10);
      expect(unknown).toBeGreaterThan(knownGood);
    },
  );

  it('20 条证据、5 天前、HIGH 置信度但三项缺口因子都未知时不得判成 GAP', () => {
    const result = splitGapsAndUncertainty([
      signal({
        profileConfidence: 'HIGH',
        evidenceCount: 20,
        evidenceQuestions: 20,
        independentCount: 12,
        freshnessDays: 5,
        accuracyDelta: null,
        coverageRatio: null,
        repeatedErrorCount: null,
      }),
    ]);
    expect(result.gaps, '没有已知缺口依据时不能凭未知值发射弱项').toHaveLength(0);
    expect(result.suppressed).toHaveLength(1);
    expect(result.suppressed[0].why).toContain('严重度 0.000');
  });

  it('NaN 覆盖率不得被 clamp 成 0 后伪装成完整覆盖缺口', () => {
    const unknown = computeGapSeverity(signal({
      accuracyDelta: 0,
      coverageRatio: NaN,
      repeatedErrorCount: 0,
      freshnessDays: 0,
    }));
    const knownZeroCoverage = computeGapSeverity(signal({
      accuracyDelta: 0,
      coverageRatio: 0,
      repeatedErrorCount: 0,
      freshnessDays: 0,
    }));
    expect(unknown).toBe(0);
    expect(knownZeroCoverage).toBeCloseTo(0.25, 10);
    expect(unknown).not.toBe(knownZeroCoverage);
  });
});

describe('C-H：DTO 必须携带判定输入（不落库，但不许抹平）', () => {
  it('evidenceQuestions / repeatedErrorCount 原样搬进 DTO', () => {
    const result = splitGapsAndUncertainty([
      signal({ evidenceCount: 20, evidenceQuestions: 20, repeatedErrorCount: 8 }),
    ]);
    expect(result.gaps[0].evidenceQuestions).toBe(20);
    expect(result.gaps[0].repeatedErrorCount).toBe(8);
  });

  it('repeatedErrorCount 的 null 必须原样保留，不许 ?? 0', () => {
    const result = splitGapsAndUncertainty([signal({ repeatedErrorCount: null })]);
    // 抹平成 0 会让 errorRecurrence 因子与 noObservation 标注同时失真
    expect(result.gaps[0].repeatedErrorCount).toBeNull();
    expect(result.gaps[0].repeatedErrorCount).not.toBe(0);
  });

  it('UNCERTAINTY / UNKNOWN 也带这两个输入（下游标注要用）', () => {
    const uncertain = splitGapsAndUncertainty([
      signal({ profileConfidence: 'LOW', evidenceQuestions: 20 }),
    ]);
    expect(uncertain.uncertainties[0].evidenceQuestions).toBe(20);

    const unknown = splitGapsAndUncertainty([signal({ independentCount: 0, evidenceQuestions: 0 })]);
    expect(unknown.unknowns[0].evidenceQuestions).toBe(0);
  });
});

describe('C-H：缺口方向与相对正确率进入 DTO 和快照输入', () => {
  it.each([
    { value: 0.2, expected: 0.2 },
    { value: 0, expected: 0 },
    { value: -0.1, expected: -0.1 },
    { value: null, expected: null },
    { value: NaN, expected: null },
    { value: Infinity, expected: null },
  ])('accuracyDelta=$value 保留有限值，非法值归一为 null', ({ value, expected }) => {
    const result = splitGapsAndUncertainty([signal({ accuracyDelta: value })]);
    expect(result.gaps[0].accuracyDelta).toBe(expected);
  });

  it.each([
    { value: 0, expected: 'COVERAGE' },
    { value: READINESS_COVERAGE_MIN - 0.001, expected: 'COVERAGE' },
    { value: READINESS_COVERAGE_MIN, expected: 'SEVERITY' },
    { value: 1, expected: 'SEVERITY' },
    { value: null, expected: 'UNKNOWN' },
    { value: NaN, expected: 'UNKNOWN' },
    { value: Infinity, expected: 'UNKNOWN' },
    { value: -0.1, expected: 'UNKNOWN' },
    { value: 1.1, expected: 'UNKNOWN' },
  ])('coverageRatio=$value 的方向为 $expected', ({ value, expected }) => {
    expect(deriveGapDirection(value)).toBe(expected);
    const result = splitGapsAndUncertainty([signal({ coverageRatio: value })]);
    expect(result.gaps[0].gapDirection).toBe(expected);
    expect(result.gaps[0].coverageRatio).toBe(
      typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null,
    );
  });

  it('UNCERTAINTY / UNKNOWN 也保留方向与 accuracyDelta', () => {
    const uncertain = splitGapsAndUncertainty([
      signal({ profileConfidence: 'LOW', accuracyDelta: 0, coverageRatio: 0.2 }),
    ]);
    expect(uncertain.uncertainties[0]).toMatchObject({ accuracyDelta: 0, gapDirection: 'COVERAGE' });

    const unknown = splitGapsAndUncertainty([
      signal({ independentCount: 0, accuracyDelta: null, coverageRatio: null }),
    ]);
    expect(unknown.unknowns[0]).toMatchObject({ accuracyDelta: null, gapDirection: 'UNKNOWN' });
  });
});
