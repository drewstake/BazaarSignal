import { priceCheckInterval } from "./polling";
import { useState, type CSSProperties } from "react";
import type { User } from "firebase/auth";
import { Bookmark, BookmarkCheck, ListChecks, Mail } from "lucide-react";
import { levelQuantity, sameLevel, type OrderWatch } from "../../shared/companion/order-watch";
import type { Level } from "../../shared/model";
import type { SavedBazaarBook } from "./request-cache";
import { bookSideSummary } from "./bazaar-search-data";
import { exact, formatCoinTarget } from "./components";
import { useOrderWatches } from "./order-watches";
import OrderMarkerDialog, { orderLabel, type OrderSelection } from "./OrderMarkerDialog";

/** Reuse the selected item's levels. Markers never trigger extra market polling. */
export default function SearchOrderBook({
  book,
  item,
  user,
  allowEmail,
}: {
  book?: SavedBazaarBook;
  item: { id: string; name: string };
  user: User | null;
  allowEmail: boolean;
}) {
  const { data, error, retry, change } = useOrderWatches(user, book?.upstreamAt);
  const [selection, select] = useState<OrderSelection | null>(null);
  const [picked, setPicked] = useState<OrderSelection[] | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const watches = data?.watches.filter((w) => w.itemId === item.id) ?? [];
  const { asks = [], bids = [] } = book ?? {};
  const validAsks = bookSideSummary(asks, "buy") !== null;
  const validBids = bookSideSummary(bids, "sell") !== null;
  function toggle(level: OrderSelection) {
    setPicked((old) => {
      if (!old) return null;
      return old.some((w) => sameLevel(w, level))
        ? old.filter((w) => !sameLevel(w, level))
        : [...old, level];
    });
  }
  // Keep the selected prices through a refresh, but validate against the latest amounts.
  const selected = picked?.map((level) => ({
    ...level,
    row: levelQuantity(book, level)
      ? (level.side === "buy" ? bids : asks).find((r) => r.pricePerUnit === level.price)
      : undefined,
  }));
  const unavailable = selected?.some((level) => !level.row);
  // One quantity scale across both sides makes equal volumes equally wide.
  const maxVolume = Math.max(
    0,
    ...(validAsks ? asks.map((level) => level.amount) : []),
    ...(validBids ? bids.map((level) => level.amount) : []),
  );
  return (
    <div className={`bazaar-search-book${user ? " with-markers" : ""}`}>
      <div className="bazaar-search-book-heading">
        <h2>Order book</h2>
        <p className="bazaar-search-caption">
          {!user
            ? "Sign in to mark your orders and get possible fill alerts."
            : !data && !error
              ? "Loading your marked orders…"
              : picked
                ? "Choose unmarked prices, then review your quantities."
                : "Use a bookmark for one order or select several prices."}
        </p>
        {user && book && !picked && (
          <button className="select-orders" disabled={!data || !!error} onClick={() => setPicked([])}>
            <ListChecks size={16} aria-hidden="true" /> Select orders
          </button>
        )}
      </div>
      {error && (
        <p className="bazaar-search-error">
          Marked orders unavailable. <button onClick={retry}>Retry</button>
        </p>
      )}
      {watches.length > 0 && (
        <section className="order-markers" aria-label="My orders">
          <strong>My orders</strong>
          {watches.map((w) => {
            const remaining = levelQuantity(book, w);
            const row = remaining
              ? (w.side === "buy" ? bids : asks).find((r) => r.pricePerUnit === w.price)
              : undefined;
            return (
              <button
                key={w.revision}
                disabled={!!picked}
                onClick={() => select({ ...w, saved: w, row })}
              >
                <BookmarkCheck size={15} aria-hidden="true" />
                {w.side === "buy" ? "Buy" : "Sell"} {exact(w.quantity)} @ {formatCoinTarget(w.price)}
                {w.clearedAt
                  ? " · Possible fill"
                  : remaining === null
                    ? " · Outside view"
                    : remaining === 0
                      ? " · Level gone"
                      : ""}
                {w.email && !w.clearedAt && <Mail size={14} aria-label="Email alert set" />}
              </button>
            );
          })}
          {!data?.emailEnabled && watches.some((w) => w.email && !w.clearedAt) && (
            <a href="#view=settings&section=account">Turn on email delivery in Settings</a>
          )}
        </section>
      )}
      {selected && (
        <div className="order-selection">
          <strong role="status">{selected.length} selected</strong>
          <button onClick={() => setPicked(null)}>Cancel</button>
          <button
            className="primary"
            disabled={!selected.length || unavailable || !!error}
            onClick={() => setReviewing(true)}
          >
            Review orders
          </button>
          {unavailable && (
            <span role="alert">
              A selected price left the book.{" "}
              <button onClick={() => setPicked(selected.filter((s) => s.row))}>
                Remove missing prices
              </button>
            </span>
          )}
        </div>
      )}
      {book && (
        <div className="bazaar-search-book-columns">
          {(["buy", "sell"] as const).map((side) => (
            <BookSide
              key={side}
              source={side === "buy" ? asks : bids}
              side={side}
              maxVolume={maxVolume}
              itemId={item.id}
              watches={watches}
              select={user ? (picked ? toggle : select) : undefined}
              picked={picked}
              ready={!!data && !error}
            />
          ))}
        </div>
      )}
      {(selection || (reviewing && selected)) && data && (
        <OrderMarkerDialog
          selection={selection ?? selected!}
          name={item.name}
          emailEnabled={data.emailEnabled}
          allowEmail={allowEmail}
          change={change}
          close={(saved) => {
            select(null);
            setReviewing(false);
            if (saved) setPicked(null);
          }}
        />
      )}
      <details className="bazaar-book-notes">
        <summary>About this data</summary>
        <p>
          Checks cached data every {priceCheckInterval / 60_000} minutes while visible. Prices may have changed. All returned levels
          are shown, best prices first. The full market may have more depth.
        </p>
        <p>Bars show the item quantity at each price, using the same scale for both sides.</p>
      </details>
    </div>
  );
}

function BookSide({
  source,
  side,
  maxVolume,
  itemId,
  watches,
  select,
  picked,
  ready,
}: {
  source: Level[];
  side: "buy" | "sell";
  maxVolume: number;
  itemId: string;
  watches: OrderWatch[];
  select?: (selection: OrderSelection) => void;
  picked: OrderSelection[] | null;
  ready: boolean;
}) {
  const valid = bookSideSummary(source, side) !== null;
  const levels = valid
    ? [...source].sort((a, b) =>
        side === "buy" ? a.pricePerUnit - b.pricePerUnit : b.pricePerUnit - a.pricePerUnit,
      )
    : [];
  const name = side === "buy" ? "Sell offers" : "Buy orders";
  const orderSide = side === "buy" ? "sell" : "buy";
  return (
    <div className={`bazaar-search-book-side is-${side}`}>
      <h3>{name}</h3>
      {!valid ? (
        <p className="bazaar-search-error">{name} unavailable.</p>
      ) : !levels.length ? (
        <p className="bazaar-search-caption">No {name.toLowerCase()} in this snapshot.</p>
      ) : (
        <table aria-label={name}>
          <thead>
            <tr>
              <th scope="col">Price</th>
              <th scope="col">Items</th>
              <th scope="col">Orders</th>
              {select && <th scope="col">{picked ? "Select" : "Mine"}</th>}
            </tr>
          </thead>
          <tbody>
            {levels.map((level) => {
              const target = { itemId, side: orderSide, price: level.pricePerUnit } as const;
              const saved = watches.find((w) => sameLevel(w, target));
              const marked = saved && !saved.clearedAt;
              const selectable = picked && !marked;
              const checked = picked?.some((w) => sameLevel(w, target));
              const choose = () => select?.({ ...target, saved, row: level });
              const Icon = marked ? BookmarkCheck : Bookmark;
              const label = `${marked ? "Manage my" : selectable ? "Select" : "Mark"} ${orderLabel(orderSide)} at ${formatCoinTarget(target.price)} coins`;
              return (
                <tr
                  key={level.pricePerUnit}
                  className={
                    marked
                      ? "is-mine"
                      : selectable
                        ? checked
                          ? "can-pick is-picked"
                          : "can-pick"
                        : undefined
                  }
                  onClick={selectable && ready ? choose : undefined}
                  style={
                    {
                      "--level-volume": `${maxVolume > 0 ? (level.amount / maxVolume) * 100 : 0}%`,
                    } as CSSProperties
                  }
                >
                  <td>{exact(level.pricePerUnit)}</td>
                  <td>{exact(level.amount)}</td>
                  <td>{exact(level.orders)}</td>
                  {select && (
                    <td>
                      {selectable ? (
                        <input
                          type="checkbox"
                          aria-label={label}
                          checked={!!checked}
                          disabled={!ready}
                          onClick={(event) => event.stopPropagation()}
                          onChange={choose}
                        />
                      ) : (
                        <button
                          className="mark-order"
                          type="button"
                          title={label}
                          aria-label={label}
                          disabled={!ready || !!picked}
                          onClick={choose}
                        >
                          <Icon size={16} aria-hidden="true" />
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
