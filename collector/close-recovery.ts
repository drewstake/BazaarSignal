import {
  historyDay,
  historyDayStart,
  historyPrice,
  validHistoryItem,
} from "../shared/daily-price-history";
import { MARKET_REFRESH_MS, MARKET_HOUR } from "../shared/market-schedule";
import { matchesTrendSlot } from "./trending";
import { decodeInlineSnapshot } from "./inline-snapshot";

export type CloseQuote = [string, number | null, number | null];
export type CloseSample = {
  version: 1;
  at: number;
  quotes: CloseQuote[];
  lots?: Record<string, [number, number, 0 | 1]>;
};

// Leave midnight free for the scheduled close. Retry at fixed EST times.
export function recoveryDay(at: number) {
  const day = historyDay(at);
  const slot = Math.floor((at - historyDayStart(day)) / MARKET_REFRESH_MS);
  return [15, 45, 135, 735].includes(slot * MARKET_REFRESH_MS / 60_000) ? day - 1 : undefined;
}

export function closeSlots(day: number) {
  const end = historyDayStart(day + 1) / MARKET_REFRESH_MS;
  // The midnight fetch sometimes contains the last pre-midnight observation.
  return Array.from({ length: 1 + MARKET_HOUR / MARKET_REFRESH_MS }, (_, i) => end - i);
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
        !matchesTrendSlot(prior.slot, slot) ||
        !validClose(sample, day) ||
        Math.abs(slot * MARKET_REFRESH_MS - sample.at) > 300_000 ||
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
