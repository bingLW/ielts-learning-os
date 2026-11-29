/**
 * 有效预算解析 —— **纯函数，唯一真值来源**（v2.7 修 R-2 读侧翻版）。
 *
 * 为什么必须抽出来：`getEffectiveBudget`（逐日）与 `getBudgetRange`（批量）原本是
 * 两份并行实现，看起来"逻辑一致"，实际在「没有 `PlannerSettings` 行」这条路径上
 * **分叉**：前者回落到初始建议 60 且标记 `isSuggestion:true`，后者按
 * `[60,60,60,60,60,60,0]` 的星期模板算，于是周日得到「0 分钟 + 休息日 + 非建议」。
 * 后果不是"显示不一致"，而是 H4 的分母与计划引擎的预算打架：用户周日排了 60 分钟，
 * H4 认为那天没有可比样本；预算页也会把初始建议值当成用户真实设定。
 *
 * 修法是**只留一处判定**：本文件按固定顺序给出结论，两个查询函数退化成薄壳
 * （读 → 调这里 → 返回）。任何"if 未确认 / if 模板为 0"的分支都不允许再出现在查询层。
 *
 * 分支顺序**不可重排**（它是文档写明的优先级，且顺序本身就是语义）：
 * 0. 本次预览/确认的显式覆盖 → 与确认后 `DailyBudget` 使用同一解析入口；
 * 1. `DailyBudget` 显式设定 → 无本次覆盖时最高优先，原样透传；
 * 2. 配置存在但**用户从未确认** → 只用 `defaultDailyMinutes` 作建议值；
 * 3. 模板该星期 > 0 → 按模板；
 * 4. 模板该星期 == 0 → 休息日（不是"回落到 60"）；
 * 5. 其余（含**没有配置行**）→ `defaultDailyMinutes` 或初始建议 60，且**标记为建议**。
 *
 * 第 2 条与第 5 条都必须 `isSuggestion: true`：它们给出的数字都不是用户真实声明的
 * 可用时间，UI 必须能区分"用户说每天 60 分钟"和"系统猜你每天 60 分钟"。
 */

import { BUDGET_INITIAL_SUGGESTION, BUDGET_MINUTES_MAX, BUDGET_MINUTES_MIN, tierCodeOf } from '@/lib/constants';
import { dayOfWeek } from '@/lib/date';
import type { BudgetSource, BudgetType } from '@/lib/types';

/** 解析后的有效预算（供计划引擎与 UI 使用）。 */
export interface EffectiveBudget {
  date: string;
  minutes: number;
  isRestDay: boolean;
  tierCode: string | null;
  budgetType: BudgetType;
  source: BudgetSource;
  /** true 表示「这是系统建议的初始值」而非用户真实设定（首次安装 60 分钟场景）。 */
  isSuggestion: boolean;
  budgetId: string | null;
}

/** 星期模板解析结果。 */
export interface WeekdayProfile {
  /** 周日..周六，7 个值；0 = 休息日。 */
  minutes: number[];
  source: 'PLANNER_SETTINGS';
}

/**
 * 星期模板的兜底值：全 60 + 周日休息。
 *
 * 只在 `weekdayProfiles` 缺失时使用。注意它**只在配置存在时**才参与分支 3/4；
 * 没有配置行时走分支 5（初始建议），不会走到这里 —— 这正是本次修正的关键差别。
 */
const WEEKDAY_PROFILE_FALLBACK = [60, 60, 60, 60, 60, 60, 0];

/** 预算唯一合法形态：0（休息日）或 1–600 的整数。 */
export function assertBudgetMinutes(minutes: number): number {
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > BUDGET_MINUTES_MAX
    || (minutes > 0 && minutes < BUDGET_MINUTES_MIN)) {
    throw new Error(`预算必须为 0 或 ${BUDGET_MINUTES_MIN}–${BUDGET_MINUTES_MAX} 之间的整数`);
  }
  return minutes;
}

/** 缺失时使用默认模板；已存在但损坏的配置必须抛错，不能伪装成休息日。 */
export function parseWeekdayProfiles(raw: string | null | undefined): number[] {
  if (!raw) return [...WEEKDAY_PROFILE_FALLBACK];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('星期预算模板不是合法 JSON');
  }
  if (!Array.isArray(parsed) || parsed.length !== 7) {
    throw new Error('星期预算模板必须包含 7 个整数');
  }
  return parsed.map((value) => {
    if (typeof value !== 'number') throw new Error('星期预算模板必须包含 7 个整数');
    return assertBudgetMinutes(value);
  });
}

/** 解析所需的原始数据（由查询层读好后传进来，本函数不碰数据库）。 */
export interface BudgetResolveInput {
  date: string;
  /** 本次预览/确认显式覆盖的分钟数；优先级高于已落库预算。 */
  overrideMinutes?: number;
  /** 重排入口显式声明的休息日状态；缺省由覆盖分钟数推导。 */
  overrideIsRestDay?: boolean;
  /** 该日期的 `DailyBudget` 行（没有则为 null）。 */
  daily: {
    id: string;
    plannedAvailableMinutes: number;
    isRestDay: boolean;
    tierCode: string | null;
    budgetType: string;
    source: string;
    isInitialSuggestion: boolean;
  } | null;
  /** `PlannerSettings`（不存在时为 null）。 */
  settings: {
    isUserConfirmed: boolean;
    weekdayProfiles: string | null;
    defaultDailyMinutes: number;
  } | null;
}

/**
 * 解析某一天的有效预算。
 *
 * @param input 日期 + 当日 `DailyBudget` 行 + `PlannerSettings`
 */
export function resolveEffectiveBudget(input: BudgetResolveInput): EffectiveBudget {
  const { date, daily, settings } = input;

  // ── 0. 本次操作的显式预算 → 与确认后 DailyBudget 使用同一解析入口 ──
  if (input.overrideMinutes !== undefined) {
    const minutes = assertBudgetMinutes(input.overrideMinutes);
    const isRestDay = input.overrideIsRestDay ?? minutes === 0;
    if (isRestDay !== (minutes === 0)) {
      throw new Error('休息日状态必须与 0 分钟预算一致');
    }
    return {
      date,
      minutes,
      isRestDay,
      tierCode: minutes === 0 ? 'REST' : tierCodeOf(minutes),
      budgetType: isRestDay ? 'REST_DAY' : 'CUSTOM',
      source: 'USER',
      isSuggestion: false,
      budgetId: null,
    };
  }

  // ── 1. 用户显式设定过这一天 → 原样采纳 ──
  if (daily) {
    assertBudgetMinutes(daily.plannedAvailableMinutes);
    if (daily.isRestDay !== (daily.plannedAvailableMinutes === 0)) {
      throw new Error('DailyBudget 的休息日状态与分钟数不一致，请先修正预算');
    }
    return {
      date,
      minutes: daily.plannedAvailableMinutes,
      isRestDay: daily.isRestDay,
      tierCode: daily.tierCode,
      budgetType: daily.budgetType as BudgetType,
      source: daily.source as BudgetSource,
      isSuggestion: daily.isInitialSuggestion,
      budgetId: daily.id,
    };
  }

  // ── 2. 配置存在但用户从未确认 → 只是建议，不冒充真实可用时间 ──
  if (settings) assertBudgetMinutes(settings.defaultDailyMinutes);

  // ── 2. 配置存在但用户从未确认 → 只是建议，不冒充真实可用时间 ──
  if (settings && !settings.isUserConfirmed) {
    return {
      date,
      minutes: settings.defaultDailyMinutes,
      isRestDay: settings.defaultDailyMinutes === 0,
      tierCode: settings.defaultDailyMinutes === 0 ? 'REST' : null,
      budgetType: settings.defaultDailyMinutes === 0 ? 'REST_DAY' : 'PRESET',
      source: 'DEFAULT_SUGGESTION',
      isSuggestion: true,
      budgetId: null,
    };
  }

  const profiles = parseWeekdayProfiles(settings?.weekdayProfiles);
  const weekdayMinutes = profiles[dayOfWeek(date)] ?? 0;

  // ── 3. 模板明确给了正数 → 这是用户真实设定 ──
  if (settings && weekdayMinutes > 0) {
    return {
      date,
      minutes: weekdayMinutes,
      isRestDay: false,
      tierCode: null,
      budgetType: 'PRESET',
      source: 'WEEKDAY_TEMPLATE',
      isSuggestion: false,
      budgetId: null,
    };
  }

  // ── 4. 模板明确写了 0 → 休息日，**不是**"回落到默认 60" ──
  if (settings && weekdayMinutes === 0) {
    return {
      date,
      minutes: 0,
      isRestDay: true,
      tierCode: 'REST',
      budgetType: 'REST_DAY',
      source: 'WEEKDAY_TEMPLATE',
      isSuggestion: false,
      budgetId: null,
    };
  }

  // ── 5. 没有配置行 → 初始建议，必须标记为建议 ──
  //
  // 这一条是本次修正的实质：旧 `getBudgetRange` 在这里按星期模板算，于是
  // 「没有配置 + 周日」变成了"0 分钟休息日"，与计划引擎的"建议 60 分钟"打架。
  const minutes = settings?.defaultDailyMinutes ?? BUDGET_INITIAL_SUGGESTION;
  return {
    date,
    minutes,
    isRestDay: minutes === 0,
    tierCode: minutes === 0 ? 'REST' : null,
    budgetType: minutes === 0 ? 'REST_DAY' : 'PRESET',
    source: 'DEFAULT_SUGGESTION',
    isSuggestion: true,
    budgetId: null,
  };
}
