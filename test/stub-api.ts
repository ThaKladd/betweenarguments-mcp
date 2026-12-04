// A small in-process stand-in for the BetweenArguments plugin API. Each test sets the answers it needs.
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface StubRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown> | null;
}

export interface StubAnswer {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export type StubHandler = (request: StubRequest) => StubAnswer | Promise<StubAnswer>;

export const MEMBER_TOKEN = 'bap_' + 'a'.repeat(64);
export const PLUS_TOKEN = 'bap_' + 'b'.repeat(64);
export const API_TOKEN = 'ba_' + 'c'.repeat(64);
export const PREMIUM_TOKEN = 'bap_' + 'd'.repeat(64);

const TIERS: Record<string, Record<string, unknown>> = {
  guest: { tier: 'guest', max_length: 500, cooldown: 300, retry_after: 0, modes: ['quick'], deep: null, api: null },
  member: { tier: 'member', max_length: 2400, cooldown: 60, retry_after: 0, modes: ['quick'], deep: null, api: null },
  plus: { tier: 'plus', max_length: 6000, cooldown: 20, retry_after: 0, modes: ['quick', 'tone', 'deep'], deep: { remaining: 27, limit: 30, resets_at: '2026-12-01T00:00:00+00:00' }, api: null },
  premium: { tier: 'premium', max_length: 6000, cooldown: 20, retry_after: 0, modes: ['quick', 'tone', 'deep'], deep: { remaining: 88, limit: 90, resets_at: '2026-12-01T00:00:00+00:00' }, api: null },
  api: { tier: 'api', max_length: 6000, cooldown: 0, retry_after: 0, modes: ['quick', 'tone'], deep: null, api: { used: 12, limit: 1000, resets_at: '2026-12-01T00:00:00+00:00' } },
};

export const account = (tier: string, extra: Record<string, unknown> = {}) => ({ ...TIERS[tier], ...extra });

export const UPGRADE_GUEST = { tier: 'member', title: 'Create a free account', message: 'Check up to 2,400 characters with a one-minute wait, and keep your reviews.', cta: 'Create free account', url: 'https://example.test/register', action: 'connect' };
export const UPGRADE_MEMBER = { tier: 'plus', title: 'Get Plus', message: 'Check up to 6,000 characters, add tone ratings and run 30 deep reviews a month.', cta: 'See Plus', url: 'https://example.test/plus', action: 'open' };

export const tierOf = (headers: IncomingHttpHeaders) => {
  const auth = headers.authorization;
  if (!auth) return 'guest';
  if (auth === `Bearer ${MEMBER_TOKEN}`) return 'member';
  if (auth === `Bearer ${PLUS_TOKEN}`) return 'plus';
  if (auth === `Bearer ${API_TOKEN}`) return 'api';
  if (auth === `Bearer ${PREMIUM_TOKEN}`) return 'premium';
  return null;
};

export const checkData = (overrides: Record<string, unknown> = {}) => ({
  mode: 'quick',
  title: null,
  strength: { level: 'limited', label: 'Limited', description: 'This rates how well the reasons support the conclusion, assuming the premises are true.', steps: 2, max_steps: 5 },
  reasoning: { assessment: 'limited_support', heading: null, description: null },
  threshold: 0.7,
  fallacies: [{ slug: 'hasty-generalization', title: 'Hasty generalization', definition: 'Drawing a broad conclusion from too few cases.', probability: 0.91, url: 'https://example.test/fallacies/hasty-generalization' }],
  tone: null,
  deep: null,
  report_url: null,
  ...overrides,
});

export const pendingBody = (id: number, overrides: Record<string, unknown> = {}) => ({
  pending: { id, status: 'queued', message: 'Writing your Premium deep review with Toulmin model.', report_url: `https://example.test/notebook/${id}`, retry_after: 5, ...overrides },
});

export const METHOD = { key: 'toulmin', title: 'Toulmin model', reason: 'The text argues from a general rule to a case.', url: 'https://example.test/methods/toulmin' };

const invalid = { status: 401, body: { code: 'invalid_token', message: 'This token is not valid. Connect the plugin again.' } };

/** Sensible defaults for every endpoint; tests replace single routes with `stub.on(...)`. */
function defaults(): Map<string, StubHandler> {
  return new Map<string, StubHandler>([
    ['GET /me', (r) => {
      const tier = tierOf(r.headers);
      if (!tier) return invalid;
      return {
        status: 200,
        body: {
          user: tier === 'guest' ? null : { name: 'Ada', email: 'ada@example.com', token_name: 'MCP server on Linux' },
          account: account(tier),
          upgrade: tier === 'guest' ? UPGRADE_GUEST : tier === 'member' ? UPGRADE_MEMBER : null,
          plans: [
            { tier: 'member', name: 'Free account', price: 'Free', max_length: 2400, cooldown: 60, modes: ['quick'], features: ['Check up to 2,400 characters'], url: 'https://example.test/register' },
            { tier: 'plus', name: 'Plus', price: '$3.99 a month', max_length: 6000, cooldown: 20, modes: ['quick', 'tone', 'deep'], features: ['Tone ratings'], url: 'https://example.test/plus' },
            { tier: 'premium', name: 'Premium', price: '$9.99 a month', max_length: 6000, cooldown: 20, modes: ['quick', 'tone', 'deep'], features: ['90 deep reviews a month'], url: 'https://example.test/plus' },
            { tier: 'api', name: 'API access', price: '$9.99 a month', max_length: 6000, cooldown: 0, modes: ['quick', 'tone'], features: ['1,000 checks a month'], url: 'https://example.test/api' },
          ],
          urls: { home: 'https://example.test' },
        },
      };
    }],
    ['POST /check', (r) => {
      const tier = tierOf(r.headers);
      if (!tier) return invalid;
      const mode = (r.body?.mode as string) ?? 'quick';
      return {
        status: 200,
        body: {
          data: checkData({ mode, report_url: tier === 'member' || tier === 'plus' || tier === 'premium' ? 'https://example.test/notebook/1' : null }),
          cached: false,
          account: account(tier, { retry_after: account(tier).cooldown }),
          upgrade: tier === 'guest' ? UPGRADE_GUEST : tier === 'member' ? UPGRADE_MEMBER : null,
        },
      };
    }],
    ['GET /reviews/:id', (r) => (tierOf(r.headers) ? { status: 404, body: { code: 'not_found', message: 'No such endpoint.' } } : invalid)],
    ['POST /handoff', () => ({ status: 200, body: { url: 'https://example.test/open/abc', expires_in: 900 } })],
    ['POST /connect', (r) => ({ status: 200, body: { device_code: 'd'.repeat(64), user_code: 'WDJB-MJHT', verification_url: 'https://example.test/connect?code=WDJB-MJHT', expires_in: 600, interval: 1, echo: r.body } })],
    ['POST /connect/token', () => ({ status: 200, body: { status: 'approved', token: MEMBER_TOKEN, user: { name: 'Ada', email: 'ada@example.com', token_name: 'MCP server on Linux' }, account: account('member') } })],
    ['DELETE /token', (r) => (['member', 'plus', 'premium'].includes(tierOf(r.headers) ?? '') ? { status: 204 } : invalid)],
  ]);
}

export interface Stub {
  baseUrl: string;
  requests: StubRequest[];
  on(route: string, handler: StubHandler): void;
  reset(): void;
  close(): Promise<void>;
}

export async function startStub(): Promise<Stub> {
  let routes = defaults();
  const requests: StubRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const path = (req.url ?? '').replace(/^\/api\/plugin\/v1/, '');
    const request: StubRequest = { method: req.method ?? 'GET', path, headers: req.headers, body: raw ? JSON.parse(raw) : null };
    requests.push(request);
    const handler = routes.get(`${request.method} ${path}`) ?? routes.get(`${request.method} ${path.replace(/\/reviews\/[^/]+$/, '/reviews/:id')}`);
    const answer = handler ? await handler(request) : { status: 404, body: { code: 'not_found', message: 'No such endpoint.' } };
    res.writeHead(answer.status, { ...(answer.body === undefined ? {} : { 'Content-Type': 'application/json' }), ...answer.headers });
    res.end(answer.body === undefined ? undefined : typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    on(route, handler) {
      routes.set(route, handler);
    },
    reset() {
      routes = defaults();
      requests.length = 0;
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
