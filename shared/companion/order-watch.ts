import { isFresh, isValidSample } from "../market";
import { MARKET_READ_OFFSET } from "../market-schedule";
import { PAID_PILOT_INTERVAL } from "../paid-pilot";
import type { BazaarItem } from "./types";

/** The side is the player's resting order, not the instant transaction side. */
export interface OrderLevel {
  itemId: string;
  side: "buy" | "sell";
  price: number;
}
export interface OrderWatch extends OrderLevel {
  quantity: number;
  email: boolean;
  revision: number;
  sampledAt: number | null;
  clearedAt: number | null;
}
export interface OrderWatchList {
  watches: OrderWatch[];
  emailEnabled: boolean;
}
export type MarkedLevel = Pick<OrderWatch, "side" | "price" | "quantity" | "revision">;
export const sameLevel = (a: OrderLevel, b: OrderLevel) =>
  a.itemId === b.itemId && a.side === b.side && a.price === b.price;

export function orderQuantity(text: string) {
  const factors = text.trim().split(/\s*[*x×]\s*/i);
  if (factors.length > 2 || factors.some((s) => !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(s))) return null;
  const quantity = factors.reduce((n, s) => n * Number(s.replace(/,/g, "")), 1);
  return Number.isSafeInteger(quantity) && quantity > 0 ? quantity : null;
}

type Book = Pick<BazaarItem, "id" | "asks" | "bids"> &
  Partial<Pick<BazaarItem, "buyOrderCount" | "sellOfferCount">>;

/** Positive = visible aggregate quantity, zero = cleared, null = insufficient depth/evidence. */
export function levelQuantity(book: Book | undefined, level: OrderLevel): number | null {
  if (!book || book.id !== level.itemId) return null;
  const buy = level.side === "buy";
  const rows = buy ? book.bids : book.asks;
  if (
    !Array.isArray(rows) ||
    rows.length > 30 ||
    rows.some(
      (row) =>
        !row ||
        !Number.isSafeInteger(row.amount) ||
        row.amount <= 0 ||
        !Number.isSafeInteger(row.orders) ||
        row.orders <= 0 ||
        !Number.isFinite(row.pricePerUnit) ||
        row.pricePerUnit <= 0,
    )
  )
    return null;
  const amount = rows
    .filter((row) => row.pricePerUnit === level.price)
    .reduce((total, row) => total + row.amount, 0);
  if (amount > 0) return amount;
  // Better prices can push a still-open order beyond the published levels.
  // Only infer absence when a worse price is visible or the side is explicitly empty.
  if (rows.some((row) => (buy ? row.pricePerUnit < level.price : row.pricePerUnit > level.price))) return 0;
  const count = buy ? book.buyOrderCount : book.sellOfferCount;
  return !rows.length && count === 0 ? 0 : null;
}

export function orderEvidence(
  prices: { bazaar: BazaarItem[]; fixture?: boolean; stale?: boolean; error?: string | null } | null,
  level: OrderLevel,
  now: number,
  capture = false,
) {
  if (!prices || prices.fixture || prices.stale || prices.error || !Array.isArray(prices.bazaar))
    return null;
  const item = prices.bazaar.find((item) => item?.id === level.itemId);
  if (
    !item ||
    !isValidSample(item.observedAt, now) ||
    !isValidSample(item.upstreamAt, now) ||
    !isFresh(item.upstreamAt, item.observedAt)
  )
    return null;
  // A user can mark the current scheduled book between publications. Only
  // a fresh worker sample can trigger mail.
  if (
    capture
      ? now - item.upstreamAt >= PAID_PILOT_INTERVAL + MARKET_READ_OFFSET
      : !isFresh(item.upstreamAt, now)
  )
    return null;
  const amount = levelQuantity(item, level);
  return amount === null ? null : { amount, sampledAt: item.upstreamAt, name: item.name };
}
