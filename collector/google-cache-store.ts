import { randomUUID } from "node:crypto";
import type { Firestore, DocumentSnapshot } from "firebase-admin/firestore";
import type { CacheStore } from "./cache-store";
import { decodeInlineSnapshot, encodeInlineSnapshot, inlineSnapshotLimits } from './inline-snapshot';
import { errorDiagnostic, isFirestoreUnavailable, type DiagnosticReporter } from './diagnostics';
import { PAID_BUDGET_KEY, PAID_RECEIPT_LIMIT, isPaidReceiptKey } from './paid-ledger-storage';
import { CONTINUOUS_LEDGER_KEY } from '../shared/continuous-market';
import { trendPublication } from './trending';

export interface GoogleStoreRetries {
  wait?: (ms: number) => Promise<unknown>;
  random?: () => number;
  assertOpen?: () => void;
  report?: DiagnosticReporter;
}

export interface SnapshotBlobs {
  put(name: string, value: string): Promise<void>;
  get(name: string): Promise<string>;
  remove(name: string): Promise<void>;
  list(): Promise<{ name: string; createdAt: number }[]>;
}
const snapshotKeys = new Set(["catalog", "election", "bazaar"]);
const prefix = "market-current/";

/** Firestore holds coordination, bounded inline snapshots, and private blob pointers.
 * A conditional atomic batch publishes payload/pointer and control together.
 * Failed/ambiguous commits leave staging blobs for bounded cleanup, never deleting
 * something that might have become the authoritative snapshot.
 */
export class GoogleCacheStore implements CacheStore {
  private offset = 0;
  private clockAt = 0;
  private reads = new Map<string, { until: number; value: string | null }>();
  private inflight = new Map<string, Promise<string | null>>();
  // Read versions are CAS tokens, never an authority for skipping a read.
  // Firestore still fences writes with updateTime / exists:false.
  private versions = new Map<string, DocumentSnapshot>();
  constructor(
    readonly db: Firestore,
    readonly blobs: SnapshotBlobs,
    readonly collection = "marketCache",
    readonly readCacheMs = 0,
    readonly inlineSmallSnapshots = false,
    private retries: GoogleStoreRetries = {},
    private recordTrends = false,
  ) {}
  private ref(key: string) {
    if (!/^[a-z-]+$/.test(key)) throw new Error("Invalid cache key");
    return this.db.collection(this.collection).doc(key);
  }
  private observe(s: DocumentSnapshot) {
    this.offset = s.readTime.toMillis() - Date.now();
    this.clockAt = Date.now();
  }
  async time() {
    if (Date.now() - this.clockAt > 1000)
      this.observe(await this.ref("control").get());
    return Date.now() + this.offset;
  }
  async read(key: string) {
    const cached = this.reads.get(key);
    if (cached && cached.until > Date.now()) return cached.value;
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const work = (async () => {
      const s = await this.ref(key).get();
      this.observe(s);
      const data = s.data();
      if (!snapshotKeys.has(key)) {
        if (this.versions.size >= 16) this.versions.delete(this.versions.keys().next().value!);
        this.versions.set(key, s);
      }
      const value = data?.blob
        ? await this.blobs.get(data.blob)
        : (typeof data?.value === 'string' && (snapshotKeys.has(key) || key === 'trending')
          ? decodeInlineSnapshot(key, data.value) : (data?.value ?? null));
      // Snapshot JSON is decoded/cached by MarketCollector; avoid a second large cache.
      if (this.readCacheMs && !snapshotKeys.has(key))
        this.reads.set(key, { value, until: Date.now() + this.readCacheMs });
      return value as string | null;
    })();
    this.inflight.set(key, work);
    try { return await work; }
    finally { this.inflight.delete(key); }
  }
  async commit(
    key: string,
    expected: string | null,
    value: string,
    payload?: { key: string; value: string },
  ) {
    // The inline book and its new control revision are written in one batch.
    // That revision includes the lease owner and published snapshot identity.
    const fencedBook = this.inlineSmallSnapshots && key === 'control' &&
      payload?.key === 'bazaar' && expected !== null && expected !== value;
    let uncertainBook = false;
    const continuousBook = fencedBook && this.recordTrends;
    // Reuse only the immutable payload. Recheck control, lease and trend
    // baselines on every attempt, including after an ambiguous response.
    const prepared: { encoded?: string } = {};
    for (let attempt = 0; ; attempt++) {
      this.retries.assertOpen?.();
      let committed: boolean;
      try {
        committed = await this.commitOnce(key, expected, value, payload, prepared);
      } catch (error) {
        const { code, message } = error as { code?: number; message?: string };
        const unavailable = fencedBook && isFirestoreUnavailable(error);
        if (unavailable) {
          uncertainBook = true;
          const durable = await this.read(key);
          if (durable === value) return true;
          if (durable !== expected) return false;
        }
        const retryable = unavailable || ((code === 8 || code === 429) && !/quota/i.test(message ?? ''));
        const retry = retryable && attempt < (continuousBook ? 3 : 2);
        const jitter = (this.retries.random ?? Math.random);
        const delayMs = retry ? Math.floor(1000 * 2 ** attempt * ((continuousBook ? 2 : 1) + jitter())) : 0;
        this.retries.report?.({ event: retry ? 'firestore_retry' : 'firestore_operation_failed',
          severity: retry ? 'WARNING' : 'ERROR', operation: 'commit', key, attempt: attempt + 1,
          at: Date.now(), ...(retry ? { delayMs } : {}), ...errorDiagnostic(error) });
        if (!retry) throw error;
        await (this.retries.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms))))(delayMs);
        continue;
      }
      // A delayed original commit may have won the CAS during backoff.
      if (!committed && uncertainBook) return (await this.read(key)) === value;
      return committed;
    }
  }
  private async commitOnce(
    key: string,
    expected: string | null,
    value: string,
    payload: { key: string; value: string } | undefined,
    prepared: { encoded?: string },
  ) {
    if (key === "auctions" || payload?.key === "auctions") throw new Error("Auction snapshots are retired");
    if (snapshotKeys.has(key)) throw new Error("Snapshots require atomic publication");
    const receipt = payload && (key === PAID_BUDGET_KEY || key === CONTINUOUS_LEDGER_KEY) && isPaidReceiptKey(payload.key);
    if (receipt && Buffer.byteLength(payload.value) > PAID_RECEIPT_LIMIT) throw new Error('Paid receipt exceeds bound');
    if (payload && !receipt && (key !== "control" || !snapshotKeys.has(payload.key)))
      throw new Error("Invalid snapshot publication");
    let blob: string | null = null;
    try {
      const ref = this.ref(key), seen = this.versions.get(key);
      this.versions.delete(key);
      const current = seen && (seen.data()?.value ?? null) === expected
        ? seen : await ref.get();
      // Do not re-observe an old readTime as if the response just arrived.
      if (current !== seen) this.observe(current);
      const old = current.data()?.value ?? null;
      if (old !== expected) return false;
      const batch = this.db.batch();
      if (receipt) {
        // All receipt changes are fenced by the ledger CAS. No receipt can be
        // admitted or marked finished without its matching accounting update.
        batch.set(this.ref(payload.key), { value: payload.value });
      } else if (payload) {
        const lease = old && JSON.parse(old).lease;
        if (!lease || lease.until <= await this.time()) return false;
        // Reject already-stale candidates BEFORE a paid upload. The batch still
        // checks the original version after upload, fencing concurrent owners.
        if (this.inlineSmallSnapshots && inlineSnapshotLimits[payload.key]) {
          // Oversize fails closed, preserving the last snapshot. Never fall back
          // to an unreserved Storage upload. Control and payload share one CAS.
          const encoded = prepared.encoded ??= encodeInlineSnapshot(payload.key, payload.value);
          if (this.recordTrends && payload.key === 'bazaar') {
            const ref = (id: string) => this.db.collection(this.collection).doc(id);
            const updates = await trendPublication(JSON.parse(payload.value), async keys =>
              (await this.db.getAll(...keys.map(ref))).map(doc => doc.data()?.value));
            for (const update of updates) batch.set(ref(update.key), { value: update.value });
          }
          if (lease.until <= await this.time()) return false;
          batch.set(this.ref(payload.key), { value: encoded, publishedAt: current.readTime });
        } else {
          blob = `${prefix}${payload.key}/${randomUUID()}.json.gz`;
          await this.blobs.put(blob, payload.value);
          if (lease.until <= await this.time()) return false;
          batch.set(this.ref(payload.key), { blob, publishedAt: current.readTime });
        }
      }
      // Optimistic CAS avoids 100 losing claimants holding pessimistic read
      // locks while the winner tries to charge requests. The server checks the
      // control document version and commits BOTH writes atomically.
      if (current.exists)
        batch.update(ref, { value }, { lastUpdateTime: current.updateTime! });
      else batch.create(ref, { value });
      await batch.commit();
      return true;
    } catch (error) {
      // ALREADY_EXISTS / FAILED_PRECONDITION / ABORTED did not commit. Reread
      // the winning state; ambiguous failures remain visible to the caller.
      if ([6, 9, 10].includes((error as { code?: number }).code ?? -1)) return false;
      throw error;
    } finally {
      this.reads.delete(key);
      this.versions.delete(key);
      if (payload) { this.reads.delete(payload.key); this.versions.delete(payload.key); }
    }
  }
  /** Current blobs are never removed. Ten-minute staging/read grace exceeds leases
   * and HTTP timeouts. No completed-sale or snapshot history is exposed or retained.
   */
  async cleanup(intervalMs = 3_600_000) {
    // Durable admission across instances. A crashed cleanup consumes its slot;
    // it is safer to retain an orphan until the next hour than repeatedly list.
    const now = await this.time();
    const previous = await this.read("cleanup");
    if (previous && JSON.parse(previous).nextAt > now) return false;
    if (!await this.commit("cleanup", previous, JSON.stringify({ nextAt: now + intervalMs }))) return false;
    const docs = await this.db.getAll(...[...snapshotKeys, "auctions"].map(k => this.ref(k)));
    const live = new Set(docs.map(d => d.data()?.blob).filter(Boolean));
    for (const file of await this.blobs.list()) {
      if (file.name.startsWith(prefix) && !live.has(file.name) &&
          file.createdAt < now - 600_000)
        await this.blobs.remove(file.name);
    }
    return true;
  }
  async close() { this.reads.clear(); this.versions.clear(); }
}
