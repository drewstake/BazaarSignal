# Market freshness and price history

## Cached prices and order books

Public search uses a bundled catalog. Selecting a valid item reads its saved order book; typing, copying links and exploring already-loaded levels need no additional market request. Order books contain up to 30 returned levels per side. Quantity bars compare level size, not traded-volume history. Item links use `#view=item&item=BOOSTER_COOKIE` without private portfolio parameters.

Visible item pages schedule cache checks according to the operating mode and server directives. Continuous mode checks every five minutes starting two minutes past the hour. Hidden pages stop scheduling; returning can perform one due check without replaying missed slots. Server backoff/retry deadlines, pause, expiry and budgets take precedence. Browsers do not start upstream collection.

The “Scheduled snapshot” label allows the longer of the configured cadence and the current polling interval, plus two minutes for publication. Failed reads, invalid timestamps and explicitly stale samples still show as stale. Alerts and actionable flips have a three-minute freshness limit. During a temporary wait, a saved book can open immediately. New market and daily history reads respect the retry deadline. See [`polling.ts`](../../src/companion/polling.ts), [`request-cache.ts`](../../src/companion/request-cache.ts) and [`market.ts`](../../shared/market.ts).

## Daily closes

Daily history provides 1M / 1Y / All views. A day uses **fixed EST (UTC−05:00)**, including summer; the close is the last actual available observation before midnight, not an inferred midnight trade. Best ask is instant buy and best bid is instant sell, before fees. Today's data is provisional. Imported samples can precede midnight by hours. Tooltips preserve actual timestamps and sources; lines may connect recorded points across gaps without fabricating archive rows.

The archive combines BazaarSignal observations and imported Skytrack/Bazaar Calc data. The newest actual timestamp wins across sources; ties prefer BazaarSignal, then Skytrack, then Bazaar Calc. Sides stay together from a single observation. The importer records source notices, pinned revisions, checksums and receipts under `.local/history-import/`. Source listings do not guarantee usable data. No Auction House price substitutes are used.

Local storage is `.local/price-history.sqlite` by default. Cloud storage uses compressed item shards per year plus a manifest. Selected-item reads return just that item's series. The daily capture starts at 23:59 fixed EST. In continuous mode the collector saves the original observation and available ten-unit quotes in a single replaceable staging document. It publishes the success marker after writing the annual shards and flip averages.

The collector checks yesterday's close at 00:15, 00:45, 02:15 and 12:15 fixed EST. If publication failed, it restores the staged sample or uses the latest valid saved market observation from the final hour of the day. Fallback observations preserve their source timestamps and have no inferred depth. If neither source is available, that date stays missing. See [recovery and alerts](../operations/market-recovery.md).

## Device observations and portfolio history

Device item observations retain up to **90 days / 2,160 samples** in browser storage, scoped to data source and item. They record observed samples, not a complete archive; demo samples are excluded. Daily history has no equivalent 365-day retention cap. If the daily archive is unavailable, order books and device history remain independent.

Portfolio history stores complete observed estimates locally. Each account and portfolio has its own history, shared between tabs in the same browser profile. Missing quotes do not create false drops. Day, week, month and all-time views reflect holding edits as well as price movements. Clearing browser data removes local history.

## Operator utilities

`npm run history:import` downloads and merges third-party price history; `npm run history:collect` explicitly starts a local daily collector; `npm run history:backup` creates a consistent local SQLite backup. Import/collect are not required to preview or test the app and are not started by ordinary local launchers. Preserve downloaded source notices and receipts with backups. See [operations](../operations/README.md) before invoking network or scheduled work.
