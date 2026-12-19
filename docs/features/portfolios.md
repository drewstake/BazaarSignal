# Portfolios, estimates and notifications

This describes the current code. [Historical portfolio release notes](../history/PORTFOLIOS.md) preserve previous validation and deployment claims.

## Holdings and acquisition costs

Verified Google users create named portfolios and manually record Bazaar holdings. A stable item ID identifies one holding within a portfolio; the same asset may appear in other portfolios. Quantities are whole counts. Average acquisition price and total acquisition cost are alternate inputs; additional purchases combine quantity and cost transactionally. Revision checks reject stale edits. Available coins can be recorded separately as buying power.

There is no automatic inventory import or trade execution. Legacy Positions migrate with atomic per-item markers, keeping originals and preventing duplicate imports. Deleted records use tombstones for retry safety; deletion is not a claim that all historical data is erased. Previously saved Auction House assets remain readable and deletable but cannot be purchased, edited, priced or monitored.

## Value and returns

The Bazaar reference is the lowest sell offer (best ask). Indicative value is quantity × reference before fees; unrealized gain is value minus acquisition basis, and return is gain / basis when a valid basis is available. This ask-based value is not guaranteed sale proceeds. Full-quantity liquidation calculations separately walk buy bids and require compatible fee evidence and enough depth.

Totals retain all acquisition costs but calculate gains from priced holdings and their matching costs. Missing prices do not become zero, and incomplete coverage is explicit. Stale observations retain timestamps and are last-known estimates. Portfolio value history records complete observed estimates on the current device for up to 90 days; purchases and edits can change the chart, so it is not a time-weighted investment-performance series.

Implementation: [`portfolio.ts`](../../shared/companion/portfolio.ts), [`positions.ts`](../../shared/companion/positions.ts), [`portfolio-store.ts`](../../src/companion/portfolio-store.ts), [`portfolio-value-history.ts`](../../src/companion/portfolio-value-history.ts).

## Marked orders

Select a Bazaar holding name to open its item page. While signed in, use the bookmark in the **Mine** column beside a buy order or sell offer. Enter your quantity as a total or a multiplication such as `71,680 × 3`. The marker follows the item, side and price across snapshots. **My orders** lets you edit or remove it even after it leaves the visible book. **Settings → Alerts** links to every marked item.

For several prices on the same item, choose **Select orders**, tap the unmarked rows, then choose **Review orders**. Each quantity starts at the visible total for that price. If other players share the price, enter only your portion. Check the combined quantity and choose **Mark 3 orders** for a three-price selection. All selected rows save together. **Back** returns to the selection and **Cancel** clears it. If a price leaves the book, use **Remove missing prices** to keep the rest.

The optional email checkbox applies to the whole selection. Each price can trigger one email independently and uses one of the five new alerts available per hour across your account. You can mark more prices with email off. If a limit is reached or the server can no longer verify an alert quantity, the entire batch stays unsaved.

Markers belong to your account and are independent of your holdings. Marking a pending order or receiving an alert leaves your portfolio unchanged. To request a one-time email, check the box on the marker and enable **Settings → Account & email → Email alerts**. The server checks the price and quantity in the current scheduled snapshot when you enable the alert.

The worker checks fresh books about every 15 minutes. It looks for a later snapshot where the level is absent and a lower bid or higher ask is visible, or the market explicitly reports zero orders on that side. Smaller quantities and prices pushed beyond the visible depth do not trigger an email. Other players may share your price. New orders can hide fills between checks, and cancellations can also clear a level. Verify the result in SkyBlock.

## Price notifications

Users opt in to email and choose upper or lower targets in coins per item, or percentage changes relative to average acquisition cost or a server-captured eligible sample. Saving the settings sends no message. The first eligible observation establishes the starting state. A later observation that reaches or crosses the target can queue delivery. Staying beyond the target does not repeatedly notify. Returning inside rearms that direction. New settings use the best ask. Older bid-based settings keep their basis until explicitly edited.

Missing, stale or fixture prices cannot trigger notifications. Parent records, settings revisions, verified identity, preferences and quotas are checked before delivery. Pause/edit/delete cancel unsent work; in-flight email cannot be recalled. Backend availability, budget and expiry gates may stop evaluation. MailApp acceptance is not inbox receipt, and an ambiguous crash before receipt persistence can cause a duplicate retry.

Private settings and deliveries are not exposed in public market responses. Existing legacy disable links remain supported; fresh legacy standalone price evaluation is retired. See the [sender procedure](../operations/notifications.md) and [`portfolio-backend.ts`](../../apps-script/portfolio-backend.ts).
