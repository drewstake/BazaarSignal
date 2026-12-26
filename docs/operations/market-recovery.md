# Market recovery and alerts

The continuous collector runs every 5 minutes. The separate close runs at 04:59 UTC. Both use the private `refreshmarket` service. A successful Scheduler response alone cannot confirm a published snapshot.

The Google Cloud budget for project `bazaarsignal-510305` emails the owner at $1 of actual monthly USD spend after credits. Billing data can arrive late. The alert does not cap spending or pause collection.

## What to check

- [Market update failed](https://console.cloud.google.com/monitoring/alerting/policies/13368509910647172435?project=bazaarsignal-510305) covers failed collection jobs, skipped Bazaar refreshes, throttled collector invocations and Scheduler errors. Look for a later `paid_market` collector event with `observed.bazaarSnapshotsPublished` equal to 1.
- [Daily price archive failed](https://console.cloud.google.com/monitoring/alerting/policies/10795135549073824335?project=bazaarsignal-510305) covers the closing job and recovery errors. Check for `daily_history_saved` or `daily_history_recovered`, then verify the date and original timestamp on the item chart.
- [No price publication for 35 minutes](https://console.cloud.google.com/monitoring/alerting/policies/13368509910647171413?project=bazaarsignal-510305) measures absence of successful publications across collector revisions. Inspect both schedules and Cloud Run readiness, including when there are no error entries.

The two log alerts limit notifications to one per policy per 30 minutes. Automatic closure of a log incident does not establish recovery. The absence policy uses the `bazaar_snapshots_published` log counter. The owner email channel is separate from portfolio notifications.

Run `node scripts/market-alerts.mjs --inspect` to check the production configuration. With authorization, `--apply` creates missing resources. It stops on conflicting matches. The script sends no test messages.

## Data integrity

Large snapshots use stronger lossless compression. A transient failure during publication can trigger up to three retries with increasing randomized delays. A lost response from a Firestore commit requires checking the saved control revision or history bytes and preconditions before retrying. Every publication still checks lease ownership and document versions. Billing, operator stops and request deadlines retain their existing enforcement.

The close uses `priceHistory/pending-close` and 32 yearly shards. After a failure, [four scheduled checks](../features/price-history.md#daily-closes) run after live collection. They reuse saved observations and the existing invocation deadline. A completed day needs one manifest read and no recovery writes. Missing data raises an alert when neither the saved close nor the rotating market samples contain evidence. Check the original source date before any manual backfill. Never copy a later price into an earlier day.

## Deployment

Build with `npm run build:market-image` and verify with `node scripts/verify-market-image.mjs <image-directory>`. Inspect the collector-only change with `node scripts/deploy-continuous-market-update.mjs <receipt.json> --inspect --collector-only`. With deployment authorization, use `--apply --collector-only` and verify the next scheduled publication. Preserve the previous collector image and configuration in the local release journal. Rollback restores the prior collector image and keeps all history, ledgers and private data intact.

## December 25, 2026 release

Collector revision `refreshmarket-00044-dbm` replaced `refreshmarket-00043-bc7`. The service runs image `sha256:6504906a16d3fa8cc2f175040eb920c5117bc42d3fbaced090632723fddbe157`. The public API remained on `marketapi-00046-dr6`. Both IAM policies, schedules and targets were unchanged. The previous configuration and release journal are in the ignored local directory `.local/continuous-market-release-1798240222080/`.

The first scheduled refresh at 23:15 UTC published a snapshot in 9.854 seconds of handler time. The public book and Firestore source timestamps matched. The encoded field measured 707,598 bytes, compared with 820,838 bytes using the prior compression settings on that same snapshot. Cloud Monitoring recorded a count of one on the new revision. Filters matched historical failures, and no live fault or test email was generated.

The unit suite passed 1,027 tests with one skip using a 30-second per-test timeout. Both handlers booted locally with networking blocked. An isolated replay using copies of the production shards recovered 2,263 items from a staged observation after a simulated HTTP 503, and separately from retained trend samples. Rechecking a completed close wrote nothing. The first natural nightly capture was still pending at this verification.

The December 10 and 14 closes were absent from all 32 shards. The one-time repair added 1,913 and 1,912 observations respectively from [Skytrack](https://skytrack.twango.dev/docs), retaining the last available quote within 15 minutes of midnight and its original timestamp. Missing sides remain null. No depth, lots or earlier observations were reconstructed. The repair used version preconditions, then verified every original row and all additions against a readback. The deployed Booster Cookie chart showed both dates with Skytrack attribution and 11:55 p.m. EST sample times. The local backup and selected source records are in `.local/dec25-archive-original.json` and `.local/dec25-skytrack.jsonl`.
