import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock('../shared/automation-policy',()=>({BACKGROUND_JOBS_ENABLED:true,EMAIL_DELIVERY_ENABLED:true}));
const storage = vi.hoisted(() => ({
  docs: new Map<string, any>(),
  version: 0,
  commits: [] as any[],
  reads: [] as string[],
  legacy: { alerts: [], mail: [] },
  admissions: 0,
  prices: { bazaar: [], listings: [] } as any,
  priceReads: 0,
  accountEnabled: true,
  quota: 100,
  properties: new Map<string, string>(),
  queryFailures: new Set<string>(),
  onCommit: undefined as undefined | (() => void),
}));
vi.mock("../shared/companion/portfolio-policy", () => ({
  PORTFOLIO_EVALUATION_ENABLED: true,
}));
vi.mock("../apps-script/companion", () => ({
  sharedMarket: () => { storage.priceReads++; return storage.prices; },
}));
const encode = (v: any): any =>
  v === null
    ? { nullValue: null }
    : typeof v === "string"
      ? { stringValue: v }
      : typeof v === "boolean"
        ? { booleanValue: v }
        : typeof v === "number"
          ? { integerValue: String(v) }
          : {
              mapValue: {
                fields: Object.fromEntries(
                  Object.entries(v).map(([k, x]) => [k, encode(x)]),
                ),
              },
            };
vi.mock("../apps-script/store", async (original) => ({
  fetchJson: (await original<typeof import("../apps-script/store")>()).fetchJson,
  DOCUMENT: "projects/test/databases/(default)/documents",
  readDoc: (path: string) => { storage.reads.push(path); return storage.docs.get(path) ?? null; },
  loadUser: () => ({ state: storage.legacy }),
  loadControl: () => ({
    state: { admissions: storage.admissions },
    version: storage.docs.get("backend/worker")?.updateTime ?? null,
  }),
  checkAdmission: (await original<typeof import("../apps-script/store")>()).checkAdmission,
  jsonWrite: (path: string, value: any, version: string | null) => ({
    update: {
      name: `projects/test/databases/(default)/documents/${path}`,
      fields: { json: { stringValue: JSON.stringify(value) } },
    },
    currentDocument: version ? { updateTime: version } : { exists: false },
  }),
  commit: (writes: any[]) => {
    storage.commits.push(writes);
    for (const w of writes) {
      const name = w.verify ?? w.update.name,
        path = name.split("/documents/")[1],
        old = storage.docs.get(path);
      if (
        w.currentDocument?.updateTime &&
        old?.updateTime !== w.currentDocument.updateTime
      )
        throw new Error("Stale precondition");
      if (w.currentDocument?.exists === false && old)
        throw new Error("Already exists");
    }
    const result = {
      writeResults: writes.map((w) => {
        if (w.verify) return {};
        const path = w.update.name.split("/documents/")[1],
          updateTime = String(++storage.version);
        storage.docs.set(path, { ...w.update, updateTime });
        if (path === "backend/worker")
          storage.admissions = JSON.parse(
            w.update.fields.json.stringValue,
          ).admissions;
        return { updateTime };
      }),
    };
    storage.onCommit?.();
    return result;
  },
  firestore: (path: string, _method?: string, body?: any) => {
    if (storage.queryFailures.has(path)) throw Error('Isolated account read failure');
    if (path === ':runQuery') {
      const query = body.structuredQuery, start = query.startAt?.values[0].referenceValue;
      return [...storage.docs]
        .filter(([k, d]) => k.startsWith('portfolioSubscribers/') && d.fields.active?.booleanValue === true && (!start || d.name > start))
        .sort(([, a], [, b]) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
        .slice(0, query.limit).map(([, document]) => ({ document }));
    }
    return {
          documents: [...storage.docs]
            .filter(([k]) => k.startsWith(path.slice(1).split("?")[0] + "/"))
            .map(([, v]) => v),
        };
  },
}));
import {
  decodeFields,
  notificationKey,
  orderWatchRequest,
  portfolioMailText,
  portfolioNotificationRequest,
  runPortfolioNotifications,
} from "../apps-script/portfolio-backend";
import type { Mail } from "../apps-script/core";
import { legacyHolding } from "../shared/companion/portfolio";
import { normalizeBazaar } from "../shared/companion/bazaar";
const now = Date.now(),
  pid = "portfolio",
  hid = "bz_BOOSTER_COOKIE",
  id = `${pid}__${hid}`,
  path = `users/alice/portfolioNotifications/${id}`,
  identity = { uid: "alice", email: "alice@example.test" };
const p = {
  id: pid,
  name: "Private",
  createdAt: now,
  updatedAt: now,
  revision: 1,
  deleted: false,
};
const h = legacyHolding({
  itemId: "BOOSTER_COOKIE",
  name: "Booster Cookie",
  quantity: 10,
  costBasis: 1000,
  createdAt: now,
  updatedAt: now,
  revision: 1,
});
function seed(path: string, value: any) {
  storage.docs.set(path, {
    name: `projects/test/databases/(default)/documents/${path}`,
    fields: encode(value).mapValue.fields,
    updateTime: String(++storage.version),
  });
}
const request = (
  operation = "save",
  revision = 0,
  input: any = { baseline: "acquisition", up: 10, down: 5 },
) => ({ portfolioId: pid, holdingId: hid, operation, revision, input });
const httpResponse = (status: number, body: unknown) => ({
  getResponseCode: () => status, getContentText: () => JSON.stringify(body),
});
const serviceDisabled = httpResponse(403, {error: {
  status: 'PERMISSION_DENIED', message: 'private@example.test offline-test-token',
  details: [{'@type':'type.googleapis.com/google.rpc.ErrorInfo',reason:'SERVICE_DISABLED'}],
}});
const lookup = vi.fn((_url: string, options: any) => {
  if (options.headers['x-goog-user-project'] !== 'bazaarsignal') return serviceDisabled;
  return httpResponse(200, {users: [{
    localId: 'alice', email: 'current@example.test', emailVerified: true,
    disabled: !storage.accountEnabled, providerUserInfo: [{providerId: 'google.com'}],
  }]});
});
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const properties = storage.properties;
  properties.clear(); properties.set('MARKET_UPDATES_PAUSED', 'false');
  storage.queryFailures.clear(); storage.onCommit = undefined;
  vi.stubGlobal("PropertiesService", {
    getScriptProperties: () => ({
      getProperty: (key: string) => properties.get(key) ?? null,
      setProperty: (key: string, value: string) => properties.set(key, value),
      deleteProperty: (key: string) => properties.delete(key),
    }),
  });
  vi.stubGlobal("ScriptApp", { getOAuthToken: () => "offline-test-token" });
  lookup.mockClear();
  vi.stubGlobal("UrlFetchApp", {fetch: lookup});
  vi.stubGlobal("Utilities", {formatDate: vi.fn(() => "Nov 17 at 11:15 PM EST")});
  vi.stubGlobal("MailApp", {
    sendEmail: vi.fn(),
    getRemainingDailyQuota: () => storage.quota,
  });
  storage.docs.clear();
  storage.version = 0;
  storage.commits = [];
  storage.reads = [];
  storage.admissions = 0;
  storage.accountEnabled = true;
  storage.quota = 100;
  storage.prices = { bazaar: [], listings: [] };
  storage.priceReads = 0;
  storage.legacy = { alerts: [], mail: [] };
  seed(`users/alice/portfolios/${pid}`, p);
  seed(`users/alice/portfolios/${pid}/holdings/${hid}`, h);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function workerSample(price: number, stamp: number) {
  storage.prices = {
    bazaar: [
      normalizeBazaar(
        "BOOSTER_COOKIE",
        {
          sell_summary: [{ pricePerUnit: price - 10, amount: 100, orders: 1 }],
          buy_summary: [{ pricePerUnit: price, amount: 100, orders: 1 }],
        },
        stamp,
        stamp,
      ),
    ],
    listings: [],
  };
}
const mark = {
  operation: "save",
  itemId: "JACOBS_TICKET",
  side: "buy",
  price: 20431,
  quantity: 215040,
  revision: 0,
  email: true,
};
function tickets(offset: number, price = 20431, amount = 215040) {
  const stamp = now + offset;
  vi.setSystemTime(stamp + 10);
  const item = normalizeBazaar(
    "JACOBS_TICKET",
    {
      buy_summary: [{ pricePerUnit: 22469.7, amount: 65, orders: 1 }],
      sell_summary: [{ pricePerUnit: price, amount, orders: 3 }],
    },
    stamp,
    stamp,
    { name: "Jacob's Ticket" },
  );
  storage.prices = { bazaar: [item], listings: [] };
  return item;
}
const batch = {
  operation: "save-many", itemId: mark.itemId, email: true,
  levels: [20431.9, 20431.8, 20431.7].map((price, i) => ({
    side: "buy", price, quantity: [71443, 71680, 35000][i], revision: 0,
  })),
};
function ticketBook() {
  tickets(0).bids = batch.levels.map(({ price }, i) => ({
    pricePerUnit: price, amount: i ? 71680 : 71443, orders: i === 2 ? 2 : 1,
  }));
}
it("marks three distinct prices in one commit, checks one book, and alerts per price", () => {
  seed("users/alice/portfolioPreferences/main", { emailEnabled: true });
  ticketBook();
  const { watches } = orderWatchRequest(identity, batch);
  expect(watches).toMatchObject(batch.levels.map((level, i) => ({
    ...level, revision: i + 1, itemId: mark.itemId, sampledAt: now, email: true,
  })));
  expect(storage.commits).toHaveLength(1);
  expect(storage.commits[0]).toHaveLength(3);
  expect(storage.priceReads).toBe(1);
  expect(storage.admissions).toBe(3);
  const send = (globalThis as any).MailApp.sendEmail;
  expect(send).not.toHaveBeenCalled();
  tickets(900000, 20431.8, 71680);
  runPortfolioNotifications(Date.now());
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].body).toContain("71,443 × Jacob's Ticket at 20,431.9");
  tickets(1800000, 20431.6);
  runPortfolioNotifications(Date.now());
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[2][0].body).toContain("35,000 × Jacob's Ticket at 20,431.7");
  expect(orderWatchRequest(identity, { operation: "list" }).watches.map((w) => w.clearedAt))
    .toEqual([now + 900000, now + 1800000, now + 1800000]);
});
it("rejects a whole batch on invalid input, insufficient depth or exhausted alert capacity", () => {
  ticketBook();
  const last = batch.levels[2];
  for (const levels of [null, {}, [], [null], Array(61).fill(last), [...batch.levels, last],
    [{ ...last, price: -1 }], [{ ...last, revision: 1 }], [{ ...last, side: "ask" }],
    [...batch.levels.slice(0, 2), { ...last, quantity: 71681 }]]) {
    expect(() => orderWatchRequest(identity, { ...batch, levels })).toThrow();
  }
  storage.admissions = 39;
  expect(() => orderWatchRequest(identity, batch)).toThrow("capacity");
  expect(storage.admissions).toBe(39);
  expect(storage.commits).toHaveLength(0);
  expect(orderWatchRequest(identity, { operation: "list" }).watches).toEqual([]);
});
it("marks both sides without mail and protects existing markers from a stale batch", () => {
  const levels = [batch.levels[0], { ...batch.levels[0], side: "sell" }];
  const saved = orderWatchRequest(identity, { ...batch, levels, email: false });
  expect(saved.watches).toHaveLength(2);
  expect(() => orderWatchRequest(identity, { ...batch, email: false })).toThrow("changed elsewhere");
  expect(() => orderWatchRequest(identity, { ...batch, levels: saved.watches })).toThrow("changed elsewhere");
  expect(orderWatchRequest(identity, { operation: "list" })).toEqual(saved);
  expect(storage.commits).toHaveLength(1);
  expect(storage.priceReads).toBe(0);
  expect(storage.admissions).toBe(0);
});
it("counts each selected price toward the hourly limit without admitting partial batches", () => {
  ticketBook();
  const saved = orderWatchRequest(identity, batch);
  const levels = [20431.6, 20431.5, 20431.4].map((price) => ({ ...batch.levels[0], price }));
  ticketBook();
  storage.prices.bazaar[0].bids = levels.map(({price}) => ({pricePerUnit:price,amount:71680,orders:1}));
  expect(() => orderWatchRequest(identity, { ...batch, levels })).toThrow("5 alerts per hour");
  expect(orderWatchRequest(identity, { operation: "list" })).toEqual(saved);
  expect(storage.admissions).toBe(3);
  expect(storage.commits).toHaveLength(1);
  expect(orderWatchRequest(identity, { ...batch, levels, email:false }).watches).toHaveLength(6);
  expect(storage.admissions).toBe(3);
});
it("marks a level without mail or a holding, isolates users and rejects stale edits", () => {
  const data = orderWatchRequest(identity, { ...mark, email: false, uid: "bob" });
  expect(data.watches).toMatchObject([{ revision: 1, email: false, quantity: 215040 }]);
  expect(storage.priceReads).toBe(0);
  expect(orderWatchRequest({ uid: "bob" }, { operation: "list" }).watches).toEqual([]);
  expect(orderWatchRequest(identity, { operation: "list" })).toEqual(data);
  expect(() => orderWatchRequest(identity, mark)).toThrow("changed elsewhere");
  expect(runPortfolioNotifications(now)).toMatchObject({ processed: 0 });
  expect(orderWatchRequest(identity, { ...mark, operation: "delete", revision: 1 }).watches).toEqual([]);
  expect(orderWatchRequest(identity, { ...mark, email: false }).watches[0].revision).toBe(2);
  expect(() => orderWatchRequest(identity, { ...mark, revision: 1, operation: "delete" })).toThrow(
    "changed elsewhere",
  );
});
it("only arms mail for a matching server level, never trusting browser evidence", () => {
  tickets(0);
  for (const override of [
    { side: "sell" },
    { quantity: 215041 },
    { side: "instant" },
    { price: 20432 },
    { price: 0 },
    { quantity: 1.5 },
    { itemId: "OTHER" },
    { itemId: "../../foo" },
    { email: "yes" },
  ])
    expect(() => orderWatchRequest(identity, { ...mark, ...override })).toThrow();
  for (const extra of [{ fixture: true }, { error: "unavailable" }, { stale: true }])
    expect(() => orderWatchRequest(identity, mark, now, () => ({ ...storage.prices, ...extra }))).toThrow();
  expect(() => orderWatchRequest(identity, mark, now + 7 * 60000)).toThrow();
  expect(storage.commits).toHaveLength(0);
});
it("emails a single possible buy fill after a new, fresh, in-range disappearance", () => {
  seed("users/alice/portfolioPreferences/main", { emailEnabled: true });
  tickets(0);
  const saved = orderWatchRequest(
    identity,
    { ...mark, sampledAt: 999, recipient: "other@example.test" },
    now + 7 * 60000 - 1,
  );
  expect(saved.watches[0].sampledAt).toBe(now);
  const send = (globalThis as any).MailApp.sendEmail;
  const run = () => runPortfolioNotifications(Date.now());
  tickets(0, 20430);
  run(); // Same stamp.
  tickets(900000, 20431, 71680);
  run(); // Shrinking level.
  tickets(1800000, 20435);
  run(); // Could be beyond visible depth.
  tickets(2700000, 20430);
  storage.prices.fixture = true;
  run();
  tickets(3600000, 20429);
  vi.setSystemTime(now + 3900000);
  run();
  tickets(4500000, 20430);
  storage.prices.error = "unavailable";
  run();
  expect(send).not.toHaveBeenCalled();
  tickets(5400000, 20430);
  run();
  expect(orderWatchRequest(identity, { operation: "list" }).watches[0].clearedAt).toBe(now + 5400000);
  expect(run()).toMatchObject({ processed: 0 });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toMatchObject({
    subject: "Possible fill for your Jacob's Ticket buy order",
    to: "current@example.test",
  });
  expect(send.mock.calls[0][0].body).toContain("215,040 × Jacob's Ticket at 20,431");
  expect(send.mock.calls[0][0].body).toContain("cancellation");
  expect(send.mock.calls[0][0].body).toContain("#view=item&item=JACOBS_TICKET");
});
it("keeps mark-only orders and disabled email preferences out of the outbox", () => {
  tickets(0);
  orderWatchRequest(identity, mark);
  orderWatchRequest(identity, { ...mark, side: "sell", price: 22469.7, quantity: 65, email: false });
  tickets(900000, 20430).asks[0].pricePerUnit = 22500;
  runPortfolioNotifications(Date.now());
  expect((globalThis as any).MailApp.sendEmail).not.toHaveBeenCalled();
  const ledger = JSON.parse(storage.docs.get("portfolioDelivery/alice").fields.json.stringValue);
  expect(ledger.state.mail).toHaveLength(0);
  expect(ledger.watches).toHaveLength(2);
});
it("counts active order alerts together with price alerts and releases capacity on removal", () => {
  tickets(0);
  orderWatchRequest(identity, mark);
  storage.legacy.alerts = Array.from({ length: 19 }, () => ({
    workflow: { stage: "watching_sell", paused: false },
  })) as any;
  expect(() => portfolioNotificationRequest(identity, request())).toThrow("20 active");
  orderWatchRequest(identity, { ...mark, operation: "delete", revision: 1 });
  expect(portfolioNotificationRequest(identity, request()).enabled).toBe(true);
  expect(() => orderWatchRequest(identity, mark)).toThrow("20 active");
});
it.each(["delete", "disable", "retry"])(
  "handles %s for a quota-deferred sell order and preserves price alerts",
  (mode) => {
    seed("users/alice/portfolioPreferences/main", { emailEnabled: true });
    tickets(0);
    const sell = { ...mark, side: "sell", price: 22469.7, quantity: 65 };
    orderWatchRequest(identity, sell);
    portfolioNotificationRequest(identity, request());
    portfolioNotificationRequest(identity, request("pause", 1));
    storage.quota = 0;
    tickets(900000).asks[0].pricePerUnit = 22470;
    expect(runPortfolioNotifications(Date.now())).toMatchObject({ processed: 1 });
    const send = (globalThis as any).MailApp.sendEmail;
    expect(send).not.toHaveBeenCalled();
    if (mode === "delete") orderWatchRequest(identity, { ...sell, revision: 1, operation: "delete" });
    if (mode === "disable") seed("users/alice/portfolioPreferences/main", { emailEnabled: false });
    storage.quota = 100;
    tickets(5400000);
    runPortfolioNotifications(Date.now());
    runPortfolioNotifications(Date.now());
    expect(send).toHaveBeenCalledTimes(mode === "retry" ? 1 : 0);
    if (mode === "retry") expect(send.mock.calls[0][0].subject).toContain("sell offer");
    expect(decodeFields(storage.docs.get(path).fields).revision).toBe(2);
  },
);

it("saves coin targets without a current quote and emails each fresh crossing once", () => {
  const readPrices = vi.fn(() => { throw Error("No current quote"); });
  const input = {baseline:"fixed", up:110.25, down:90.75};
  const saved = portfolioNotificationRequest(identity, request("save", 0, input), now, readPrices);
  expect(saved).toMatchObject({...input, capturedPrice:null, capturedAt:null});
  expect(readPrices).not.toHaveBeenCalled();
  seed("users/alice/portfolioPreferences/main", {emailEnabled:true});
  const send = (globalThis as any).MailApp.sendEmail;
  function sample(price: number, offset: number) {
    workerSample(price, now + offset);
    vi.setSystemTime(now + offset + 10);
    runPortfolioNotifications(Date.now());
  }
  sample(111, 0); // Already above on the first sample.
  sample(110.24, 1000);
  seed(`users/alice/portfolios/${pid}/holdings/${hid}`, {...h, costBasis:5000, revision:2});
  sample(110.25, 2000); // Equality crosses even after a cost-basis change.
  sample(111, 3000);
  sample(90.75, 4000);
  runPortfolioNotifications(Date.now());
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.map(([mail]: [{body:string}]) => mail.body.split("\n")[0])).toEqual([
    "Booster Cookie — lowest sell offer rose to 110.25 coins.",
    "Booster Cookie — lowest sell offer fell to 90.75 coins.",
  ]);
  expect(send.mock.calls[0][0].htmlBody).toContain("Lowest sell offer rose to");
  for (const [mail] of send.mock.calls) {
    expect(mail.htmlBody).toContain('src="https://bazaarsignal.web.app/assets/items/booster_cookie.webp"');
    expect(mail.htmlBody).not.toContain("summoning-eye");
  }
});
it("renders the Summoning Eye crossing once per format with readable time and optional artwork", () => {
  const sampledAt = Date.parse("2026-11-18T04:15:08.962Z");
  const mail: Mail = {
    id:"event", alertId:id, kind:"portfolio", status:"queued", attempts:0, nextAttempt:0, leaseUntil:0, error:null,
    portfolio:{notificationId:id, revision:1, holdingRevision:1, portfolioId:pid, holdingId:"bz_SUMMONING_EYE",
      direction:"up", price:1500000, targetPrice:1500000, sampledAt, source:"bazaar-ask-v1"},
  };
  const {subject, body, htmlBody} = portfolioMailText(mail, "Summoning Eye");
  expect(subject).toBe("Summoning Eye rose to 1,500,000 coins");
  expect(body).toBe("Summoning Eye — lowest sell offer rose to 1,500,000 coins.\nNov 17 at 11:15 PM EST\n\nManage alerts: https://bazaarsignal.web.app/#view=settings&section=notifications");
  expect(htmlBody.match(/1,500,000/g)).toHaveLength(1);
  expect(htmlBody).toContain("https://bazaarsignal.web.app/assets/alerts/summoning-eye-v1.jpg");
  expect(htmlBody).toContain("href=\"https://bazaarsignal.web.app/#view=settings&amp;section=notifications\"");
  expect((globalThis as any).Utilities.formatDate).toHaveBeenCalledWith(new Date(sampledAt), "America/New_York", "MMM d 'at' h:mm a z");

  const overshoot = portfolioMailText({...mail, portfolio:{...mail.portfolio!, price:1500123.45}}, "Summoning Eye");
  expect(overshoot.body).toContain("1,500,123.45 coins.\nYour target was 1,500,000 coins");
  const relative = portfolioMailText({...mail, portfolio:{...mail.portfolio!, holdingId:"bz_NO_CATALOG_IMAGE", direction:"down",
    source:"bazaar-bid-v1", price:95, targetPrice:undefined, baseline:100, percent:-5}}, "A&B\r\n<Eye>");
  expect(relative.subject).toBe("A&B <Eye> fell to 95 coins");
  expect(relative.htmlBody).toContain("A&amp;B &lt;Eye&gt;");
  expect(relative.htmlBody).not.toContain("<img");
  expect(relative.body).toContain("highest buy order fell to 95 coins.\n5% below your 100-coin baseline");
});
it('reads a shared portfolio once and writes the evaluated ledger once when nothing needs pruning', () => {
  const notification = portfolioNotificationRequest(identity, request(), now);
  for (const itemId of ['ENCHANTED_DIAMOND', 'ENCHANTED_GOLD']) {
    const holdingId = `bz_${itemId}`, notificationId = `${pid}__${holdingId}`;
    seed(`users/alice/portfolios/${pid}/holdings/${holdingId}`, { ...h, id: holdingId, itemId });
    seed(`users/alice/portfolioNotifications/${notificationId}`, { ...notification, id: notificationId, holdingId });
  }
  seed('users/alice/portfolioPreferences/main', { emailEnabled: true });
  workerSample(100, now - 2000);
  storage.reads = []; storage.commits = [];
  expect(runPortfolioNotifications(now)).toEqual({ processed: 1, failed: 0, complete: true });
  expect(storage.reads).toHaveLength(6); // Ledger, preference, one parent, three holdings. Previously eight.
  expect(storage.reads.filter(path => path === `users/alice/portfolios/${pid}`)).toHaveLength(1);
  expect(storage.commits).toHaveLength(1); // Previously an identical second write.
  expect(storage.commits[0].filter((write: any) => write.update)).toHaveLength(1);
  expect((globalThis as any).MailApp.sendEmail).not.toHaveBeenCalled();
});
it("runs the persisted worker through priming, crossing, verified recipient lookup and replay deduplication", () => {
  portfolioNotificationRequest(identity, request(), now);
  seed("users/alice/portfolioPreferences/main", { emailEnabled: true });
  workerSample(100, now - 2000);
  expect(runPortfolioNotifications(now)).toEqual({ processed: 1, failed: 0, complete: true });
  expect((globalThis as any).MailApp.sendEmail).not.toHaveBeenCalled();
  workerSample(115, now - 1000);
  expect(runPortfolioNotifications(now)).toEqual({ processed: 1, failed: 0, complete: true });
  expect((globalThis as any).MailApp.sendEmail).toHaveBeenCalledTimes(1);
  expect((globalThis as any).MailApp.sendEmail.mock.calls[0][0]).toMatchObject({
    to: "current@example.test",
  });
  expect(lookup).toHaveBeenCalledWith('https://identitytoolkit.googleapis.com/v1/projects/bazaarsignal/accounts:lookup', {
    method:'post', contentType:'application/json', muteHttpExceptions:true, payload:JSON.stringify({localId:['alice']}),
    headers:{Authorization:'Bearer offline-test-token','x-goog-user-project':'bazaarsignal'},
  });
  runPortfolioNotifications(now);
  expect((globalThis as any).MailApp.sendEmail).toHaveBeenCalledTimes(1);
});
it('retains safe failure stages and retries the same crossing until the provider accepts once', () => {
  portfolioNotificationRequest(identity, request(), now);
  seed('users/alice/portfolioPreferences/main', {emailEnabled:true});
  workerSample(100, now - 2000);
  runPortfolioNotifications(now);
  workerSample(115, now - 1000);
  const send = (globalThis as any).MailApp.sendEmail;
  const mail = () => {
    const {state} = JSON.parse(storage.docs.get('portfolioDelivery/alice').fields.json.stringValue);
    expect(state.mail).toHaveLength(1);
    return state.mail[0];
  };
  lookup.mockReturnValueOnce(serviceDisabled);
  runPortfolioNotifications(now);
  const event = mail();
  expect(event).toMatchObject({status:'queued',attempts:1,error:'Firebase recipient lookup failed (HTTP 403, SERVICE_DISABLED).'});
  expect(send).not.toHaveBeenCalled();

  vi.setSystemTime(event.nextAttempt);
  send.mockImplementationOnce(() => { throw Error('Service invoked too many times: email, private@example.test'); });
  runPortfolioNotifications(Date.now());
  expect(mail()).toMatchObject({id:event.id,status:'queued',attempts:2,error:'MailApp.sendEmail failed (QUOTA_EXCEEDED).'});

  vi.setSystemTime(mail().nextAttempt);
  runPortfolioNotifications(Date.now());
  runPortfolioNotifications(Date.now());
  expect(mail()).toMatchObject({id:event.id,status:'sent',attempts:3,error:null,sentAt:Date.now()});
  expect(send).toHaveBeenCalledTimes(2);
});
it.each(["preference", "holding", "portfolio", "identity"])(
  "rechecks %s eligibility before sending a quota-deferred crossing",
  (boundary) => {
    portfolioNotificationRequest(identity, request(), now);
    seed("users/alice/portfolioPreferences/main", { emailEnabled: true });
    workerSample(100, now - 2000);
    runPortfolioNotifications(now);
    storage.quota = 0;
    workerSample(115, now - 1000);
    runPortfolioNotifications(now);
    const ledger = JSON.parse(
      storage.docs.get("portfolioDelivery/alice").fields.json.stringValue,
    );
    expect(ledger.state.mail).toHaveLength(1);
    expect((globalThis as any).MailApp.sendEmail).not.toHaveBeenCalled();
    if (boundary === "preference")
      seed("users/alice/portfolioPreferences/main", { emailEnabled: false });
    if (boundary === "holding")
      seed(`users/alice/portfolios/${pid}/holdings/${hid}`, {
        ...h,
        deleted: true,
        revision: 2,
      });
    if (boundary === "portfolio")
      seed(`users/alice/portfolios/${pid}`, {
        ...p,
        deleted: true,
        revision: 2,
      });
    if (boundary === "identity") storage.accountEnabled = false;
    storage.quota = 100;
    vi.setSystemTime(now + 3600001);
    runPortfolioNotifications(now + 3600001);
    expect((globalThis as any).MailApp.sendEmail).not.toHaveBeenCalled();
  },
);
it("accepts the full holding ID bounds and rejects arbitrary document paths", () => {
  expect(notificationKey(pid, `bz_${"A".repeat(100)}`)).toHaveLength(
    pid.length + 105,
  );
  expect(() => notificationKey(pid, "bz_../other")).toThrow("Invalid");
  expect(() => notificationKey(pid, "unknown")).toThrow("Invalid");
});
it("binds settings to the verified UID and holding and uses compare-and-swap revisions", () => {
  expect(() =>
    portfolioNotificationRequest(
      { uid: "bob", email: "bob@example.test" },
      request(),
      now,
    ),
  ).toThrow("Invalid");
  const saved = portfolioNotificationRequest(
    identity,
    {
      ...request(),
      uid: "bob",
      recipient: "attacker@example.test",
      price: 99999,
    },
    now,
  );
  expect(saved).toMatchObject({
    enabled: true,
    baseline: "acquisition",
    capturedPrice: null,
    revision: 1,
  });
  expect(storage.admissions).toBe(1);
  expect(JSON.stringify(storage.commits)).not.toMatch(/attacker|99999/);
  expect(() => portfolioNotificationRequest(identity, request(), now)).toThrow(
    "changed elsewhere",
  );
  const paused = portfolioNotificationRequest(
    identity,
    request("pause", 1),
    now + 1,
  );
  expect(paused.enabled).toBe(false);
  expect(
    portfolioNotificationRequest(identity, request("resume", 2), now + 2)
      .enabled,
  ).toBe(true);
  expect(
    portfolioNotificationRequest(identity, request("delete", 3), now + 3),
  ).toMatchObject({ deleted: true, enabled: false });
});
it("captures only a valid fresh server sample and never trusts browser prices or fixtures", () => {
  const item = normalizeBazaar(
    "BOOSTER_COOKIE",
    {
      sell_summary: [{ pricePerUnit: 100, amount: 100, orders: 1 }],
      buy_summary: [{ pricePerUnit: 120, amount: 100, orders: 1 }],
    },
    now - 1000,
    now - 1000,
  );
  const input = { baseline: "sample", up: 10, down: null };
  for (const prices of [
    { bazaar: [], listings: [] },
    { bazaar: [item], listings: [], fixture: true },
    {
      bazaar: [{ ...item, upstreamAt: now - 600000, observedAt: now - 600000 }],
      listings: [],
    },
  ])
    expect(() =>
      portfolioNotificationRequest(
        identity,
        request("save", 0, input),
        now,
        () => prices,
      ),
    ).toThrow("fresh valid");
  const captured = portfolioNotificationRequest(
    identity,
    request("save", 0, input),
    now,
    () => ({ bazaar: [item], listings: [] }),
  );
  expect(captured).toMatchObject({
    source: "bazaar-ask-v1",
    capturedPrice: 120,
    capturedAt: now - 1000,
  });
  portfolioNotificationRequest(identity, request("pause", 1), now + 1);
  const newer = {
    ...item,
    asks: [{ pricePerUnit: 150, amount: 100, orders: 1 }],
  };
  const resumed = portfolioNotificationRequest(
    identity,
    request("resume", 2),
    now + 2,
    () => ({ bazaar: [newer], listings: [] }),
  );
  expect(resumed.capturedPrice).toBe(120);
});
it("preserves an existing bid alert on resume and evaluates its original side", () => {
  const saved = portfolioNotificationRequest(identity, request(), now);
  seed(path, { ...saved, source: "bazaar-bid-v1", baseline: "sample",
    capturedPrice: 100, capturedAt: now - 3000 });
  seed("users/alice/portfolioPreferences/main", { emailEnabled: true });
  portfolioNotificationRequest(identity, request("pause", 1), now + 1);
  workerSample(110, now - 2000); // bid 100, ask 110
  const resumed = portfolioNotificationRequest(identity, request("resume", 2), now + 2);
  expect(resumed).toMatchObject({ source: "bazaar-bid-v1", capturedPrice: 100 });
  runPortfolioNotifications(now + 2);
  workerSample(115, now - 1000); // only ask crossed 10%; bid is 105
  runPortfolioNotifications(now + 3);
  expect((globalThis as any).MailApp.sendEmail).not.toHaveBeenCalled();
  workerSample(125, now); // bid now crosses 10%
  runPortfolioNotifications(now + 4);
  expect((globalThis as any).MailApp.sendEmail).toHaveBeenCalledTimes(1);
  const edited = portfolioNotificationRequest(identity, request("save", 3), now + 5);
  expect(edited.source).toBe("bazaar-ask-v1");
});
it("rejects deleted parents, invalid schema, baseline changes without a new revision and exhausted allowance", () => {
  seed(`users/alice/portfolios/${pid}`, { ...p, deleted: true });
  expect(() => portfolioNotificationRequest(identity, request(), now)).toThrow(
    "deleted",
  );
  seed(`users/alice/portfolios/${pid}`, p);
  expect(() =>
    portfolioNotificationRequest(
      identity,
      request("save", 0, { baseline: "acquisition", up: NaN, down: 10 }),
      now,
    ),
  ).toThrow();
  storage.admissions = 40;
  expect(() => portfolioNotificationRequest(identity, request(), now)).toThrow(
    "capacity",
  );
  expect(storage.docs.has(path)).toBe(false);
});
it("enforces combined legacy and portfolio active/stored limits without new mail on configuration", () => {
  storage.legacy.alerts = Array.from({ length: 20 }, () => ({
    workflow: { paused: false, stage: "watching_sell" },
  })) as any;
  expect(() => portfolioNotificationRequest(identity, request(), now)).toThrow(
    "20 active",
  );
  storage.legacy.alerts = Array.from({ length: 100 }, () => ({
    workflow: { paused: true, stage: "completed" },
  })) as any;
  expect(() => portfolioNotificationRequest(identity, request(), now)).toThrow(
    "100 stored",
  );
  storage.legacy.alerts = [];
  portfolioNotificationRequest(identity, request(), now);
  expect(
    JSON.parse(
      storage.docs.get("portfolioDelivery/alice").fields.json.stringValue,
    ).state.mail,
  ).toEqual([]);
  expect(decodeFields(storage.docs.get(path).fields).enabled).toBe(true);
});
function seedSubscribers(count: number) {
  const notification = portfolioNotificationRequest(identity, request(), now);
  storage.docs.delete('portfolioSubscribers/alice');
  const users = Array.from({length:count}, (_, i) => `user${String(i).padStart(3,'0')}`);
  for (const uid of users) {
    seed(`portfolioSubscribers/${uid}`, {active:true});
    seed(`users/${uid}/portfolios/${pid}`, p);
    seed(`users/${uid}/portfolios/${pid}/holdings/${hid}`, h);
    seed(`users/${uid}/portfolioPreferences/main`, {emailEnabled:true});
    seed(`users/${uid}/portfolioNotifications/${notification.id}`, notification);
  }
  return {users, notification};
}
it.each([1,5,6,11])('evaluates all %i subscribers in every quarter-hour pass with actual cursor semantics', count => {
  const {users, notification} = seedSubscribers(count);
  seed('portfolioSubscribers/inactive', {active:false});
  storage.properties.set('PORTFOLIO_CURSOR', users[Math.floor(count/2)]);
  for (let slot = 0; slot < 4; slot++) {
    const at = now + slot * 900000; vi.setSystemTime(at); workerSample(100, at - 1000);
    expect(runPortfolioNotifications(at)).toEqual({processed:count,failed:0,complete:true});
    for (const uid of users) {
      const ledger = JSON.parse(storage.docs.get(`portfolioDelivery/${uid}`).fields.json.stringValue);
      expect(ledger.crossings[notification.id].lastSample).toBe(at - 1000);
    }
  }
  expect(storage.docs.has('portfolioDelivery/inactive')).toBe(false);
  expect(storage.priceReads).toBe(4); // One shared bundle per pass, including 11 accounts.
  expect((globalThis as any).MailApp.sendEmail).not.toHaveBeenCalled();
});
it('reports a failed account while continuing through subsequent pages, then recovers next pass', () => {
  const {users} = seedSubscribers(11); workerSample(100, now - 1000);
  const failedQuery = `/users/${users[2]}/portfolioNotifications?pageSize=101`;
  storage.queryFailures.add(failedQuery);
  expect(runPortfolioNotifications(now)).toEqual({processed:10,failed:1,complete:true});
  storage.queryFailures.clear();
  expect(runPortfolioNotifications(now)).toEqual({processed:11,failed:0,complete:true});
});
it('retains the last attempted cursor on timeout and resumes at the next subscriber', () => {
  const {users} = seedSubscribers(6); workerSample(100, now - 1000);
  storage.onCommit = () => vi.setSystemTime(now + 41000);
  expect(runPortfolioNotifications(now)).toEqual({processed:1,failed:0,complete:false});
  expect(storage.properties.get('PORTFOLIO_CURSOR')).toBe(users[0]);
  storage.onCommit = undefined; storage.reads = [];
  vi.setSystemTime(now + 900000); workerSample(100, Date.now() - 1000);
  expect(runPortfolioNotifications(Date.now())).toEqual({processed:6,failed:0,complete:true});
  expect(storage.reads.find(path => path.startsWith('portfolioDelivery/'))).toBe(`portfolioDelivery/${users[1]}`);
});
it('marks the final alert inactive and cleans up existing empty subscribers', () => {
  portfolioNotificationRequest(identity, request(), now);
  portfolioNotificationRequest(identity, request('pause',1), now);
  expect(decodeFields(storage.docs.get('portfolioSubscribers/alice').fields).active).toBe(false);
  seed('portfolioSubscribers/old-empty', {active:true});
  expect(runPortfolioNotifications(now)).toEqual({processed:1,failed:0,complete:true});
  expect(decodeFields(storage.docs.get('portfolioSubscribers/old-empty').fields).active).toBe(false);
  expect(runPortfolioNotifications(now)).toEqual({processed:0,failed:0,complete:true});
});
it('keeps a subscriber active when an alert is re-enabled during cleanup', () => {
  portfolioNotificationRequest(identity, request(), now);
  portfolioNotificationRequest(identity, request('pause',1), now);
  seed('portfolioSubscribers/alice', {active:true}); // Existing stale subscriber.
  storage.onCommit = () => {
    storage.onCommit = undefined;
    portfolioNotificationRequest(identity, request('resume',2), now);
  };
  expect(runPortfolioNotifications(now)).toEqual({processed:1,failed:0,complete:true});
  expect(decodeFields(storage.docs.get('portfolioSubscribers/alice').fields).active).toBe(true);
  workerSample(100, now - 1000);
  expect(runPortfolioNotifications(now)).toEqual({processed:1,failed:0,complete:true});
  expect((globalThis as any).MailApp.sendEmail).not.toHaveBeenCalled();
});
it.each([100,101])('bounds a large subscriber sweep at 100 accounts and reports completion accurately (%i total)', count => {
  const {users} = seedSubscribers(count); workerSample(100, now - 1000);
  expect(runPortfolioNotifications(now)).toEqual({processed:100,failed:0,complete:count===100});
  if (count===101) {
    expect(storage.properties.get('PORTFOLIO_CURSOR')).toBe(users[99]);
    storage.reads=[];
    expect(runPortfolioNotifications(now)).toEqual({processed:100,failed:0,complete:false});
    expect(storage.reads.find(path=>path.startsWith('portfolioDelivery/'))).toBe(`portfolioDelivery/${users[100]}`);
  }
});
