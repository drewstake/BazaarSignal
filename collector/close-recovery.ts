import {
  historyDay,
  historyDayStart,
  historyPrice,
  validHistoryItem,
} from "../shared/daily-price-history";
import { PAID_PILOT_INTERVAL } from "../shared/paid-pilot";
import { decodeInlineSnapshot } from "./inline-snapshot";

export type CloseQuote = [string, number | null, number | null];
export type CloseSample = {
  version: 1;
  at: number;
  quotes: CloseQuote[];
  lots?: Record<string, [number, number, 0 | 1]>;
};

// Use existing quarter-hour invocations. Leave midnight free for the normal
// close to finish and stop before the rolling 97-slot samples are overwritten.
export function recoveryDay(at: number) {
  const day = historyDay(at);
  const slot = Math.floor((at - historyDayStart(day)) / PAID_PILOT_INTERVAL);
  return [1, 3, 9, 49].includes(slot) ? day - 1 : undefined;
}

export function closeSlots(day: number) {
  const end = historyDayStart(day + 1) / PAID_PILOT_INTERVAL;
  // The midnight fetch sometimes contains the last pre-midnight observation.
  return [end, end - 1, end - 2, end - 3, end - 4];
}

export function validClose(value: any, day: number): value is CloseSample {
  if (
    value?.version !== 1 ||
    !Number.isSafeInteger(value.at) ||
    historyDay(value.at) !== day ||
    !Array.isArray(value.quotes) ||
    !value.quotes.length ||
    value.quotes.length > 8192
  )
    return false;
  const seen = new Set<string>();
  return value.quotes.every((q: unknown) => {
    if (
      !Array.isArray(q) ||
      q.length !== 3 ||
      !validHistoryItem(q[0]) ||
      seen.has(q[0]) ||
      q.slice(1).some((n) => n !== null && historyPrice(n) === null)
    )
      return false;
    seen.add(q[0]);
    const lot = value.lots?.[q[0]];
    return (
      lot === undefined ||
      (Array.isArray(lot) &&
        lot.length === 3 &&
        !!historyPrice(lot[0]) &&
        !!historyPrice(lot[1]) &&
        (lot[2] === 0 || lot[2] === 1))
    );
  });
}

export function lastTrendClose(day: number, samples: Map<number, string>) {
  let best: CloseSample | undefined;
  for (const slot of closeSlots(day)) {
    const packed = samples.get(slot);
    if (!packed) continue;
    try {
      const prior = JSON.parse(decodeInlineSnapshot("trend-sample", packed));
      const sample = { version: 1, at: prior.at, quotes: prior.quotes };
      if (
        prior.slot !== slot ||
        !validClose(sample, day) ||
        Math.abs(slot * PAID_PILOT_INTERVAL - sample.at) > 300_000 ||
        !sample.quotes.some((q) => q[1] !== null || q[2] !== null)
      )
        continue;
      if (!best || sample.at > best.at) best = sample;
    } catch {
      /* A damaged slot cannot supply closing prices. */
    }
  }
  return best;
}
