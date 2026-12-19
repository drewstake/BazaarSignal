# Holding links and possible fill alerts

Released December 12, 2026. See [marked orders](../features/portfolios.md#marked-orders) for use and limits.

## Production changes

- Firebase Hosting changed from `48ce6a505c2fbbe1` to `3314af080263ff4b` at 17:45 UTC. The release used the continuous site build.
- The sender's saved Apps Script and existing HTTP deployment changed from version 32 to 33. The release preserved the deployed resource reporting file, manifest, entry points and trigger schedule. The live reporting code differs from the repository bundle. The release verified the matching baseline sections before applying the order helpers, notification worker and HTTP handler from the tested build.
- The existing account delivery ledger holds optional order markers, revision numbers and recent alert creation times. The worker shares price requests with holding notifications. No rules, collector, account preferences or portfolio records changed during deployment.

## Checks

The local suite passed 1,015 unit tests with one skipped, 31 emulator tests, 62 public browser tests, 46 private browser tests and 10 market refresh browser tests. One desktop test passed on retry after a development server import failed. Simulated deliveries covered missing depth, stale snapshots, partial quantities, cancellation, quota deferral and deduplication.

The published and saved Apps Script files matched the release candidate. The deployed marker endpoint rejected anonymous reads. All 88 hosting files matched the local build. The public Jacob’s Ticket page showed a scheduled snapshot with both sides of the book. No production order was marked and no test email was sent.

The next scheduled worker check at 17:47 UTC reported completion with no error. The most recent successful account processing timestamp remained December 5. This check establishes that the schedule ran. Actual email delivery was tested only with simulated recipients.

Local backups and release checks are in the ignored `.local/order-watch-2026-12-12/` directory. For rollback, keep the account ledgers and delivery receipts intact. Version 32 predates the order event type, so check for pending order deliveries before reverting the worker.

## Selecting several prices

The second release added **Select orders** and a single review form. The new `save-many` operation checks each selected price against account limits and commits the full selection together. Email alerts share a single market read for the item and continue to clear separately. The deployment changed only the Apps Script order request handler. The worker, schedules and ledger structure were unchanged.

The sender's saved code and web deployment moved from version 33 to 34 at 17:57 UTC. Google initially returned the prior version on some reads. The deployment list and direct endpoint subsequently confirmed version 34, and both saved and versioned files matched the candidate. Firebase Hosting moved from `3314af080263ff4b` to `1f867deb5fd51c92` at 17:58 UTC.

All 1,019 standard tests passed. The separate offline benchmark, 62 public browser tests, 12 market refresh tests and two signed-in Jacob’s Ticket navigation tests also passed. Desktop and mobile tests selected three prices totaling 214,803 items, adjusted a shared quantity, saved in one request and handled a price disappearing during selection. Simulated email tests covered separate triggers and rejection of the entire batch for stale data or insufficient capacity.

All 88 deployed files matched the build. Nine public responses matched byte for byte, the live item page showed both sides, and the account endpoint rejected anonymous access. Verification used no production account writes or real test messages. The backups and checks are under `.local/order-batch-2026-12-12/`. To roll back this release, restore the prior site before reverting the sender to version 33. Retain existing markers and receipts.
