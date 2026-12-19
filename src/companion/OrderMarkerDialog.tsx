import { useState } from "react";
import {
  orderQuantity,
  type MarkedLevel,
  type OrderLevel,
  type OrderWatch,
} from "../../shared/companion/order-watch";
import type { Level } from "../../shared/model";
import { exact, formatCoinTarget, ItemArt } from "./components";
import WorkspaceDialog from "./WorkspaceDialog";
import type { useOrderWatches } from "./order-watches";

export type OrderSelection = OrderLevel & { row?: Level; saved?: OrderWatch };
export const orderLabel = (side: OrderLevel["side"]) => (side === "buy" ? "buy order" : "sell offer");

export default function OrderMarkerDialog({
  selection,
  name,
  emailEnabled,
  allowEmail,
  change,
  close,
}: {
  selection: OrderSelection | OrderSelection[];
  name: string;
  emailEnabled: boolean;
  allowEmail: boolean;
  change: ReturnType<typeof useOrderWatches>["change"];
  close: (saved: boolean) => void;
}) {
  const batch = Array.isArray(selection);
  const rows = batch ? selection : [selection];
  const { itemId, price, side, row } = rows[0];
  const saved = batch ? undefined : rows[0].saved;
  const [texts, setTexts] = useState(() =>
    rows.map((s) => exact(!batch && s.saved ? s.saved.quantity : s.row?.amount)),
  );
  const [email, setEmail] = useState(!!saved?.email && !saved.clearedAt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const levels: MarkedLevel[] = rows.map((s, i) => ({
    side: s.side,
    price: s.price,
    revision: s.saved?.revision ?? 0,
    quantity: orderQuantity(texts[i]) ?? 0,
  }));
  const invalid = levels.map(({ quantity }, i) => !quantity || quantity > (rows[i].row?.amount ?? 0));
  const valid = !invalid.some(Boolean);
  const total = levels.reduce((sum, level) => sum + level.quantity, 0);
  const label = orderLabel(side);
  const cancel = () => close(false);
  function edit(i: number, value: string) {
    setTexts(texts.map((text, index) => (index === i ? value : text)));
    setError("");
  }
  async function submit(remove: boolean) {
    if (busy) return;
    setError("");
    if (!remove && !valid) {
      setError(
        batch
          ? "Check the quantities for the highlighted prices."
          : `Enter a whole quantity from 1 to ${exact(row?.amount)}.`,
      );
      return;
    }
    setBusy(true);
    try {
      if (remove && saved) {
        await change({ operation: "delete", itemId, price, side, revision: saved.revision });
      } else if (batch) {
        await change({ operation: "save-many", itemId, levels, email });
      } else {
        await change({ operation: "save", itemId, ...levels[0], email });
      }
      close(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <WorkspaceDialog
      label={batch ? "Review orders" : `My ${label}`}
      busy={busy}
      cancel={cancel}
      className="order-marker"
      initialFocus={batch ? "[data-review]" : row ? "#order-quantity" : "[data-cancel]"}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (batch || row) void submit(false);
        }}
      >
        <h2 data-review tabIndex={-1}>
          {batch ? "Review orders" : `${saved ? "My" : "Mark"} ${label}`}
        </h2>
        <div className="order-identity">
          <ItemArt id={itemId} size="small" />
          <strong>{name}</strong>
          <span>
            {batch ? (valid ? `${exact(total)} items` : "") : `${formatCoinTarget(price)} coins each`}
          </span>
        </div>
        {batch ? (
          <>
            <p>Enter your quantity at each price. Shared prices include other players’ orders.</p>
            <div className="order-quantities">
              <div aria-hidden="true">
                <span>Price per item</span>
                <span>Your quantity</span>
              </div>
              {rows.map((s, i) => (
                <label key={s.side + s.price}>
                  <span>
                    {s.side === "buy" ? "Buy" : "Sell"} · {formatCoinTarget(s.price)}
                    <small>
                      {!s.row
                        ? "Price no longer visible"
                        : invalid[i]
                          ? `Enter 1 to ${exact(s.row.amount)}`
                          : `${exact(s.row.amount)} in ${exact(s.row.orders)} ${s.row.orders === 1 ? "order" : "orders"}`}
                    </small>
                  </span>
                  <input
                    aria-label={`Your quantity for ${orderLabel(s.side)} at ${formatCoinTarget(s.price)} coins`}
                    aria-invalid={invalid[i]}
                    value={texts[i]}
                    onChange={(event) => edit(i, event.target.value)}
                    onFocus={(event) => event.target.select()}
                    autoComplete="off"
                    disabled={busy || !s.row}
                    required
                  />
                </label>
              ))}
            </div>
          </>
        ) : row ? (
          <>
            <p>
              {exact(row.amount)} {row.amount === 1 ? "item" : "items"} in {exact(row.orders)}{" "}
              {row.orders === 1 ? "order" : "orders"} at this price.
            </p>
            <label>
              Your quantity
              <input
                id="order-quantity"
                value={texts[0]}
                onChange={(event) => edit(0, event.target.value)}
                required
                disabled={busy}
                autoComplete="off"
                onFocus={(event) => event.target.select()}
              />
            </label>
            <p className="quantity-hint">
              {valid && /[*x×]/i.test(texts[0])
                ? `${exact(total)} items in total`
                : "Enter a total or multiply, e.g. 71,680 × 3."}
            </p>
          </>
        ) : (
          <p>You marked {exact(saved?.quantity)} items. This price is outside the current book.</p>
        )}
        {(batch || row) && (
          <>
            <label className="check">
              <input
                type="checkbox"
                checked={email}
                disabled={busy || (!allowEmail && !email) || (batch && rows.length > 5)}
                onChange={(event) => {
                  setEmail(event.target.checked);
                  setError("");
                }}
              />
              {batch
                ? "Email me once per price when it clears"
                : "Email me once when this price level clears"}
            </label>
            {batch && rows.length > 5 && (
              <p>You can create up to 5 alerts per hour. Select fewer prices for email.</p>
            )}
            {!allowEmail && <p>New email alerts need an up-to-date live order book.</p>}
            {email && !emailEnabled && (
              <p className="bazaar-search-error">After saving, turn on email delivery in Settings.</p>
            )}
          </>
        )}
        <p>
          Bazaar prices group orders from all players. A cleared level can mean a fill or a cancellation.
          Check in-game to confirm.
        </p>
        {error && (
          <p role="alert" className="error">
            {error}
          </p>
        )}
        <div className="actions">
          {saved && (
            <button className="danger" type="button" disabled={busy} onClick={() => void submit(true)}>
              Unmark
            </button>
          )}
          <button type="button" data-cancel disabled={busy} onClick={cancel}>
            {batch ? "Back" : "Cancel"}
          </button>
          {(batch || row) && (
            <button className="primary" disabled={busy || (email && !allowEmail) || (batch && !valid)}>
              {busy
                ? "Saving…"
                : batch
                  ? `Mark ${rows.length} ${rows.length === 1 ? "order" : "orders"}`
                  : saved
                    ? "Save changes"
                    : "Mark as mine"}
            </button>
          )}
        </div>
      </form>
    </WorkspaceDialog>
  );
}
