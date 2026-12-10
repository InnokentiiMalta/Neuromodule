export interface NozzleAllocation {
  perUnit: Record<string, number>;
  trainNozzles: number;
  roadTotal: number;
  overflow: number;
}

/**
 * Инвариант: сумма стволов по ВСЕМ подающим единицам (дорожная техника + поезд)
 * равна заданному РТП/рекомендацией числу. Ствол поезда входит в бюджет,
 * а не добавляется сверх него.
 */
export function allocateNozzles(
  total: number,
  trainNozzles: number,
  roadUnitIds: string[],
): NozzleAllocation {
  const T = Math.max(0, Math.round(trainNozzles));
  const budgetTotal = Math.max(0, Math.round(total));
  const roadBudget = Math.max(0, budgetTotal - T);
  const perUnit: Record<string, number> = {};
  const n = roadUnitIds.length;
  if (n > 0) {
    const base = Math.floor(roadBudget / n);
    let rem = roadBudget - base * n;
    for (const id of roadUnitIds) {
      perUnit[id] = base + (rem > 0 ? 1 : 0);
      if (rem > 0) rem -= 1;
    }
  }
  const overflow = Math.max(0, T - budgetTotal);
  return {
    perUnit,
    trainNozzles: Math.min(T, budgetTotal),
    roadTotal: roadBudget,
    overflow,
  };
}
