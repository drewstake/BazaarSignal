import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { applicationDefault, initializeApp, getApps } from "firebase-admin/app";
import { trialGoogleStore } from "../../collector/trial-google";
import { createTrialRuntime } from "../../collector/trial-runtime";
import { stopTrialInfrastructure } from "../../collector/trial-shutdown";
import { createLiveRuntime } from "../../collector/allowance-live";
import { retiredMarketRoute } from '../../collector/routes';
import { getAuth } from "firebase-admin/auth";
import { cachedDashboard, measureDashboard, usageHandler } from "../../collector/usage-dashboard";
import { getFirestore, FieldPath } from 'firebase-admin/firestore';
import { readPortfolioDemand } from '../../collector/portfolio-demand';
import { PORTFOLIO_COLLECTION_ENABLED } from '../../shared/companion/portfolio-policy';
import { MARKET_COLLECTION_SCHEDULE } from '../../shared/market-schedule';
import { PAID_COLLECTION_SCHEDULE } from '../../shared/paid-pilot';
import { continuousMarket } from '../../shared/continuous-market';
import type { Holding } from '../../shared/companion/portfolio';
import type { TrialSession } from '../../collector/trial';
import { pausedMarketResponse } from '../../collector/paused-response';
import { createMeasurementRuntime, verifyMeasurementContainment } from '../../collector/measurement';
import { createPaidRuntime } from '../../collector/paid-budget';
import { googleBillingFeed } from '../../collector/paid-billing';
import { CloudPriceHistory, HISTORY_JOB, isHistoryJob } from '../../collector/cloud-price-history';

// Source implementation only: the deployment guard still requires verified
// preflight. Missing release deadlines or ledger always stop optional work.
const project = process.env.GCLOUD_PROJECT ?? "bazaarsignal-510305";
process.env.COLLECTOR_ALLOWED_ORIGINS ??= "https://bazaarsignal.web.app";
if (!getApps().length) initializeApp();
const credential = applicationDefault();
const token = async () => (await credential.getAccessToken()).access_token;
const ownerApp = initializeApp({ credential, projectId: 'bazaarsignal' }, 'usage-owner');
const usageStore = trialGoogleStore({ project, bucket: `${project}-market-cache`, token });
const ownerUsage = usageHandler({
  verify: idToken => getAuth(ownerApp).verifyIdToken(idToken, true),
  dashboard: cachedDashboard(usageStore, () => measureDashboard({ store: usageStore, token })),
});
const live = process.env.MARKET_OPERATING_MODE === "free-tier";
const continuous = continuousMarket(process.env.MARKET_OPERATING_MODE);
const paid = continuous || process.env.MARKET_OPERATING_MODE === 'paid-budget';
const paidRuntime = createPaidRuntime({
  continuous,
  ledgerWriteIntervalMs: 1000,
  billingFeed: googleBillingFeed(token),
  expiresAt: Date.parse(process.env.MARKET_LIVE_END ?? ''),
  store: session => trialGoogleStore({project,bucket:`${project}-market-cache`,token,inlineSmallSnapshots:true,recordTrends:continuous,
    report: data => console.info(JSON.stringify(data))},session),
  shutdown: () => stopTrialInfrastructure({project,token,additionalJobs:[HISTORY_JOB]}),
  history: {
    capture: (session, collector) => new CloudPriceHistory({project, token, publishFlipAverages:continuous, recoverCloses:continuous,
      npcPriceChanges: () => collector.npcPriceChanges()},session).capture(Date.now,session.network()),
    recover: (session, collector, day, at) => new CloudPriceHistory({project, token, publishFlipAverages:true, recoverCloses:true,
      npcPriceChanges: () => collector.npcPriceChanges()},session).recover(day, at),
    flipAverages: (session, at) => new CloudPriceHistory({project,token},session).flipAverages(at),
    item: (session,item) => new CloudPriceHistory({project,token},session).item(item,Date.now(),continuous ? null : Date.parse(process.env.MARKET_LIVE_END ?? '')),
  },
  report: data => console.info(JSON.stringify(data)),
});
const measurement = process.env.MARKET_OPERATING_MODE === 'measurement';
const measurementRuntime = createMeasurementRuntime({
  store: (session, onAttempt) => trialGoogleStore({ project, bucket: `${project}-market-cache`, token,
    inlineSmallSnapshots: true, onAttempt }, session),
  verifyContained: () => verifyMeasurementContainment(project, token),
  report: receipt => console.info(JSON.stringify(receipt)),
});
const portfolioDemand=(session:TrialSession)=>readPortfolioDemand({
  reserveReads:async count=>{await session.extend({firestoreReads:count});session.take({firestoreReads:count});},
  page:async(cursor,limit)=>{
    let query=getFirestore(ownerApp).collectionGroup('holdings').orderBy(FieldPath.documentId()).limit(limit);
    if(cursor)query=query.startAfter(getFirestore(ownerApp).doc(cursor));
    const page=await query.get();return {rows:page.docs.map(d=>({path:d.ref.path,holding:d.data() as Holding})),next:page.size===limit?page.docs[page.docs.length-1].ref.path:null};
  },
  portfolio:async path=>{const p=await getFirestore(ownerApp).doc(path).get();return p.exists?{deleted:p.data()?.deleted!==false}:null;},
});
const runtime = live ? createLiveRuntime({
  id: process.env.MARKET_LIVE_ID ?? "",
  expiresAt: Date.parse(process.env.MARKET_LIVE_END ?? ""),
  store: session => trialGoogleStore({ project, bucket: `${project}-market-cache`, token, inlineSmallSnapshots: true }, session),
  collectionProfile: 'bazaar-inline',
  shutdown: () => stopTrialInfrastructure({ project, token }),
  report: measurement => console.info(JSON.stringify(measurement)),
  portfolioDemand,
  requireCapacity: true,
  verifyPresence: idToken => getAuth(ownerApp).verifyIdToken(idToken,true),
}) : createTrialRuntime({
  trialId: process.env.MARKET_TRIAL_ID ?? "",
  startsAt: Date.parse(process.env.MARKET_TRIAL_START ?? ""),
  expiresAt: Date.parse(process.env.MARKET_TRIAL_END ?? ""),
  store: (session, onAttempt) =>
    trialGoogleStore(
      { project, bucket: `${project}-market-cache`, token, onAttempt },
      session,
    ),
  shutdown: () => stopTrialInfrastructure({ project, token }),
  report: (measurement) => console.info(JSON.stringify(measurement)),
  portfolioDemand,
});
export const marketApi = onRequest(
  {
    region: "us-central1",
    memory: "1GiB",
    cpu: 1,
    minInstances: 0,
    maxInstances: 1,
    concurrency: 2,
    timeoutSeconds: live || paid ? 15 : 30,
    invoker: "private",
    serviceAccount: `market-reader@${project}.iam.gserviceaccount.com`,
  },
  async (req, res) => {
    // Retired clients get a terminal response before allowance/storage admission.
    if (retiredMarketRoute(new URL(req.url,'http://localhost').pathname)) {
      res.setHeader('Cache-Control','public, max-age=3600');
      if(req.headers.origin==='https://bazaarsignal.web.app')res.setHeader('Access-Control-Allow-Origin',req.headers.origin);
      res.status(410).json({error:'Discovery and seller lookups have retired. Reload BazaarSignal to open Portfolios.'});return;
    }
    // The paused release cannot mutate its stopped ledger or invoke shutdown
    // controls just because an old client calls it. Owner reports use the
    // existing authenticated published-report route in Apps Script.
    if (paid) { await paidRuntime.handle(req,res); return; }
    if (pausedMarketResponse(PORTFOLIO_COLLECTION_ENABLED, res)) return;
    // Route before market admission: dashboard reads can never collect, reserve market work or pause it.
    if (new URL(req.url, 'http://localhost').pathname.startsWith('/api/owner/')) {
      if (new URL(req.url, 'http://localhost').pathname === '/api/owner/usage') { await ownerUsage(req, res); return; }
      res.setHeader('Cache-Control', 'no-store'); res.status(404).json({error:'Not found.'}); return;
    }
    await runtime.handle(req, res);
  },
);
export const refreshMarket = onSchedule(
  {
    schedule: continuous ? MARKET_COLLECTION_SCHEDULE : paid ? PAID_COLLECTION_SCHEDULE : live ? MARKET_COLLECTION_SCHEDULE : "* * * * *",
    timeZone: "Etc/UTC",
    region: "us-central1",
    memory: "1GiB",
    cpu: 1,
    minInstances: 0,
    maxInstances: 1,
    concurrency: 1,
    timeoutSeconds: live || paid || measurement ? 90 : 180,
    retryCount: 0,
    serviceAccount: `market-collector@${project}.iam.gserviceaccount.com`,
  },
  async event => {
    // Explicit one-shot operator grant. Scheduled events cannot match this
    // identity, and the ordinary collection gate/owner stop remain untouched.
    if (measurement) { await measurementRuntime.collect(event.jobName ?? ''); return; }
    if (paid) {
      if (isHistoryJob(event.jobName, project)) await paidRuntime.collectDaily();
      else await paidRuntime.collect(`${event.jobName}:${event.scheduleTime}`);
      return;
    }
    // Gate before all private scans, allowance I/O and upstream collection.
    if(!PORTFOLIO_COLLECTION_ENABLED){console.info('Portfolio collection remains paused.');return;}
    await runtime.collect(`${event.jobName}:${event.scheduleTime}`);
  },
);
