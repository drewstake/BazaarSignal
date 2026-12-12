/** Subtract prices before dividing to avoid losing precision on small moves. */
export function percentChange(from: number, to: number) {
  return ((to - from) / from) * 100;
}

/** Decimal prices and computed averages can put an exact crossing a few
 * floating-point steps below its threshold. Keep the tolerance relative to
 * the original 100% price, independent of display rounding. */
export function meetsPercentage(actual: number, minimum: number) {
  const tolerance = 2 * Number.EPSILON * Math.max(100, Math.abs(minimum));
  return actual >= minimum || minimum - actual <= tolerance;
}
