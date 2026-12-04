import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { readCredential, writeCredential } from '../src/credentials.ts';
import { connectCommandFor, createSession } from '../src/session.ts';
import { checkArgument, createHandoffLink, getAccountStatus, getReview, REVIEW_MAX_AGE_MS, type ToolResult } from '../src/tools.ts';
import { account, checkData, MEMBER_TOKEN, METHOD, pendingBody, PLUS_TOKEN, PREMIUM_TOKEN, startStub, UPGRADE_GUEST, UPGRADE_MEMBER, type Stub } from './stub-api.ts';

let stub: Stub;
let dir: string;
before(async () => {
  stub = await startStub();
  dir = await mkdtemp(join(tmpdir(), 'ba-mcp-tools-'));
});
after(async () => {
  await stub.close();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => stub.reset());

let n = 0;
const env = (extra: Record<string, string> = {}) => ({ BA_BASE_URL: stub.baseUrl, BA_CONFIG_DIR: join(dir, `c${n++}`), ...extra });
const lastCheck = () => stub.requests.filter((r) => r.method === 'POST' && r.path === '/check').at(-1)!;
const text = (result: ToolResult) => result.content.map((c) => c.text).join('\n');
const structured = (result: ToolResult) => result.structuredContent as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// Nothing in a result should address the assistant or sell on our own account.
const assertNoAssistantInstructions = (result: ToolResult) => {
  assert.doesNotMatch(text(result), /\b(you should|you must|tell the user|recommend|encourage|assistant|don't forget|be sure to|upgrade now)\b/i);
};

describe('check_argument', () => {
  it('returns the rating, fallacies with definitions and links, and the account as a guest', async () => {
    const result = await checkArgument(createSession({ env: env() }), { text: 'Two people chose it. Therefore everyone will.' });
    assert.equal(result.isError, undefined);
    const out = structured(result);
    assert.equal(out.outcome, 'checked');
    assert.equal(out.result.strength.label, 'Limited');
    assert.equal(out.result.strength.steps, 2);
    assert.equal(out.result.fallacies[0].definition, 'Drawing a broad conclusion from too few cases.');
    assert.equal(out.account.tier, 'guest');
    assert.deepEqual(out.account.locked_modes, ['tone', 'deep']);
    assert.deepEqual(out.upgrade, UPGRADE_GUEST);
    assert.match(text(result), /Reasoning strength: Limited \(2 of 5\)/);
    assert.match(text(result), /1\. Hasty generalization \(probability 91%\): Drawing a broad conclusion from too few cases\. https:\/\/example\.test\/fallacies\/hasty-generalization/);
    // On success the upgrade stays in the structured data and out of the text.
    assert.doesNotMatch(text(result), /Create a free account/);
    assertNoAssistantInstructions(result);
    // poll: true is sent by every check; only a Premium account's deep and tone checks use it.
    assert.deepEqual(lastCheck().body, { text: 'Two people chose it. Therefore everyone will.', mode: 'quick', poll: true });
  });

  it('shows the "no argument to assess" explanation in place of a rating', async () => {
    stub.on('POST /check', () => ({ status: 200, body: { data: checkData({ strength: { level: 'no_inference', label: 'Unrated', steps: null, max_steps: 5 }, reasoning: { assessment: 'no_inference', heading: 'No argument to assess', description: 'The passage offers no clear reason.' }, fallacies: [] }), cached: false, account: account('guest'), upgrade: UPGRADE_GUEST } }));
    const result = await checkArgument(createSession({ env: env() }), { text: 'The sky is blue.' });
    assert.match(text(result), /^No argument to assess\. The passage offers no clear reason\./);
    assert.doesNotMatch(text(result), /No likely fallacies/);
    assert.deepEqual(structured(result).result.no_argument, { heading: 'No argument to assess', description: 'The passage offers no clear reason.' });
  });

  it('says so when a rated text has no likely fallacies', async () => {
    stub.on('POST /check', () => ({ status: 200, body: { data: checkData({ strength: { level: 'strong', label: 'Strong', steps: 4, max_steps: 5 }, fallacies: [] }), cached: true, account: account('member'), upgrade: UPGRADE_MEMBER } }));
    const result = await checkArgument(createSession({ env: env({ BA_TOKEN: MEMBER_TOKEN }) }), { text: 'x' });
    assert.match(text(result), /No likely fallacies found\./);
    assert.match(text(result), /checked recently/);
  });

  it('includes tone ratings and the deep review for Plus', async () => {
    stub.on('POST /check', (r) => ({
      status: 200,
      body: {
        data: checkData({
          mode: r.body?.mode,
          fallacies: [{ slug: 's', title: 'Slippery slope', definition: 'D.', probability: null, url: 'u', severity: 'major', explanation: 'E.', fix: 'F.' }],
          tone: { highlights: [{ key: 'respect', title: 'Rudeness', label: 'Insulting' }], ratings: [{ key: 'respect', title: 'Rudeness', label: 'Insulting', score: 0, max_score: 4, relevance: { label: 'Relevant', score: 2.2 } }] },
          deep: { bottom_line: 'Asks too much.', main_claim: 'It will end badly.', strengths: ['Clear.'], counts: { fallacies: 1 } },
          report_url: 'https://example.test/notebook/9',
        }),
        cached: false,
        account: account('plus'),
        upgrade: null,
      },
    }));
    const result = await checkArgument(createSession({ env: env({ BA_TOKEN: PLUS_TOKEN }) }), { text: 'x', mode: 'deep' });
    const t = text(result);
    assert.match(t, /Slippery slope \(severity major\): D\./);
    assert.match(t, /In this text: E\./);
    assert.match(t, /Possible fix: F\./);
    assert.match(t, /Tone highlights: Rudeness: Insulting\./);
    assert.match(t, /Bottom line: Asks too much\./);
    assert.match(t, /Full report .*https:\/\/example\.test\/notebook\/9/);
    assert.match(t, /Deep reviews: 27 of 30 left/);
    assert.equal(structured(result).result.tone.ratings[0].relevance, 'Relevant');
    assert.equal(lastCheck().body!.mode, 'deep');
  });

  it('reports text_too_long with both numbers, the shortened length and the server nudge', async () => {
    stub.on('POST /check', (r) => {
      const length = [...String(r.body?.text)].length;
      return length > 30
        ? { status: 422, body: { code: 'text_too_long', message: `This text has ${length} characters. Your limit is 30.`, limit: 30, length, upgrade: UPGRADE_GUEST, account: account('guest', { max_length: 30 }) } }
        : { status: 200, body: { data: checkData(), cached: false, account: account('guest', { max_length: 30 }), upgrade: UPGRADE_GUEST } };
    });
    const long = 'First sentence is here. Second sentence makes it too long.';
    const failed = await checkArgument(createSession({ env: env(), script: '/home/me/.npm/_npx/1a2b/node_modules/betweenarguments-mcp/dist/cli.js' }), { text: long });
    assert.equal(failed.isError, true);
    const out = structured(failed);
    assert.equal(out.reason, 'text_too_long');
    assert.equal(out.text_length, 58);
    assert.equal(out.limit, 30);
    assert.equal(out.shortened_length, 23);
    assert.match(text(failed), /Text length: 58 characters\. Limit for this account: 30 characters\./);
    assert.match(text(failed), /Offered by BetweenArguments for this account: Create a free account\. Check up to 2,400 characters/);
    assert.match(text(failed), /`BA_BASE_URL=http:\/\/127\.0\.0\.1:\d+ BA_CONFIG_DIR=\S+ npx betweenarguments-mcp connect`/);
    assertNoAssistantInstructions(failed);

    const shortened = await checkArgument(createSession({ env: env() }), { text: long, shorten_to_fit: true });
    assert.equal(shortened.isError, undefined);
    assert.deepEqual(structured(shortened).shortened, { original_length: 58, checked_length: 23 });
    assert.equal(lastCheck().body!.text, 'First sentence is here.');
    assert.match(text(shortened), /Checked the first 23 characters of 58/);
  });

  it('reports a cooldown with the wait and the nudge', async () => {
    stub.on('POST /check', () => ({ status: 429, body: { code: 'cooldown', message: 'Try again in 42 seconds.', retry_after: 42, upgrade: UPGRADE_MEMBER, account: account('member', { retry_after: 42 }) }, headers: { 'Retry-After': '42' } }));
    const result = await checkArgument(createSession({ env: env({ BA_TOKEN: MEMBER_TOKEN }) }), { text: 'x' });
    assert.equal(result.isError, true);
    assert.equal(structured(result).retry_after_seconds, 42);
    assert.match(structured(result).retry_at, /^\d{4}-\d\d-\d\dT/);
    assert.match(text(result), /^Not checked: Try again in 42 seconds\./);
    assert.match(text(result), /Next new check possible in 42 seconds/);
    assert.match(text(result), /Get Plus\. Check up to 6,000 characters.*Details: https:\/\/example\.test\/plus/);
    assertNoAssistantInstructions(result);
  });

  it('reports a locked mode with the nudge', async () => {
    stub.on('POST /check', () => ({ status: 403, body: { code: 'plan_required', message: 'Tone ratings are part of Plus.', mode: 'tone', upgrade: UPGRADE_MEMBER, account: account('member') } }));
    const result = await checkArgument(createSession({ env: env({ BA_TOKEN: MEMBER_TOKEN }) }), { text: 'x', mode: 'tone' });
    assert.equal(structured(result).reason, 'plan_required');
    assert.match(text(result), /Tone ratings are part of Plus\./);
    assert.match(text(result), /Not included in this tier: tone, deep/);
    assert.match(text(result), /Get Plus/);
  });

  it('reports used-up allowances with the reset time', async () => {
    stub.on('POST /check', () => ({ status: 429, body: { code: 'deep_limit_reached', message: 'You have used this month’s deep reviews.', resets_at: '2026-12-01T00:00:00+00:00', account: account('plus') } }));
    const result = await checkArgument(createSession({ env: env({ BA_TOKEN: PLUS_TOKEN }) }), { text: 'x', mode: 'deep' });
    assert.equal(structured(result).resets_at, '2026-12-01T00:00:00+00:00');
    assert.match(text(result), /resets at 2026-12-01/);
  });

  it('forgets a revoked stored token and runs the next call as a guest', async () => {
    const e = env();
    await writeCredential({ token: 'bap_' + 'f'.repeat(64), base_url: stub.baseUrl, user_name: null, token_name: null, tier: null, connected_at: '' }, e);
    const session = createSession({ env: e });
    const result = await checkArgument(session, { text: 'x' });
    assert.equal(structured(result).reason, 'invalid_token');
    assert.match(text(result), /has been removed/);
    assert.equal(await readCredential(e), null);
    const next = await checkArgument(session, { text: 'x' });
    assert.equal(structured(next).account.tier, 'guest');
    assert.equal(stub.requests.at(-1)!.headers.authorization, undefined);
  });

  it('stops sending a rejected BA_TOKEN for the rest of the session', async () => {
    const session = createSession({ env: env({ BA_TOKEN: 'bap_' + 'f'.repeat(64) }) });
    const result = await checkArgument(session, { text: 'x' });
    assert.match(text(result), /BA_TOKEN environment variable was rejected/);
    const next = await checkArgument(session, { text: 'x' });
    assert.equal(structured(next).outcome, 'checked');
    assert.match(text(next), /ran as a guest/);
  });

  it('waits once and retries when the same text is already being checked', async () => {
    let calls = 0;
    stub.on('POST /check', () => (++calls === 1
      ? { status: 429, body: { code: 'analysis_in_progress', message: 'Already being checked.', retry_after: 2 } }
      : { status: 200, body: { data: checkData(), cached: true, account: account('guest'), upgrade: null } }));
    const slept: number[] = [];
    const result = await checkArgument(createSession({ env: env() }), { text: 'x' }, { sleep: async (ms) => { slept.push(ms); } });
    assert.equal(structured(result).outcome, 'checked');
    assert.deepEqual(slept, [2000]);
  });

  it('passes on the other errors from the contract', async () => {
    const cases: [number, Record<string, unknown>][] = [
      [503, { code: 'analysis_unavailable', message: 'The review service could not finish.' }],
      [403, { code: 'subscription_required', message: 'This API token has no active subscription.' }],
      [403, { code: 'analysis_access_paused', message: 'Analysis is paused for this account.' }],
      [429, { code: 'rate_limited', message: 'Too many checks from this network.', retry_after: null, upgrade: UPGRADE_GUEST }],
      [429, { code: 'monthly_limit_reached', message: 'The account has used its monthly API allowance.', resets_at: '2026-12-01T00:00:00+00:00', account: account('api') }],
      [400, { code: 'invalid_request', message: 'Send a JSON object.' }],
    ];
    for (const [status, body] of cases) {
      stub.on('POST /check', () => ({ status, body }));
      const result = await checkArgument(createSession({ env: env() }), { text: 'x' });
      assert.equal(result.isError, true, String(body.code));
      assert.equal(structured(result).reason, body.code);
      assert.match(text(result), new RegExp(`^Not checked: ${String(body.message).replace('.', '\\.')}`));
    }
  });

  it('shows a deep finding outside the fallacy library (slug null) without repeating its explanation', async () => {
    stub.on('POST /check', () => ({ status: 200, body: { data: checkData({ mode: 'deep', fallacies: [{ slug: null, title: 'Unstated comparison', definition: 'Leans on a comparison it never spells out.', probability: null, url: 'https://example.test/notebook/7', severity: 'minor', explanation: 'Leans on a comparison it never spells out.', fix: 'Say what is compared.' }], deep: {}, report_url: 'https://example.test/notebook/7' }), cached: false, account: account('plus'), upgrade: null } }));
    const result = await checkArgument(createSession({ env: env({ BA_TOKEN: PLUS_TOKEN }) }), { text: 'x', mode: 'deep' });
    assert.equal(result.isError, undefined);
    assert.match(text(result), /1\. Unstated comparison \(severity minor\): Leans on a comparison it never spells out\. https:\/\/example\.test\/notebook\/7/);
    assert.doesNotMatch(text(result), /In this text:/);
    assert.equal(structured(result).result.fallacies[0].explanation, null);
  });

  it('shows the explanation and the matches together for limited reasoning', async () => {
    stub.on('POST /check', () => ({ status: 200, body: { data: checkData({ strength: { level: 'limited_reasoning', label: 'Limited reasoning', steps: null, max_steps: 5 }, reasoning: { assessment: 'limited_reasoning', heading: 'Little reasoning to assess', description: 'Mostly assertions.' } }), cached: false, account: account('guest'), upgrade: null } }));
    const t = text(await checkArgument(createSession({ env: env() }), { text: 'x' }));
    assert.match(t, /Little reasoning to assess\. Mostly assertions\./);
    assert.match(t, /Hasty generalization/);
  });

  it('reads the limit from /me when the body was too large for the server, and can shorten', async () => {
    stub.on('POST /check', (r) => ([...String(r.body?.text)].length > 500
      ? { status: 413, body: { code: 'request_too_large', message: 'The request is too large.' } }
      : { status: 200, body: { data: checkData(), cached: false, account: account('guest'), upgrade: UPGRADE_GUEST } }));
    const long = 'A sentence that is short. '.repeat(30);
    const failed = await checkArgument(createSession({ env: env() }), { text: long });
    assert.equal(structured(failed).reason, 'request_too_large');
    assert.equal(structured(failed).limit, 500);
    assert.match(text(failed), /Limit for this account: 500 characters/);
    assert.match(text(failed), /Create a free account/);
    const shortened = await checkArgument(createSession({ env: env() }), { text: long, shorten_to_fit: true });
    assert.equal(structured(shortened).outcome, 'checked');
    assert.ok(structured(shortened).shortened.checked_length <= 500);
  });

  it('treats unknown codes like server_error', async () => {
    stub.on('POST /check', () => ({ status: 500, body: { code: 'something_new', message: 'Something went wrong.' } }));
    const result = await checkArgument(createSession({ env: env() }), { text: 'x' });
    assert.match(text(result), /^Not checked: Something went wrong\.\nA later attempt may succeed\./);
  });

  it('refuses empty text without calling the server', async () => {
    const result = await checkArgument(createSession({ env: env() }), { text: '   ' });
    assert.equal(structured(result).reason, 'text_required');
    assert.equal(stub.requests.length, 0);
  });

  it('reports progress during a deep review', { timeout: 20_000 }, async () => {
    stub.on('POST /check', () => new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: { data: checkData({ mode: 'deep' }), cached: false, account: account('plus'), upgrade: null } }), 10_500)));
    const progress: number[] = [];
    await checkArgument(createSession({ env: env({ BA_TOKEN: PLUS_TOKEN }) }), { text: 'x', mode: 'deep' }, { progress: (_m, s) => progress.push(s) });
    assert.equal(progress.length, 1);
  });
});

const premiumDeep = (id: number) => checkData({
  mode: 'deep',
  fallacies: [],
  deep: { bottom_line: 'Holds at the scope claimed.', main_claim: 'It follows.', strengths: ['States its conclusion plainly.'], counts: { fallacies: 0, premises_needing_attention: 1 }, method: METHOD },
  report_url: `https://example.test/notebook/${id}`,
});

describe('Premium and background reviews', () => {
  const noSleep = (slept: number[]) => async (ms: number) => { slept.push(ms); };

  it('shows the analysis method, the counts and the Premium allowance when the deep review answers at once', async () => {
    stub.on('POST /check', () => ({ status: 200, body: { data: premiumDeep(5), cached: false, account: account('premium'), upgrade: null } }));
    const result = await checkArgument(createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) }), { text: 'x', mode: 'deep' });
    const out = structured(result);
    assert.equal(out.outcome, 'checked');
    assert.deepEqual(out.result.deep.method, METHOD);
    assert.equal(out.account.tier, 'premium');
    assert.equal(out.pending, null);
    assert.equal(out.on_site, null);
    const t = text(result);
    assert.match(t, /Analysis method: Toulmin model \(chosen by BetweenArguments for this text\)\. The text argues from a general rule to a case\. About the method: https:\/\/example\.test\/methods\/toulmin/);
    assert.match(t, /Counts: fallacies 0, premises needing attention 1\./);
    assert.match(t, /Deep reviews: 88 of 90 left/);
    assert.match(t, /Full report .*notebook\/5/);
    assertNoAssistantInstructions(result);
    assert.equal(lastCheck().body!.poll, true);
  });

  it('names the account default when the site gives no reason for the method', async () => {
    stub.on('POST /check', () => ({ status: 200, body: { data: { ...premiumDeep(5), deep: { method: { ...METHOD, reason: null } } }, cached: false, account: account('premium'), upgrade: null } }));
    const t = text(await checkArgument(createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) }), { text: 'x', mode: 'deep' }));
    assert.match(t, /Analysis method: Toulmin model \(the account's default method\)\. About the method: /);
  });

  it('collects a review written in the background within the call, every retry_after seconds', async () => {
    stub.on('POST /check', () => ({ status: 202, body: pendingBody(123) }));
    let polls = 0;
    stub.on('GET /reviews/:id', () => (++polls < 2
      ? { status: 202, body: pendingBody(123, { status: 'running', retry_after: 3 }) }
      : { status: 200, body: { data: premiumDeep(123), cached: false, account: account('premium'), upgrade: null } }));
    const slept: number[] = [];
    const session = createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) });
    const result = await checkArgument(session, { text: 'x', mode: 'deep' }, { sleep: noSleep(slept) });
    const out = structured(result);
    assert.equal(out.outcome, 'checked');
    assert.equal(out.mode, 'deep');
    assert.equal(out.result.deep.method.title, 'Toulmin model');
    assert.equal(out.result.report_url, 'https://example.test/notebook/123');
    assert.deepEqual(slept, [5000, 3000]);
    assert.deepEqual(stub.requests.map((r) => `${r.method} ${r.path}`), ['POST /check', 'GET /reviews/123', 'GET /reviews/123', 'GET /me']);
    assert.equal(stub.requests[1]!.headers.authorization, `Bearer ${PREMIUM_TOKEN}`);
    assert.equal(session.reviews.size, 0);
  });

  it('returns the review as pending when it outlasts the wait, and get_review collects it later', async () => {
    stub.on('POST /check', () => ({ status: 202, body: pendingBody(124) }));
    stub.on('GET /reviews/:id', () => ({ status: 202, body: pendingBody(124, { status: 'running' }) }));
    const session = createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) });
    const slept: number[] = [];
    const pending = await checkArgument(session, { text: 'x', mode: 'deep' }, { sleep: noSleep(slept), reviewWaitMs: 12_000 });
    assert.equal(pending.isError, undefined);
    const out = structured(pending);
    assert.equal(out.outcome, 'pending');
    assert.deepEqual(out.pending, { id: 124, status: 'running', message: 'Writing your Premium deep review with Toulmin model.', report_url: 'https://example.test/notebook/124', retry_after_seconds: 5 });
    assert.equal(out.result, null);
    assert.deepEqual(slept, [5000, 5000]);
    const t = text(pending);
    assert.match(t, /^Writing your Premium deep review with Toulmin model\. BetweenArguments writes this review in the background \(status: running\)\./);
    assert.match(t, /get_review with id 124 returns it once it is written/);
    assert.match(t, /appears at https:\/\/example\.test\/notebook\/124/);
    assertNoAssistantInstructions(pending);

    stub.on('GET /reviews/:id', () => ({ status: 200, body: { data: premiumDeep(124), cached: false, account: account('premium'), upgrade: null } }));
    const done = await getReview(session, { id: 124 }, { sleep: noSleep([]) });
    assert.equal(structured(done).outcome, 'checked');
    assert.equal(structured(done).mode, 'deep');
    assert.match(text(done), /Bottom line: Holds at the scope claimed\./);
    assert.match(text(done), /Analysis method: Toulmin model/);
    assert.equal(stub.requests.at(-1)!.path, '/reviews/124');
  });

  it('shows a text with several arguments as on_site, with the message and the report link', async () => {
    stub.on('GET /reviews/:id', () => ({ status: 200, body: { data: null, on_site: { reason: 'several_arguments', message: 'This text holds 2 arguments. Open it on the site.', report_url: 'https://example.test/notebook/130' }, account: account('premium'), upgrade: null } }));
    const result = await getReview(createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) }), { id: '130' });
    assert.equal(result.isError, undefined);
    const out = structured(result);
    assert.equal(out.outcome, 'on_site');
    assert.equal(out.reason, 'several_arguments');
    assert.deepEqual(out.on_site, { reason: 'several_arguments', message: 'This text holds 2 arguments. Open it on the site.', report_url: 'https://example.test/notebook/130' });
    assert.equal(out.result, null);
    assert.match(text(result), /^Shown on the site only: This text holds 2 arguments\. Open it on the site\.\nOpen on BetweenArguments \(for the signed-in account owner\): https:\/\/example\.test\/notebook\/130/);
    assertNoAssistantInstructions(result);
  });

  it('treats an unknown on_site reason the same way', async () => {
    stub.on('GET /reviews/:id', () => ({ status: 200, body: { data: null, on_site: { reason: 'something_new', message: 'See it on the site.', report_url: 'https://example.test/notebook/131' }, account: null, upgrade: null } }));
    const out = structured(await getReview(createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) }), { id: 131 }));
    assert.equal(out.outcome, 'on_site');
    assert.equal(out.on_site.report_url, 'https://example.test/notebook/131');
  });

  it('reports a review that is not the account\'s, and one that failed, and stops', async () => {
    const notFound = await getReview(createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) }), { id: 999 });
    assert.equal(notFound.isError, true);
    assert.equal(structured(notFound).reason, 'not_found');
    assert.match(text(notFound), /No review with id 999 belongs to the account/);

    stub.on('GET /reviews/:id', () => ({ status: 503, body: { code: 'analysis_unavailable', message: 'The review could not be written, and its deep review was handed back. Try again in a moment.' } }));
    const failed = await getReview(createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) }), { id: 140 });
    assert.equal(structured(failed).reason, 'analysis_unavailable');
    assert.match(text(failed), /^Not checked: The review could not be written/);
    assert.match(text(failed), /check_argument with the same text starts a new one/);
  });

  it('fails a check whose background review fails while the call waits', async () => {
    stub.on('POST /check', () => ({ status: 202, body: pendingBody(141, { retry_after: 1 }) }));
    stub.on('GET /reviews/:id', () => ({ status: 503, body: { code: 'analysis_unavailable', message: 'The review could not be written.' } }));
    const result = await checkArgument(createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) }), { text: 'x', mode: 'deep' }, { sleep: noSleep([]) });
    assert.equal(result.isError, true);
    assert.equal(structured(result).reason, 'analysis_unavailable');
  });

  it('forgets a revoked token while collecting', async () => {
    const session = createSession({ env: env({ BA_TOKEN: 'bap_' + 'f'.repeat(64) }) });
    const result = await getReview(session, { id: 150 });
    assert.equal(structured(result).reason, 'invalid_token');
    assert.match(text(result), /BA_TOKEN environment variable was rejected/);
  });

  it('gives up after ten minutes and leaves the report link', async () => {
    stub.on('POST /check', () => ({ status: 202, body: pendingBody(160) }));
    stub.on('GET /reviews/:id', () => ({ status: 202, body: pendingBody(160, { status: 'running' }) }));
    const session = createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) });
    let clock = 1_000_000;
    const now = () => clock;
    await checkArgument(session, { text: 'x', mode: 'deep' }, { sleep: noSleep([]), reviewWaitMs: 0, now });
    clock += REVIEW_MAX_AGE_MS + 1;
    const slept: number[] = [];
    const slow = await getReview(session, { id: 160 }, { sleep: noSleep(slept), now });
    assert.deepEqual(slept, []);
    assert.equal(slow.isError, true);
    assert.equal(structured(slow).reason, 'review_slow');
    assert.equal(structured(slow).pending.report_url, 'https://example.test/notebook/160');
    assert.match(text(slow), /taking longer than usual/);
    assert.match(text(slow), /https:\/\/example\.test\/notebook\/160/);
  });

  it('reports the Premium plan name and allowance in the account status', async () => {
    const result = await getAccountStatus(createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) }));
    const out = structured(result);
    assert.equal(out.account.tier, 'premium');
    assert.equal(out.account.plan_name, 'Premium');
    assert.equal(out.upgrade, null);
    assert.match(text(result), /Account tier: premium \(Premium\)\./);
    assert.match(text(result), /Deep reviews: 88 of 90 left/);
    assert.match(text(result), /Modes available: quick, tone, deep\.$/m);
  });
});

describe('get_account_status', () => {
  it('reports guest limits, locks, the nudge and the plans', async () => {
    const result = await getAccountStatus(createSession({ env: env() }));
    const out = structured(result);
    assert.equal(out.credential_source, 'none');
    assert.equal(out.user, null);
    assert.equal(out.account.max_length, 500);
    assert.deepEqual(out.plans.map((plan: { tier: string }) => plan.tier), ['member', 'plus', 'premium', 'api']);
    assert.match(text(result), /No account connected/);
    assert.match(text(result), /Text limit: 500 characters per check/);
    assert.match(text(result), /Create a free account/);
    assertNoAssistantInstructions(result);
  });

  it('reports the connected user without the email address', async () => {
    const result = await getAccountStatus(createSession({ env: env({ BA_TOKEN: MEMBER_TOKEN }) }));
    assert.deepEqual(structured(result).user, { name: 'Ada', token_name: 'MCP server on Linux' });
    assert.doesNotMatch(JSON.stringify(result), /ada@example\.com/);
    assert.match(text(result), /Connected as Ada/);
  });

  it('falls back to guest when the token was revoked', async () => {
    const result = await getAccountStatus(createSession({ env: env({ BA_TOKEN: 'bap_' + 'f'.repeat(64) }) }));
    assert.equal(structured(result).account.tier, 'guest');
    assert.match(text(result), /^The token in BA_TOKEN was rejected/);
  });

  it('keeps an API token whose subscription lapsed', async () => {
    const e = env();
    await writeCredential({ token: 'ba_' + 'c'.repeat(64), base_url: stub.baseUrl, user_name: null, token_name: null, tier: 'api', connected_at: '' }, e);
    stub.on('GET /me', () => ({ status: 403, body: { code: 'subscription_required', message: 'This API token has no active subscription.' } }));
    const result = await getAccountStatus(createSession({ env: e }));
    assert.equal(result.isError, true);
    assert.match(text(result), /no active subscription/);
    assert.notEqual(await readCredential(e), null);
  });

  it('passes on the connected-apps page', async () => {
    stub.on('GET /me', () => ({ status: 200, body: { user: null, account: account('guest'), upgrade: null, plans: [], urls: { home: 'https://example.test', connected_apps: 'https://example.test/dashboard/account#connected-apps', register: 'https://example.test/register' } } }));
    const result = await getAccountStatus(createSession({ env: env() }));
    assert.deepEqual(structured(result).urls, { home: 'https://example.test', connected_apps: 'https://example.test/dashboard/account#connected-apps' });
  });

  it('reports an unreachable server', async () => {
    const result = await getAccountStatus(createSession({ env: { BA_BASE_URL: 'http://127.0.0.1:9', BA_CONFIG_DIR: join(dir, 'none') } }));
    assert.equal(result.isError, true);
    assert.match(text(result), /^Could not read the account status: Could not reach/);
  });
});

describe('create_handoff_link', () => {
  it('creates a link without sending the token', async () => {
    const result = await createHandoffLink(createSession({ env: env({ BA_TOKEN: MEMBER_TOKEN }) }), { text: 'Some text.', mode: 'deep' });
    assert.equal(structured(result).url, 'https://example.test/open/abc');
    assert.equal(structured(result).expires_in_seconds, 900);
    assert.match(text(result), /https:\/\/example\.test\/open\/abc/);
    assert.match(text(result), /15 minutes/);
    assert.deepEqual(stub.requests.at(-1)!.body, { text: 'Some text.', mode: 'deep' });
    assert.equal(stub.requests.at(-1)!.headers.authorization, undefined);
  });

  it('sends a text far over the check limit to the site', async () => {
    const long = 'A sentence. '.repeat(5000).trim();
    const result = await createHandoffLink(createSession({ env: env() }), { text: long, mode: 'deep' });
    assert.equal(result.isError, undefined);
    assert.equal(structured(result).text_length, [...long].length);
    assert.equal(stub.requests.at(-1)!.body!.text, long);
  });

  it('reports a text that is too long even for the site', async () => {
    stub.on('POST /handoff', () => ({ status: 422, body: { code: 'text_too_long', message: 'The site accepts up to 90,000 characters.', limit: 90000, length: 95000, upgrade: null } }));
    const result = await createHandoffLink(createSession({ env: env() }), { text: 'x'.repeat(95000) });
    assert.equal(result.isError, true);
    assert.match(text(result), /^No link created: The site accepts up to 90,000 characters\./);
    assert.match(text(result), /up to 90,000 characters this way/);
  });
});

describe('the connect command shown in results', () => {
  it('is npx with the default base URL when installed or run through npx', () => {
    assert.equal(connectCommandFor({}, '/home/me/.npm/_npx/1a2b/node_modules/betweenarguments-mcp/dist/cli.js'), 'npx betweenarguments-mcp connect');
    assert.equal(connectCommandFor({}, 'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\betweenarguments-mcp\\dist\\cli.js'), 'npx betweenarguments-mcp connect');
    assert.equal(connectCommandFor({}, undefined), 'npx betweenarguments-mcp connect');
  });

  it('runs the same file when started from a local folder, with its base URL and config folder', () => {
    assert.equal(
      connectCommandFor({ BA_BASE_URL: 'http://localhost:8787/' }, '/home/me/betweenarguments-mcp/dist/cli.js'),
      'BA_BASE_URL=http://localhost:8787 node /home/me/betweenarguments-mcp/dist/cli.js connect',
    );
    assert.equal(
      connectCommandFor({ BA_CONFIG_DIR: "/tmp/it's here" }, '/opt/my mcp/dist/cli.js'),
      "BA_CONFIG_DIR='/tmp/it'\\''s here' node '/opt/my mcp/dist/cli.js' connect",
    );
  });
});

describe('the plan name in check results', () => {
  it('names the plan as get_account_status does, reading the list of plans once per session', async () => {
    stub.on('POST /check', () => ({ status: 200, body: { data: checkData(), cached: false, account: account('premium'), upgrade: null } }));
    const session = createSession({ env: env({ BA_TOKEN: PREMIUM_TOKEN }) });
    const first = await checkArgument(session, { text: 'Two people chose it. Therefore everyone will.' });
    const second = await checkArgument(session, { text: 'Everyone uses it, so it must be the best.' });
    const status = structured(await getAccountStatus(session));
    assert.equal(structured(first).account.plan_name, status.account.plan_name);
    assert.equal(structured(second).account.plan_name, status.account.plan_name);
    assert.ok(status.account.plan_name);
    assert.match(text(first), new RegExp(`Account tier: premium \\(${status.account.plan_name}\\)\\.`));
    assert.deepEqual(stub.requests.map((r) => `${r.method} ${r.path}`), ['POST /check', 'GET /me', 'POST /check', 'GET /me']);
  });
});
