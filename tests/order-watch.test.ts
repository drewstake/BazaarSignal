import { expect, it } from "vitest";
import { orderQuantity, levelQuantity } from "../shared/companion/order-watch";

it("accepts a whole total or an exact lot multiplication", () => {
  for (const text of ["215040", "215,040", "71680 * 3", "71,680 × 3", "3x71680"])
    expect(orderQuantity(text)).toBe(215040);
  for (const text of ["", "0", "-5", "1.5", "3e3", "1,2", "4*0", "7*3*2", "1/2", "9007199254740991x2"])
    expect(orderQuantity(text)).toBeNull();
});

it("keeps the marked price and side across reordering and ignores missing or truncated depth", () => {
  const level = { itemId: "JACOBS_TICKET", side: "buy" as const, price: 20431 };
  const row = { pricePerUnit: level.price, amount: 215040, orders: 3 };
  const better = { ...row, pricePerUnit: 20432 };
  const worse = { ...row, pricePerUnit: 20430 };
  const book = { id: level.itemId, asks: [row], bids: [better, row, worse] };
  expect(levelQuantity(book, level)).toBe(215040);
  expect(levelQuantity({ ...book, bids: [better, worse] }, level)).toBe(0);
  expect(levelQuantity({ ...book, bids: [better] }, level)).toBeNull();
  expect(levelQuantity({ ...book, bids: [] }, level)).toBeNull();
  expect(levelQuantity({ ...book, bids: [], buyOrderCount: 0 }, level)).toBe(0);
  expect(levelQuantity({ ...book, bids: [{ ...worse, amount: NaN }] }, level)).toBeNull();
  expect(levelQuantity({ ...book, asks: [worse] }, { ...level, side: "sell" })).toBeNull();
  expect(levelQuantity({ ...book, asks: [better] }, { ...level, side: "sell" })).toBe(0);
});
