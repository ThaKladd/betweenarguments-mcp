import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { ApiError, createApiClient, normalizeBaseUrl, runDeviceFlow } from '../src/api.ts';
import { MEMBER_TOKEN, startStub, type Stub } from './stub-api.ts';

let stub: Stub;
before(async () => { stub = await startStub(); });
after(async () => { await stub.close(); });
beforeEach(() => stub.reset());

const client = (token: string | null = null) => createApiClient({ baseUrl: stub.baseUrl, token, client: 'mcp', version: '0.1.0' });

describe('api client', () => {
  it('sends X-BA-Client on every request and Authorization only with a token', async () => {
    await client().me();
    await client(MEMBER_TOKEN).check('Because x, y.', 'quick');
    assert.equal(stub.requests[0]!.headers['x-ba-client'], 'mcp/0.1.0');
    assert.equal(stub.requests[0]!.headers.authorization, undefined);
    assert.equal(stub.requests[1]!.headers['x-ba-client'], 'mcp/0.1.0');
    assert.equal(stub.requests[1]!.headers.authorization, `Bearer ${MEMBER_TOKEN}`);
    assert.deepEqual(stub.requests[1]!.body, { text: 'Because x, y.', mode: 'quick' });
  });

  it('never sends the token to the handoff and connect endpoints', async () => {
    await client(MEMBER_TOKEN).handoff('text', 'deep');
    await client(MEMBER_TOKEN).connect('Test');
    for (const request of stub.requests) assert.equal(request.headers.authorization, undefined);
    assert.deepEqual(stub.requests[1]!.body, { client: 'mcp', device_name: 'Test' });
  });

  it('turns error bodies into ApiError with code, message, extras and retry_after', async () => {
    stub.on('POST /check', () => ({ status: 429, body: { code: 'cooldown', message: 'Try again in 42 seconds.', retry_after: 42, upgrade: { title: 'x' }, account: { tier: 'guest' } }, headers: { 'Retry-After': '42' } }));
    const error = await client().check('a', 'quick').catch((e: unknown) => e);
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 429);
    assert.equal(error.code, 'cooldown');
    assert.equal(error.message, 'Try again in 42 seconds.');
    assert.equal(error.retryAfter, 42);
    assert.equal(error.upgrade?.title, 'x');
    assert.equal(error.account?.tier, 'guest');
  });

  it('reads Retry-After from the header when the body has none', async () => {
    stub.on('POST /check', () => ({ status: 429, body: { code: 'rate_limited', message: 'Slow down.', retry_after: null, upgrade: null }, headers: { 'Retry-After': '7' } }));
    const error = (await client().check('a', 'quick').catch((e: unknown) => e)) as ApiError;
    assert.equal(error.retryAfter, 7);
  });

  it('reports unreadable answers and unreachable servers plainly', async () => {
    stub.on('GET /me', () => ({ status: 200, body: '<html>not json</html>' }));
    const bad = (await client().me().catch((e: unknown) => e)) as ApiError;
    assert.equal(bad.code, 'bad_response');
    const offline = createApiClient({ baseUrl: 'http://127.0.0.1:9', client: 'mcp', version: '0.1.0' });
    const down = (await offline.me().catch((e: unknown) => e)) as ApiError;
    assert.equal(down.code, 'network_error');
  });

  it('times out', async () => {
    stub.on('GET /me', () => new Promise((resolve) => setTimeout(() => resolve({ status: 200, body: {} }), 500)));
    const slow = createApiClient({ baseUrl: stub.baseUrl, client: 'mcp', version: '0.1.0', timeoutMs: 50 });
    const error = (await slow.me().catch((e: unknown) => e)) as ApiError;
    assert.equal(error.code, 'timeout');
  });

  it('normalizes base URLs and rejects other schemes', () => {
    assert.equal(normalizeBaseUrl(undefined), 'https://betweenarguments.com');
    assert.equal(normalizeBaseUrl(' http://localhost:8787/ '), 'http://localhost:8787');
    assert.throws(() => normalizeBaseUrl('file:///etc/passwd'));
  });
});

describe('device flow', () => {
  const noSleep = async () => {};

  it('polls until approved and handles slow_down', async () => {
    let polls = 0;
    stub.on('POST /connect/token', () => {
      polls++;
      if (polls === 1) return { status: 202, body: { status: 'pending' } };
      if (polls === 2) return { status: 429, body: { code: 'slow_down', message: 'Slow down.', retry_after: 5 } };
      return { status: 200, body: { status: 'approved', token: MEMBER_TOKEN, user: { name: 'Ada' }, account: { tier: 'member' } } };
    });
    const sleeps: number[] = [];
    let shown = '';
    const result = await runDeviceFlow({ api: client(), deviceName: 'Test', onCode: (s) => { shown = s.user_code; }, sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(shown, 'WDJB-MJHT');
    assert.deepEqual(result, { outcome: 'approved', token: MEMBER_TOKEN, user: { name: 'Ada' }, account: { tier: 'member' } });
    assert.deepEqual(sleeps, [1000, 1000, 5000]);
  });

  it('stops on access_denied and expired_code', async () => {
    stub.on('POST /connect/token', () => ({ status: 403, body: { code: 'access_denied', message: 'The connection was cancelled.' } }));
    assert.deepEqual(await runDeviceFlow({ api: client(), deviceName: 'T', onCode: () => {}, sleep: noSleep }), { outcome: 'denied', message: 'The connection was cancelled.' });
    stub.on('POST /connect/token', () => ({ status: 410, body: { code: 'expired_code', message: 'Expired.' } }));
    assert.deepEqual(await runDeviceFlow({ api: client(), deviceName: 'T', onCode: () => {}, sleep: noSleep }), { outcome: 'expired', message: 'Expired.' });
  });

  it('gives up when expires_in runs out', async () => {
    stub.on('POST /connect/token', () => ({ status: 202, body: { status: 'pending' } }));
    let clock = 0;
    const result = await runDeviceFlow({ api: client(), deviceName: 'T', onCode: () => {}, sleep: async (ms) => { clock += ms; }, now: () => clock });
    assert.equal(result.outcome, 'expired');
  });

  it('can be cancelled', async () => {
    stub.on('POST /connect/token', () => ({ status: 202, body: { status: 'pending' } }));
    const controller = new AbortController();
    const result = await runDeviceFlow({ api: client(), deviceName: 'T', onCode: () => controller.abort(), signal: controller.signal, sleep: noSleep });
    assert.deepEqual(result, { outcome: 'cancelled' });
  });
});
