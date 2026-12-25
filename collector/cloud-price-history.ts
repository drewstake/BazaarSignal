import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import {
  historyDay,
  historyDayStart,
  historyDayLabel,
  validHistoryItem,
  type DailyPrice,
  type HistorySource,
} from "../shared/daily-price-history";
import { historyDownload } from "./history-download";
import { dailyReducer } from "./history-sources";
import { executeDepth, normalizeBazaar } from "../shared/companion/bazaar";
import { liquidMarket, trendSampleKey } from "./trending";
import { closeSlots, lastTrendClose, validClose, type CloseSample } from "./close-recovery";
import { parseBook } from "../shared/market";
import { TrialStopped, type TrialSession, type Counters } from "./trial";
import { flipLot, flipVersion } from "../shared/flips";
import { summarizeFlips, type FlipBaselines } from "./flips";
import type { NpcChanges } from "./npc-prices";

export const HISTORY_JOB = "bazaar-daily-close";
// Cloud Scheduler's delivered job header can contain its short job ID.
export const isHistoryJob = (job: string | undefined, project: string) =>
  job === HISTORY_JOB ||
  job === `projects/${project}/locations/us-central1/jobs/${HISTORY_JOB}`;
export const HISTORY_SHARDS = 32;
export type CloudPriceTuple = [
  number,
  number,
  number | null,
  number | null,
  HistorySource,
];
export type HistoryShard = {
  version: 1;
  year: number;
  items: Record<string, CloudPriceTuple[]>;
  // Ten-unit quotes at the same timestamp as the daily close for paired replays.
  lots?: Record<string, [day:number, at:number, entry:number, exit:number, liquid:0|1][]>;
};
export type HistoryMeta = {
  version: 1;
  years: number[];
  lastSuccess: {
    at: number;
    checkedAt: number;
    items: number;
    closing: boolean;
  } | null;
  lastError?: { at: number; message: string } | null;
};
export const historyYear = (day: number) =>
  Number(historyDayLabel(day).slice(0, 4));
export const historyShard = (item: string) =>
  createHash("sha256").update(item).digest()[0] % HISTORY_SHARDS;
export const historyDocument = (year: number, shard: number) =>
  `year-${year}-${shard}`;
export const encodeHistory = (value: unknown) => {
  const raw = Buffer.from(JSON.stringify(value));
  if (raw.length > 8 * 1024 ** 2)
    throw Error("History shard exceeds decoded bound");
  const packed = gzipSync(raw).toString("base64");
  if (packed.length > 800 * 1024)
    throw Error("History shard exceeds Firestore bound");
  return packed;
};
export function decodeHistory(value: string) {
  if (value.length > 800 * 1024) throw Error("History document exceeds bound");
  const decoded = JSON.parse(
    gunzipSync(Buffer.from(value, "base64"), {
      maxOutputLength: 8 * 1024 ** 2,
    }).toString(),
  );
  if (decoded?.version !== 1) throw Error("Unsupported history document");
  return decoded;
}
const sourceOrder: Record<HistorySource, number> = {
  bazaarsignal: 0,
  skytrack: 1,
  "bazaar-calc": 2,
};
export function mergeCloudPrice(points: CloudPriceTuple[], row: DailyPrice) {
  const next: CloudPriceTuple = [
    row.day,
    row.at,
    row.buy,
    row.sell,
    row.source,
  ];
  const index = points.findIndex((p) => p[0] === row.day);
  if (index < 0) points.push(next);
  else if (
    row.at > points[index][1] ||
    (row.at === points[index][1] &&
      sourceOrder[row.source] < sourceOrder[points[index][4]])
  )
    points[index] = next;
  points.sort((a, b) => a[0] - b[0]);
  if (points.length > 366) throw Error("Annual history exceeds 366 days");
}

class HistoryStorageError extends Error {
  get code() { return this.status; }
  constructor(readonly status: number) { super(`History storage HTTP ${status}`); }
}
const transient = (error: unknown) => error instanceof HistoryStorageError
  ? [429, 502, 503, 504].includes(error.status)
  : error instanceof TypeError || (error instanceof Error && ['TimeoutError', 'AbortError', 'SyntaxError'].includes(error.name));

/** The fixed pilot keeps its original retry limits. Continuous captures have
 * separate bounded reservations for staging, retries and year boundaries. */
export class CloudPriceHistory {
  private capturing = false;
  private recoveryReads = 6;
  private recoveryWrites = 4;
  constructor(
    private config: {
      project: string;
      token: () => Promise<string>;
      network?: typeof fetch;
      wait?: (signal: AbortSignal) => Promise<void>;
      publishFlipAverages?: boolean;
      recoverCloses?: boolean;
      npcPriceChanges?: () => Promise<NpcChanges>;
    },
    private session?: TrialSession,
  ) {
    if (config.recoverCloses) {
      this.recoveryReads = 24;
      this.recoveryWrites = 16;
    }
  }
  private async wait(ms = 1000) {
    this.session?.assertOpen();
    const signal = this.session?.signal(ms + 4000) ?? AbortSignal.timeout(ms + 4000);
    if (this.config.wait) await this.config.wait(signal);
    else await delay(ms, undefined, { signal });
    this.session?.assertOpen();
  }
  private get root() {
    return `https://firestore.googleapis.com/v1/projects/${this.config.project}/databases/(default)/documents`;
  }
  private name(id: string) {
    if (!/^(meta|pending-close|flip-v4-averages-[01]|year-20\d\d-(?:[0-9]|[12][0-9]|3[01]))$/.test(id))
      throw Error("Invalid history document ID");
    return `projects/${this.config.project}/databases/(default)/documents/priceHistory/${id}`;
  }
  private async request(
    suffix: string,
    body: unknown,
    costs: Counters,
    limit = 8 * 1024 ** 2,
  ) {
    this.session?.take(costs);
    const auth = await this.config.token();
    this.session?.assertOpen();
    const response = await (this.config.network ?? fetch)(this.root + suffix, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: this.session?.signal(12_000) ?? AbortSignal.timeout(20_000),
    });
    const parts: Uint8Array[] = [];
    let length = 0;
    if (!response.body && !response.ok) throw new HistoryStorageError(response.status);
    if (!response.body) throw Error("Empty Firestore response");
    for await (const part of response.body) {
      length += part.length;
      if (length > limit) throw Error("History response exceeds bound");
      parts.push(part);
    }
    this.session?.take({ firestoreEgressBytes: length });
    if (!response.ok) throw new HistoryStorageError(response.status);
    const result = JSON.parse(Buffer.concat(parts).toString());
    return result;
  }
  async read(ids: string[], retry = true) {
    if (ids.length > 32) throw Error("Too many history documents");
    const output = new Map<string, { value: any; updateTime?: string }>();
    const width = this.capturing && !this.config.recoverCloses ? 4 : 8;
    for (let offset = 0; offset < ids.length; offset += width) {
      const batch = ids.slice(offset, offset + width);
      const load = () => this.request(
        ":batchGet",
        { documents: batch.map((id) => this.name(id)) },
        { firestoreReads: batch.length },
      );
      let result;
      for (let attempt = 0; ; attempt++) {
        try { result = await load(); break; }
        catch (error) {
          if (!this.capturing || !retry || !transient(error) || batch.length > this.recoveryReads ||
              attempt >= (this.config.recoverCloses ? 2 : 1)) throw error;
          this.recoveryReads -= batch.length;
          await this.wait(1000 * 2 ** attempt);
        }
      }
      if (!Array.isArray(result) || result.length !== batch.length)
        throw Error("Incomplete history read");
      for (const id of batch) {
        const row = result.find(
          (r: any) => (r.found?.name ?? r.missing) === this.name(id),
        );
        if (!row) throw Error("Missing history response");
        output.set(
          id,
          row.found
            ? {
                value: decodeHistory(row.found.fields?.packed?.stringValue),
                updateTime: row.found.updateTime,
              }
            : { value: null },
        );
      }
    }
    return output;
  }
  async write(rows: { id: string; value: unknown; updateTime?: string }[]) {
    if (rows.length > 32) throw Error("Too many history writes");
    const writes = rows.map((row) => ({
      update: {
        name: this.name(row.id),
        fields: { packed: { stringValue: encodeHistory(row.value) } },
      },
      currentDocument: row.updateTime
        ? { updateTime: row.updateTime }
        : { exists: false },
    }));
    for (let offset = 0; offset < writes.length; offset += 4) {
      const batch = writes.slice(offset, offset + 4);
      if (offset && this.capturing && this.config.recoverCloses) await this.wait(1000);
      const commit = () => {
        this.session?.take({ firestoreStorageBytes: Buffer.byteLength(JSON.stringify(batch)) }, false);
        return this.request(":commit", { writes: batch }, { firestoreWrites: batch.length }, 64 * 1024);
      };
      for (let attempt = 0; ; attempt++) {
        try { await commit(); break; }
        catch (error) {
          if (!this.capturing || !transient(error) || batch.length > this.recoveryWrites ||
              attempt >= (this.config.recoverCloses ? 3 : 1)) throw error;
          // 429 is an explicit rejection. A timeout/5xx may follow a completed
          // atomic commit: reconcile bytes AND original preconditions first.
          if (!(error instanceof HistoryStorageError && error.status === 429)) {
            if (batch.length > this.recoveryReads) throw error;
            this.recoveryReads -= batch.length;
            const current = await this.read(batch.map(w => w.update.name.split('/').at(-1)!), false);
            const same = batch.every(w => encodeHistory(current.get(w.update.name.split('/').at(-1)!)?.value) === w.update.fields.packed.stringValue);
            if (same) break;
            const unchanged = batch.every(w => {
              const doc = current.get(w.update.name.split('/').at(-1)!)!;
              return w.currentDocument.exists === false ? !doc.value : doc.updateTime === w.currentDocument.updateTime;
            });
            if (!unchanged) throw new Error('Daily history changed during an uncertain write');
          }
          this.recoveryWrites -= batch.length;
          await this.wait(1000 * 2 ** attempt);
        }
      }
    }
  }
  async capture(now = Date.now, network: typeof fetch = fetch) {
    const startedAt = now();
    this.capturing = true;
    try { return await this.captureOnce(now, network); }
    catch (error) {
      // A status write is best effort; expiry or a refused reservation must
      // never authorize additional work. Preserve newer successful captures.
      if (!(error instanceof TrialStopped)) try {
        this.session?.assertOpen();
        const doc = (await this.read(['meta'], false)).get('meta')!;
        const meta = doc.value as HistoryMeta | null;
        if (meta && Array.isArray(meta.years) && meta.years.length <= 16 &&
            (meta.lastSuccess?.checkedAt ?? 0) < startedAt) {
          await this.write([{ id: 'meta', updateTime: doc.updateTime, value: { ...meta,
            lastError: { at: now(), message: 'Daily price capture failed. Retained closing prices may be incomplete.' } } }]);
        }
      } catch { /* The derived overdue status also covers a failed status write. */ }
      throw error;
    } finally { this.capturing = false; }
  }
  private async captureOnce(now: () => number, network: typeof fetch) {
    const raw = JSON.parse(
      (
        await historyDownload(
          "https://api.hypixel.net/v2/skyblock/bazaar",
          16 * 1024 ** 2,
          network,
        )
      ).toString(),
    );
    const checkedAt = now();
    if (
      !raw.success ||
      !Number.isSafeInteger(raw.lastUpdated) ||
      raw.lastUpdated > checkedAt ||
      checkedAt - raw.lastUpdated > 300_000 ||
      !raw.products ||
      typeof raw.products !== "object" ||
      Array.isArray(raw.products) ||
      Object.keys(raw.products).length > 8192
    )
      throw Error("Stale or invalid daily snapshot");
    const reduced = dailyReducer(
      "bazaarsignal",
      "https://api.hypixel.net/v2/skyblock/bazaar",
      checkedAt,
    );
    for (const [item, product] of Object.entries(raw.products)) {
      try {
        const book = parseBook(product);
        reduced.add(
          item,
          raw.lastUpdated,
          book.buy[0]?.pricePerUnit ?? null,
          book.sell[0]?.pricePerUnit ?? null,
        );
      } catch {
        /* Missing/malformed books remain gaps. */
      }
    }
    if (!reduced.rows.size) throw Error("No valid daily prices");
    const sample: CloseSample = {version: 1, at: raw.lastUpdated, quotes: [], lots: {}};
    for (const row of reduced.rows.values()) {
      sample.quotes.push([row.item, row.buy, row.sell]);
      if (!this.config.publishFlipAverages) continue;
      const book = normalizeBazaar(row.item, raw.products[row.item], row.at, checkedAt);
      const entry = executeDepth(book.asks, flipLot)?.unit, exit = executeDepth(book.bids, flipLot)?.unit;
      if (entry && exit) sample.lots![row.item] = [entry, exit, liquidMarket(book) ? 1 : 0];
    }
    const closing = checkedAt - historyDayStart(historyDay(sample.at)) >= 86_340_000;
    if (this.config.recoverCloses && closing) {
      // Save the real source observation before touching any annual shards.
      // One replaceable document bounds storage, including across year changes.
      const pending = (await this.read(["pending-close"])).get("pending-close")!;
      if (pending.value?.at > sample.at) throw Error("A newer close is already staged");
      await this.write([{id: "pending-close", updateTime: pending.updateTime, value: sample}]);
    }
    return this.publishSample(sample, checkedAt, closing);
  }

  private async trendFallback(day: number) {
    const slots = closeSlots(day);
    const names = slots.map(slot =>
      `projects/${this.config.project}/databases/(default)/documents/marketCache/${trendSampleKey(slot)}`);
    const docs = await this.request(":batchGet", {documents: names}, {firestoreReads: names.length});
    const samples = new Map<number, string>();
    for (const doc of docs) {
      const index = names.indexOf(doc.found?.name);
      const value = doc.found?.fields?.value?.stringValue;
      if (index >= 0 && typeof value === "string") samples.set(slots[index], value);
    }
    return lastTrendClose(day, samples);
  }

  async recover(day: number, checkedAt: number) {
    if (!this.config.recoverCloses || day !== historyDay(checkedAt) - 1)
      throw Error("Only yesterday's close can be recovered");
    this.capturing = true;
    try {
      const meta = (await this.read(["meta"])).get("meta")!.value as HistoryMeta;
      if (!meta) throw Error("Missing daily history manifest");
      if (meta.lastSuccess && (historyDay(meta.lastSuccess.at) > day ||
          (meta.lastSuccess.closing && historyDay(meta.lastSuccess.at) === day))) return null;
      const pending = (await this.read(["pending-close"])).get("pending-close")!.value;
      const staged = validClose(pending, day);
      const sample = staged ? pending : await this.trendFallback(day);
      if (!sample) throw Error("No retained observation for yesterday's close");
      const saved = await this.publishSample(sample, checkedAt, true);
      return {...saved, source: staged ? "pending-close" : "trend-sample"};
    } finally { this.capturing = false; }
  }

  private async publishSample(sample: CloseSample, checkedAt: number, closing: boolean) {
    const day = historyDay(sample.at), year = historyYear(day);
    const metaDoc = (await this.read(["meta"])).get("meta")!;
    if (!metaDoc.value) throw Error("Import cloud history before collection");
    const meta = metaDoc.value as HistoryMeta;
    if (!Array.isArray(meta.years) || meta.years.length > 16)
      throw Error("Invalid history years");
    if (meta.lastSuccess && meta.lastSuccess.at > sample.at)
      throw Error("Newer history already published");
    if (this.config.recoverCloses && !closing && meta.lastSuccess &&
        (historyDay(meta.lastSuccess.at) < day - 1 ||
          (historyDay(meta.lastSuccess.at) === day - 1 && !meta.lastSuccess.closing)))
      throw Error("A late provisional observation cannot replace a missing close");
    const ids = Array.from({ length: HISTORY_SHARDS }, (_, shard) =>
      historyDocument(year, shard),
    );
    const documents = await this.read(ids);
    for (const id of ids)
      documents.get(id)!.value ??= { version: 1, year, items: {} };
    for (const [item, buy, sell] of sample.quotes) {
      const row: DailyPrice = {item, buy, sell, at: sample.at, day, source: "bazaarsignal", reference: "cloud"};
      const shard = documents.get(
        historyDocument(year, historyShard(row.item)),
      )!.value as HistoryShard;
      const series=(shard.items[row.item] ??= []);
      mergeCloudPrice(series, row);
      if (this.config.publishFlipAverages && series.find(q=>q[0]===row.day)?.[1]===row.at) {
        const lot = sample.lots?.[row.item];
        const lots=shard.lots??={};
        const prior=(lots[row.item]??[]).filter(q=>q[0]>row.day-90 && q[0]!==row.day);
        if(lot) prior.push([row.day, row.at, ...lot]);
        if(prior.length) lots[row.item]=prior;
        else delete lots[row.item];
      }
    }
    // Prepare every shard before issuing writes. A partial RPC failure retains
    // real points but does not publish a successful collection status.
    await this.write(ids.map((id) => ({ id, ...documents.get(id)! })));
    // Commit the manifest last so interrupted averages can be recovered too.
    if (this.config.publishFlipAverages) {
      await this.publishFlipAverages(day - (closing ? 0 : 1), year, [...documents.values()].map(doc => doc.value));
    }
    const lastSuccess = {
      at: sample.at,
      checkedAt,
      items: sample.quotes.length,
      closing,
    };
    await this.write([
      {
        id: "meta",
        updateTime: metaDoc.updateTime,
        value: {
          version: 1,
          years: [...new Set([...meta.years, year])].sort(),
          lastSuccess,
          lastError: null,
        },
      },
    ]);
    return lastSuccess;
  }
  async publishFlipAverages(through: number, loadedYear?: number, loadedShards: HistoryShard[] = []) {
    const key = "flip-v4-averages-" + (through % 2);
    const prior = (await this.read([key])).get(key)!;
    if (prior.value?.throughDay > through) return;
    const shards: HistoryShard[] = [];
    for (const year of new Set([historyYear(through - 89), historyYear(through)])) {
      if (year === loadedYear) shards.push(...loadedShards);
      else {
        const ids = Array.from({length: HISTORY_SHARDS}, (_, i) => historyDocument(year, i));
        for (const doc of (await this.read(ids)).values()) if (doc.value) shards.push(doc.value);
      }
    }
    const summary = summarizeFlips(shards, through, await this.config.npcPriceChanges?.());
    // Empty rankings are valid while affected items rebuild their baseline.
    if (!shards.some(s => Object.keys(s.items).length)) throw Error("Historical price coverage is insufficient.");
    await this.write([{id: key, updateTime: prior.updateTime, value: summary}]);
  }
  async flipAverages(at: number): Promise<FlipBaselines> {
    const through = historyDay(at) - 1;
    const ids = [through % 2, (through - 1) % 2].map(slot => "flip-v4-averages-" + slot);
    const candidates = [...(await this.read(ids)).values()].map(doc => doc.value as FlipBaselines | null)
      .filter((s): s is FlipBaselines => !!s && s.model === flipVersion && s.throughDay <= through && s.throughDay >= through - 2);
    const summary = candidates.sort((a, b) => b.throughDay - a.throughDay)[0];
    if (!summary) throw Error("Historical averages are awaiting the next daily archive.");
    return summary;
  }
  async item(item: string, now = Date.now(), expiresAt: number | null) {
    if (!validHistoryItem(item)) throw Error("Invalid history item");
    const meta = (await this.read(["meta"])).get("meta")
      ?.value as HistoryMeta | null;
    if (
      !meta ||
      !Array.isArray(meta.years) ||
      meta.years.length > 14 ||
      meta.years.some(
        (y) =>
          !Number.isInteger(y) || y < 2020 || y > historyYear(historyDay(now)),
      )
    )
      throw Error("Daily archive unavailable");
    const ids = meta.years.map((year) =>
      historyDocument(year, historyShard(item)),
    );
    const docs = await this.read(ids);
    const points = [...docs.values()]
      .flatMap((doc) => (doc.value as HistoryShard | null)?.items[item] ?? [])
      .filter((p) => p[0] < historyDay(now))
      .sort((a, b) => a[0] - b[0]);
    return {
      version: 1,
      item,
      timezone: "EST",
      points,
      collector: {
        enabled: expiresAt === null || now < expiresAt,
        location: "cloud",
        expiresAt,
        lastSuccess: meta.lastSuccess,
        lastError: meta.lastError ?? ((expiresAt === null || now < expiresAt) && meta.lastSuccess &&
          historyDay(meta.lastSuccess.at) < historyDay(now) - 1 &&
          now - (historyDay(now) * 86_400_000 + 5 * 3_600_000) >= 300_000
          ? { at: now, message: 'Daily closing prices are overdue. Retained prices may be incomplete.' } : null),
      },
    };
  }
}
