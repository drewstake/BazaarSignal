// Inspect by default. Only create missing project-specific resources. Never
// overwrite existing notification routes or modify unrelated alert policies.
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
const project = 'bazaarsignal-510305';
const apply = process.argv[2] === '--apply';
if (process.argv.length > 3 || ![undefined, '--inspect', '--apply'].includes(process.argv[2]))
  throw Error('Expected --inspect or --apply');
const auth = createRequire(import.meta.url)('firebase-tools/lib/auth');
const owner = auth.getAllAccounts().find(a => a.user.email === 'drewstake3@gmail.com');
if (!owner) throw Error('Missing project owner');
const token = (await auth.getAccessToken(owner.tokens.refresh_token, [])).access_token;
const monitoring = 'https://monitoring.googleapis.com/v3/projects/' + project + '/';
const logging = 'https://logging.googleapis.com/v2/projects/' + project + '/';
async function request(url, body) {
  const r = await fetch(url, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'x-goog-user-project':project},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json();
  if (!r.ok) throw Error('HTTP ' + r.status + ' ' + data.error?.message);
  return data;
}
async function ensure(url, key, desired, matches, verify) {
  const list = await request(url);
  if (list.nextPageToken) throw Error('Incomplete inventory for ' + key);
  const found = (list[key] ?? []).filter(matches);
  if (found.length > 1) throw Error('Duplicate resources for ' + key);
  let item = found[0];
  if (!item && apply) item = await request(url, desired);
  if (item && !verify(item)) throw Error('Inspect unexpected configuration for ' + item.name);
  console.log(item ? 'Verified ' + item.name : 'Missing ' + (desired.displayName ?? desired.name));
  return item;
}
const service = 'resource.type="cloud_run_revision" AND resource.labels.service_name="refreshmarket"';
const published = service + ' AND jsonPayload.event="paid_market" AND jsonPayload.kind="collector" AND jsonPayload.observed.bazaarSnapshotsPublished>0';
const metric = 'bazaar_snapshots_published';
await ensure(logging+'metrics', 'metrics',
  {name:metric, description:'Successful scheduled Bazaar snapshot publications', filter:published},
  x=>x.name===metric, x=>x.filter===published && !x.disabled);
const channel = await ensure(monitoring+'notificationChannels','notificationChannels',
  {displayName:'BazaarSignal owner', type:'email', enabled:true, labels:{email_address:owner.user.email}},
  x=>x.type==='email' && x.labels.email_address===owner.user.email,
  x=>x.enabled && x.verificationStatus!=='UNVERIFIED' && x.labels.email_address===owner.user.email);
const link = 'https://console.cloud.google.com/logs/query?project=' + project;
async function policy(displayName, condition, text, log = true) {
  const desired = {
    displayName, enabled:true, combiner:'OR',
    notificationChannels:[channel?.name],
    documentation:{mimeType:'text/markdown',content:text+'\n\n[Open production logs]('+link+')'},
    conditions:[{displayName,...condition}],
    alertStrategy:log ? {notificationRateLimit:{period:'1800s'},autoClose:'1800s'} : {autoClose:'3600s'},
  };
  const check = x => {
    const c = x.conditions?.[0];
    return x.enabled && x.conditions.length===1 && channel && isDeepStrictEqual(x.notificationChannels,[channel.name]) &&
      (log ? c.conditionMatchedLog?.filter===condition.conditionMatchedLog.filter &&
        x.alertStrategy?.notificationRateLimit?.period==='1800s'
        : c.conditionAbsent?.filter===condition.conditionAbsent.filter && c.conditionAbsent.duration==='2100s' &&
          c.conditionAbsent.aggregations?.[0]?.crossSeriesReducer==='REDUCE_SUM');
  };
  await ensure(monitoring+'alertPolicies','alertPolicies',desired,x=>x.displayName===displayName,check);
}
const scheduler = 'resource.type="cloud_scheduler_job" AND severity>=ERROR AND resource.labels.job_id=';
await policy('BazaarSignal • Market update failed', {conditionMatchedLog:{filter:
  '('+service+' AND (jsonPayload.event="collection_failed" OR jsonPayload.event="paid_market_stopped" OR '+
  '(jsonPayload.event="paid_market_throttled" AND jsonPayload.kind="collector") OR '+
  '(jsonPayload.event="paid_market" AND jsonPayload.kind="collector" AND NOT jsonPayload.observed.bazaarRefreshesCompleted:*))) OR ('+
  scheduler+'"firebase-schedule-refreshMarket-us-central1")'}},
  'A market update failed or did not complete. Check the next quarter-hour publication and inspect Firestore errors before intervening.');
await policy('BazaarSignal • Daily price archive failed', {conditionMatchedLog:{filter:
  '('+service+' AND (jsonPayload.event="daily_history_failed" OR jsonPayload.event="daily_recovery_failed" OR '+
  '(jsonPayload.event="paid_market_throttled" AND jsonPayload.kind="history"))) OR ('+scheduler+'"bazaar-daily-close")'}},
  'The close or a recovery attempt failed. Check daily_history_recovered and daily_history_saved. Recovery runs at 00:15, 00:45, 02:15 and 12:15 fixed EST.');
await policy('BazaarSignal • No price publication for 35 minutes', {conditionAbsent:{
  filter:'metric.type="logging.googleapis.com/user/'+metric+'" AND '+service,
  duration:'2100s', aggregations:[{alignmentPeriod:'60s',perSeriesAligner:'ALIGN_SUM',crossSeriesReducer:'REDUCE_SUM'}],
  trigger:{count:1},
}}, 'No new market snapshot has been published for 35 minutes. Verify Scheduler, the refreshmarket service, and the latest saved source timestamp.',false);
