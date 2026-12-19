import { test, expect, type Page } from '@playwright/test';
import { normalizeBazaar } from '../../shared/companion/bazaar';

async function createHolding(page: Page, id: string) {
  await page.goto('/#view=portfolios');
  await page.evaluate(async id => {
    const { auth } = await import('/src/data.ts');
    const { GoogleAuthProvider, signInWithCredential } = await import('/node_modules/.vite/deps/firebase_auth.js');
    if (!auth.emulatorConfig) throw Error('Emulator required');
    await signInWithCredential(auth, GoogleAuthProvider.credential(JSON.stringify({ sub: id,
      email: `${id}@example.test`, email_verified: true, iss: 'https://accounts.google.com', aud: 'demo-client',
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })));
  }, id);
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.getByRole('button', { name: 'Create portfolio', exact: true }).click();
  const portfolio = page.getByRole('form', { name: 'Create portfolio' });
  await portfolio.getByLabel('Portfolio name').fill('Interrupted price recovery');
  await portfolio.getByRole('button', { name: 'Save portfolio' }).click();
  await expect(portfolio).toHaveCount(0);
  await page.getByRole('button', { name: 'Add holding', exact: true }).click();
  const holding = page.getByRole('form', { name: 'Add holding' });
  await holding.getByRole('combobox', { name: 'Search', exact: true }).fill('SUMMONING_EYE');
  await holding.getByRole('option', { name: /\(SUMMONING_EYE\)$/ }).click();
  await holding.getByLabel('Quantity owned', { exact: true }).fill('2785');
  await holding.getByLabel(/ · coins$/).fill('1368000');
  await holding.getByRole('button', { name: 'Save holding', exact: true }).click();
  await expect(holding).toHaveCount(0);
}

test('an order alert stays with its price across refresh and can be removed when the price disappears', async ({page}, info) => {
  const now = Date.parse('2026-10-27T13:05:00Z');
  const usage = {mode:'normal', pollMs:900000, trialId:'paid-202610', expiresAt:Date.parse('2026-11-01T07:00:00Z')};
  await page.clock.install({time:now});
  await page.route('https://**', route => route.abort());
  let watches: any[] = [];
  await page.route('https://script.google.com/**', route => {
    const r = route.request().postDataJSON();
    expect(r.action).toBe('order-watch');
    if (r.operation === 'save') {
      expect(r).toMatchObject({itemId:'SUMMONING_EYE',side:'buy',price:20431,quantity:215040,email:true,revision:0});
      watches = [{itemId:r.itemId, side:r.side, price:r.price, quantity:r.quantity,
        email:true, revision:1, sampledAt:now, clearedAt:null}];
    } else if (r.operation === 'delete') watches = [];
    return route.fulfill({json:{ok:true, data:{watches,emailEnabled:false}}});
  });
  let calls = 0;
  await page.route('**/api/companion/**', route => {
    const level = {pricePerUnit:20431,amount:215040,orders:3};
    const stamp = now + calls * 900000;
    const bids = [
      [level],
      [{...level,pricePerUnit:20432}, {...level,amount:71680,orders:1}],
      [{...level,pricePerUnit:20430}],
    ][calls++];
    return route.fulfill({json:{bazaar:[normalizeBazaar('SUMMONING_EYE',{
      sell_summary:bids,buy_summary:[{...level,pricePerUnit:21000}],
    },stamp,stamp)],listings:[],usage}});
  });
  await createHolding(page, `order-${info.project.name}-${Date.now()}`);
  await page.getByRole('link',{name:'Summoning Eye',exact:true}).click();
  await page.getByRole('button',{name:'Mark buy order at 20,431 coins'}).click();
  const editor = page.getByRole('dialog');
  const email = editor.getByRole('checkbox');
  await expect(email).not.toBeChecked();
  await email.check();
  await editor.getByText('Mark as mine').click();
  await expect(page.getByRole('link',{name:'Turn on email delivery in Settings'})).toBeVisible();
  const mine = page.getByRole('table',{name:'Buy orders'}).locator('.is-mine');
  await expect(mine).toContainText('215,040');
  await page.clock.fastForward(13*60000);
  await expect(mine).toContainText('71,680');
  await page.clock.fastForward(15*60000);
  await expect(mine).toHaveCount(0);
  await page.getByRole('button',{name:/Buy 215,040 @ 20,431.*Level gone/}).click();
  await editor.getByText('Unmark').click();
  await expect(page.getByRole('region',{name:'My orders'})).toHaveCount(0);
  expect(calls).toBe(3);
});

test('selects three ticket prices, adjusts a shared level and saves all alerts together', async ({page}, info) => {
  const now = Date.parse('2026-10-27T13:05:00Z');
  const usage = {mode:'normal', pollMs:900000, trialId:'paid-202610', expiresAt:Date.parse('2026-11-01T07:00:00Z')};
  await page.clock.install({time:now});
  await page.route('https://**', route => route.abort());
  const bids = [
    {pricePerUnit:20431.9, amount:71443, orders:1},
    {pricePerUnit:20431.8, amount:71680, orders:1},
    {pricePerUnit:20431.7, amount:71680, orders:2},
  ];
  const expected = bids.map((b, i) => ({
    side:'buy', price:b.pricePerUnit, quantity:i === 2 ? 35000 : b.amount, revision:0,
  }));
  let watches: any[] = [];
  const mutations: any[] = [];
  await page.route('https://script.google.com/**', route => {
    const r = route.request().postDataJSON();
    if (r.operation !== 'list') {
      mutations.push(r);
      watches = expected.map((level, i) => ({
        ...level, itemId:'JACOBS_TICKET', revision:i+1, email:true, sampledAt:now, clearedAt:null,
      }));
    }
    return route.fulfill({json:{ok:true, data:{watches,emailEnabled:true}}});
  });
  let refresh = false;
  await page.route('**/api/companion/**', route => {
    const asks = [22469.7, 22469.8, 22469.9].map(pricePerUnit => ({pricePerUnit,amount:65,orders:1}));
    const stamp = refresh ? now + 750000 : now;
    return route.fulfill({json:{
      bazaar:[normalizeBazaar('JACOBS_TICKET', {
        sell_summary:bids, buy_summary:refresh ? asks.slice(1) : asks,
      }, stamp, stamp)],listings:[],usage,
    }});
  });
  await createHolding(page, `batch-${info.project.name}-${Date.now()}`);
  await page.goto('/#view=item&item=JACOBS_TICKET');
  const start = page.getByRole('button',{name:'Select orders'});
  await start.click();
  const review = page.getByRole('button',{name:'Review orders'});
  await expect(review).toBeDisabled();
  const buy = page.getByRole('table',{name:'Buy orders'});
  await buy.getByRole('checkbox',{name:'Select buy order at 20,431.9 coins'}).check();
  await buy.getByText('20,431.8').click();
  await buy.getByText('20,431.7').click();
  await expect(buy.locator('.is-picked')).toHaveCount(3);
  await expect(page.getByText('3 selected')).toBeVisible();
  await page.locator('.bazaar-search-book').screenshot({path:`.local/select-batch-${info.project.name}.png`});
  await review.click();
  const editor = page.getByRole('dialog',{name:'Review orders'});
  await expect(editor).toContainText('214,803 items');
  await expect(editor).toContainText('71,680 in 2 orders');
  await editor.getByRole('button',{name:'Back'}).click();
  await expect(buy.locator('.is-picked')).toHaveCount(3);
  await review.click();
  const quantity = editor.getByLabel('Your quantity for buy order at 20,431.7 coins');
  const save = editor.getByRole('button',{name:'Mark 3 orders'});
  await quantity.fill('71,681');
  await expect(save).toBeDisabled();
  await quantity.fill('17,500 * 2');
  await expect(editor).toContainText('178,123 items');
  const email = editor.getByRole('checkbox');
  await expect(email).not.toBeChecked();
  await email.check();
  expect(mutations).toHaveLength(0);
  expect(await editor.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await editor.screenshot({path:`.local/review-batch-${info.project.name}.png`});
  await save.click();
  await expect(buy.locator('.is-mine')).toHaveCount(3);
  await expect(page.getByRole('region',{name:'My orders'})).toContainText('Buy 35,000 @ 20,431.7');
  expect(mutations).toMatchObject([{
    action:'order-watch',operation:'save-many',itemId:'JACOBS_TICKET',email:true,levels:expected,
  }]);
  await start.click();
  await expect(buy.getByRole('checkbox')).toHaveCount(0);
  await page.getByRole('checkbox',{name:'Select sell offer at 22,469.7 coins'}).check();
  await page.getByRole('checkbox',{name:'Select sell offer at 22,469.8 coins'}).check();
  refresh = true;
  await page.clock.fastForward(13*60000);
  const removeMissing = page.getByRole('button',{name:'Remove missing prices'});
  await expect(removeMissing).toBeVisible();
  await expect(review).toBeDisabled();
  await removeMissing.click();
  await expect(page.getByRole('checkbox',{name:'Select sell offer at 22,469.8 coins'})).toBeChecked();
  await expect(page.getByRole('checkbox',{name:'Select sell offer at 22,469.9 coins'})).not.toBeChecked();
  await expect(review).toBeEnabled();
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  await expect(start).toBeVisible();
  expect(mutations).toHaveLength(1);
});

for (const failure of ['hidden', 'network', 'timeout'] as const) {
  test(`portfolio recovers from ${failure} without reloading`, async ({ page }, info) => {
    const now = Date.parse('2026-10-27T13:05:00Z');
    const usage = { mode: 'normal', pollMs: 900_000, trialId: 'paid-202610', expiresAt: Date.parse('2026-11-01T07:00:00Z') };
    let requests = 0;
    await page.clock.install({ time: now });
    await page.route('https://**', route => route.abort());
    await page.route('**/api/companion/**', route => {
      requests++;
      if (requests === 1) return failure === 'network' ? route.abort('failed') : undefined;
      return route.fulfill({ json: { bazaar: [normalizeBazaar('SUMMONING_EYE', {
        buy_summary: [{ pricePerUnit: 1276421.7, amount: 4000, orders: 2 }],
        sell_summary: [{ pricePerUnit: 1229940.9, amount: 4000, orders: 2 }],
      }, now, now)], listings: [], usage } });
    });
    await createHolding(page, `auto-${failure}-${info.project.name}-${Date.now()}`);
    await expect.poll(() => requests).toBe(1);
    const region = page.getByRole('region', { name: 'Portfolio value', exact: true });
    await expect(region).toContainText('Incomplete prices');
    if (failure === 'hidden') {
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.clock.fastForward(5000);
      expect(requests).toBe(1);
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    } else {
      if (failure === 'timeout') {
        await page.clock.fastForward(20_000);
        await page.getByText('Market data unavailable · Holdings are editable').click();
        await expect(page.getByText('Prices are taking too long to load. Retrying automatically.')).toBeVisible();
      } else {
        await expect(page.getByText('Market data unavailable · Holdings are editable')).toBeVisible();
      }
      await page.clock.fastForward(59_000); expect(requests).toBe(1);
      await page.clock.fastForward(1000);
    }
    await expect(page.getByRole('rowgroup', { name: 'Summoning Eye holding' })).toContainText('1,276,421.7');
    await expect(region).toContainText('3,554,834,434.5');
    await expect(region).not.toContainText('Incomplete prices');
    await expect(page.getByText('Market data unavailable · Holdings are editable')).toHaveCount(0);
    expect(requests).toBe(2);
    await page.screenshot({ path: `.local/portfolio-auto-${failure}-${info.project.name}.png`, fullPage: true });
  });
}

test('portfolio values recover after a temporary 503 and refresh at the next quarter-hour window', async ({ page }, info) => {
  const now = Date.parse('2026-10-20T23:05:00Z');
  const usage = { mode: 'normal', pollMs: 900_000, trialId: 'paid-202610', expiresAt: Date.parse('2026-11-01T07:00:00Z') };
  let requests = 0;
  await page.clock.install({ time: now });
  await page.route('https://**', route => route.abort());
  await page.route('**/api/companion/**', route => {
    requests++;
    return requests === 1
      ? route.fulfill({ status: 503, json: { error: 'Price service is temporarily busy. Retry after one minute.',
        usage: { ...usage, mode: 'slow', retryAt: now + 60_000 } } })
      : route.fulfill({ json: { bazaar: [normalizeBazaar('SUMMONING_EYE', {
        buy_summary: [{ pricePerUnit: requests >= 3 ? 1500000 : 1488264.5, amount: 4000, orders: 2 }],
        sell_summary: [{ pricePerUnit: 1456704.9, amount: 4000, orders: 2 }],
      }, now, now)], listings: [], usage } });
  });
  await page.goto('/#view=portfolios');
  await page.evaluate(async id => {
    const { auth } = await import('/src/data.ts');
    const { GoogleAuthProvider, signInWithCredential } = await import('/node_modules/.vite/deps/firebase_auth.js');
    if (!auth.emulatorConfig) throw Error('Emulator required');
    await signInWithCredential(auth, GoogleAuthProvider.credential(JSON.stringify({ sub: id,
      email: `${id}@example.test`, email_verified: true, iss: 'https://accounts.google.com', aud: 'demo-client',
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 })));
  }, `retry-${info.project.name}-${Date.now()}`);
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.getByRole('button', { name: 'Create portfolio', exact: true }).click();
  const portfolio = page.getByRole('form', { name: 'Create portfolio' });
  await portfolio.getByLabel('Portfolio name').fill('Automatic recovery');
  await portfolio.getByRole('button', { name: 'Save portfolio' }).click();
  await expect(portfolio).toHaveCount(0);
  await page.getByRole('button', { name: 'Add holding', exact: true }).click();
  const holding = page.getByRole('form', { name: 'Add holding' });
  await holding.getByRole('combobox', { name: 'Search', exact: true }).fill('SUMMONING_EYE');
  await holding.getByRole('option', { name: /\(SUMMONING_EYE\)$/ }).click();
  await holding.getByLabel('Quantity owned', { exact: true }).fill('2785');
  await holding.getByLabel(/ · coins$/).fill('1368000');
  await holding.getByRole('button', { name: 'Save holding', exact: true }).click();
  await expect(holding).toHaveCount(0);
  await expect(page.getByText('Market data unavailable · Holdings are editable')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Portfolio value', exact: true })).toContainText('Incomplete prices');
  await page.clock.fastForward(60_000);
  await expect(page.getByRole('rowgroup', { name: 'Summoning Eye holding' })).toContainText('1,488,264.5');
  await expect(page.getByRole('rowgroup', { name: 'Summoning Eye holding' })).toContainText('4,144,816,632.5');
  await expect(page.getByText('Market data unavailable · Holdings are editable')).toHaveCount(0);
  expect(requests).toBe(2);
  await page.clock.fastForward(10 * 60_000);
  expect(requests).toBe(2);
  await page.clock.fastForward(60_000);
  await expect(page.getByRole('rowgroup', { name: 'Summoning Eye holding' })).toContainText('1,500,000');
  expect(requests).toBe(3);
  await page.screenshot({ path: `.local/quarter-hour-refresh-${info.project.name}.png`, fullPage: true });
});
