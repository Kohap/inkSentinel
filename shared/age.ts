// One elapsed-time formatter for every surface (scanner rows, detail
// drawer, score breakdown, reports, creator history). Ages are always
// floored, never rounded: a launch aged 93d 23h reads 93d everywhere,
// and the clock is the snapshot time the score was computed at, not
// whenever the reader happens to open the page. Scoring itself uses
// exact elapsed seconds; this only formats display text.

/** Whole elapsed seconds between launch and the snapshot clock. */
export function elapsedSec(launchedAt: number, asOfSec: number): number | null {
  if (!Number.isFinite(launchedAt) || launchedAt <= 0
      || !Number.isFinite(asOfSec) || asOfSec <= 0) return null;
  return Math.max(0, Math.floor(asOfSec) - Math.floor(launchedAt));
}

/** Compact age: "59m", "23h", "93d". "-" when launch time is unknown. */
export function ageShort(launchedAt: number, asOfSec: number): string {
  const sec = elapsedSec(launchedAt, asOfSec);
  if (sec == null) return "-";
  if (sec < 3600) return `${Math.max(1, Math.floor(sec / 60))}m`;
  if (sec < 48 * 3600) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

/** Long age: "59m old", "23h old", "93d old". */
export function ageLabel(launchedAt: number, asOfSec: number): string {
  const sec = elapsedSec(launchedAt, asOfSec);
  if (sec == null) return "age unknown";
  if (sec < 3600) return `${Math.max(1, Math.floor(sec / 60))}m old`;
  if (sec < 48 * 3600) {
    const h = sec / 3600;
    // Floor to one decimal too, 9h59m must not read "10h old".
    return `${sec < 10 * 3600 ? (Math.floor(h * 10) / 10).toFixed(1).replace(/\.0$/, "") : Math.floor(h)}h old`;
  }
  return `${Math.floor(sec / 86400)}d old`;
}

/** Age frozen at the accepted snapshot, with that snapshot's clock
 *  beside it so a reader minutes later does not read it as current
 *  age: "8m at snapshot · 10:19 UTC". */
export function ageAtSnapshotLabel(launchedAt: number, snapshotAt: number): string {
  const sec = elapsedSec(launchedAt, snapshotAt);
  if (sec == null) return "age unknown";
  const d = new Date(snapshotAt * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${ageShort(launchedAt, snapshotAt)} at snapshot · ${hh}:${mm} UTC`;
}

/** Score-breakdown sentence, same flooring as every other surface. */
export function ageDetail(launchedAt: number, asOfSec: number): string {
  const sec = elapsedSec(launchedAt, asOfSec);
  if (sec == null) return "Launch time not reported, survival cannot be credited.";
  if (sec < 3600) return "Launched under an hour ago.";
  if (sec < 48 * 3600) return `Launched ${Math.floor(sec / 3600)}h ago.`;
  return `Launched ${Math.floor(sec / 86400)}d ago.`;
}
