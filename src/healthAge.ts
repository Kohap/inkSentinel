// A prior successful query can still have data after an unsuccessful refetch.
export function currentSummary<T extends {evaluatedAt:number}>(
  value:T | undefined, failed:boolean, nowSec:number
):T | undefined {
  if (failed || !value || !Number.isFinite(value.evaluatedAt)
      || value.evaluatedAt <= 0 || value.evaluatedAt > nowSec + 60
      || nowSec - value.evaluatedAt > 150) return undefined;
  return value;
}
