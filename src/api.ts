// Client for the BetweenArguments plugin API, contract v1 (/api/plugin/v1/*).
// Plain fetch, no dependencies, so the same code runs in tests, the smoke script and the server.

export type Mode = 'quick' | 'tone' | 'deep';
export const MODES: readonly Mode[] = ['quick', 'tone', 'deep'];
export const DEFAULT_BASE_URL = 'https://betweenarguments.com';

export interface Account {
  tier: string;
  max_length: number | null;
  cooldown: number;
  retry_after: number;
  modes: string[];
  deep: { remaining: number | null; limit: number | null; resets_at: string } | null;
  api: { used: number; limit: number | null; resets_at: string } | null;
}

export interface Upgrade {
  tier: string;
  title: string;
  message: string;
  cta: string;
  url: string;
  action: string;
}

export interface Plan {
  tier: string;
  name: string;
  price: string;
  max_length: number | null;
  cooldown: number;
  modes: string[];
  features: string[];
  url: string;
}

export interface User {
  name: string;
  email?: string;
  token_name?: string;
}

export interface MeResponse {
  user: User | null;
  account: Account;
  upgrade: Upgrade | null;
  plans: Plan[];
  urls: Record<string, string>;
}

export interface Fallacy {
  /** `null` for a pattern a deep review found outside the fallacy library. Never build links from it. */
  slug: string | null;
  title: string;
  definition: string;
  probability: number | null;
  /** The fallacy's page, or the saved review for a pattern outside the library. */
  url: string | null;
  severity?: string;
  explanation?: string;
  fix?: string;
}

export interface ToneItem {
  key: string;
  title: string;
  label: string;
  score?: number;
  max_score?: number;
  relevance?: { label: string; score: number } | null;
}

export interface CheckData {
  mode: string;
  title: string | null;
  strength: { level: string; label: string; description?: string; steps: number | null; max_steps: number };
  reasoning: { assessment: string; heading: string | null; description: string | null };
  threshold: number;
  fallacies: Fallacy[];
  tone: { highlights: ToneItem[]; ratings: ToneItem[] } | null;
  deep: {
    bottom_line?: string;
    main_claim?: string;
    counts?: Record<string, number>;
    strengths?: string[];
    /** Premium only: the analysis method the site applied. The site chooses it; a plugin never asks for one. */
    method?: DeepMethod | null;
  } | null;
  report_url: string | null;
}

export interface DeepMethod {
  key: string;
  title: string;
  /** Set when the site picked the method for this text; `null` when the account's default chose it. */
  reason: string | null;
  /** A page that explains the method. */
  url: string | null;
}

/** A Premium review being written in the background (HTTP 202 from /check with `poll: true`, or from /reviews/{id}). */
export interface Pending {
  id: number | string;
  status: string;
  message: string | null;
  report_url: string | null;
  retry_after: number | null;
}

export interface PendingResponse {
  pending: Pending;
}

/** A finished background review that only the site can show, for example a text with several arguments. */
export interface OnSiteResponse {
  data: null;
  on_site: { reason: string; message: string; report_url: string | null };
  account: Account | null;
  upgrade: Upgrade | null;
}

export type CheckAnswer = CheckResponse | PendingResponse;
export type ReviewAnswer = CheckResponse | PendingResponse | OnSiteResponse;

export const isPending = (answer: ReviewAnswer): answer is PendingResponse =>
  isObject((answer as unknown as Record<string, unknown>)?.pending);

export const isOnSite = (answer: ReviewAnswer): answer is OnSiteResponse =>
  isObject((answer as unknown as Record<string, unknown>)?.on_site) && !isObject((answer as unknown as Record<string, unknown>)?.data);

export interface CheckResponse {
  data: CheckData;
  cached: boolean;
  account: Account;
  upgrade: Upgrade | null;
}

export interface HandoffResponse {
  url: string;
  expires_in: number;
}

export interface ConnectStart {
  device_code: string;
  user_code: string;
  verification_url: string;
  expires_in: number;
  interval: number;
}

export type ConnectPoll =
  | { status: 'pending' }
  | { status: 'approved'; token: string; user: User | null; account: Account | null };

/** Every non-2xx answer, plus network failures (`network_error`), timeouts (`timeout`) and unreadable bodies (`bad_response`). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: Record<string, unknown>;
  readonly retryAfter: number | null;

  constructor(status: number, code: string, message: string, body: Record<string, unknown> = {}, retryAfter: number | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
    this.retryAfter = retryAfter;
  }

  get upgrade(): Upgrade | null {
    return isObject(this.body.upgrade) ? (this.body.upgrade as unknown as Upgrade) : null;
  }

  get account(): Account | null {
    return isObject(this.body.account) ? (this.body.account as unknown as Account) : null;
  }
}

export interface ClientOptions {
  baseUrl?: string;
  token?: string | null;
  /** Client name for X-BA-Client, for example `mcp`. */
  client: string;
  version: string;
  fetch?: typeof fetch;
  /** Timeout for quick and tone checks and every other call. Deep checks use `deepTimeoutMs`. */
  timeoutMs?: number;
  deepTimeoutMs?: number;
}

export interface ApiClient {
  readonly baseUrl: string;
  readonly hasToken: boolean;
  me(signal?: AbortSignal): Promise<MeResponse>;
  /** POST /check without `poll`: every account, Premium included, gets the result in this answer. */
  check(text: string, mode: Mode, signal?: AbortSignal): Promise<CheckResponse>;
  /**
   * POST /check with `"poll": true`. A Premium deep (or several-argument tone) check may answer `{ pending }`
   * (HTTP 202): the review is written in the background; collect it with `review()`. Other accounts get the result.
   */
  checkPolling(text: string, mode: Mode, signal?: AbortSignal): Promise<CheckAnswer>;
  /** GET /reviews/{id}: `{ pending }` while it is written, then the check result or `{ data: null, on_site }`. */
  review(id: number | string, signal?: AbortSignal): Promise<ReviewAnswer>;
  handoff(text: string, mode: Mode, signal?: AbortSignal): Promise<HandoffResponse>;
  connect(deviceName: string, signal?: AbortSignal): Promise<ConnectStart>;
  pollConnect(deviceCode: string, signal?: AbortSignal): Promise<ConnectPoll>;
  revoke(signal?: AbortSignal): Promise<void>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function normalizeBaseUrl(value: string | undefined | null): string {
  const raw = (value ?? '').trim() || DEFAULT_BASE_URL;
  const url = new URL(raw);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`The base URL must start with https:// or http://, not ${url.protocol}`);
  return url.origin + url.pathname.replace(/\/+$/, '');
}

export function isPluginToken(token: string): boolean {
  return /^bap_[0-9a-f]{64}$/i.test(token);
}

export function isApiToken(token: string): boolean {
  return /^ba_[0-9a-f]{64}$/i.test(token);
}

export function createApiClient(options: ClientOptions): ApiClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const token = options.token?.trim() || null;
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const deepTimeoutMs = options.deepTimeoutMs ?? 200_000;

  async function request<T>(method: string, path: string, body?: unknown, opts: { signal?: AbortSignal; timeoutMs?: number; auth?: boolean } = {}): Promise<{ status: number; json: T }> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-BA-Client': `${options.client}/${options.version}`,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token && opts.auth !== false) headers.Authorization = `Bearer ${token}`;

    const timeout = AbortSignal.timeout(opts.timeoutMs ?? timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await doFetch(`${baseUrl}/api/plugin/v1${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (opts.signal?.aborted) throw new ApiError(0, 'cancelled', 'The request was cancelled.');
      if (timeout.aborted) throw new ApiError(0, 'timeout', 'BetweenArguments did not answer in time. Try again in a moment.');
      throw new ApiError(0, 'network_error', `Could not reach ${baseUrl}. Check the connection and the base URL setting.`, { cause: String(error) });
    }

    const text = await response.text();
    let json: unknown = null;
    if (text !== '') {
      try {
        json = JSON.parse(text);
      } catch {
        throw new ApiError(response.status, 'bad_response', `${baseUrl} sent an answer that is not JSON (HTTP ${response.status}). Check the base URL setting.`);
      }
    }
    if (response.ok) return { status: response.status, json: json as T };

    const errorBody = isObject(json) ? json : {};
    const header = response.headers.get('Retry-After');
    const retryAfter = typeof errorBody.retry_after === 'number' ? errorBody.retry_after : header && /^\d+$/.test(header) ? Number(header) : null;
    const code = typeof errorBody.code === 'string' ? errorBody.code : `http_${response.status}`;
    const message = typeof errorBody.message === 'string' ? errorBody.message : `BetweenArguments answered with HTTP ${response.status}.`;
    throw new ApiError(response.status, code, message, errorBody, retryAfter);
  }

  return {
    baseUrl,
    hasToken: token !== null,
    async me(signal) {
      return (await request<MeResponse>('GET', '/me', undefined, { signal })).json;
    },
    async check(text, mode, signal) {
      return (await request<CheckResponse>('POST', '/check', { text, mode }, { signal, timeoutMs: mode === 'deep' ? deepTimeoutMs : timeoutMs })).json;
    },
    async checkPolling(text, mode, signal) {
      return (await request<CheckAnswer>('POST', '/check', { text, mode, poll: true }, { signal, timeoutMs: mode === 'deep' ? deepTimeoutMs : timeoutMs })).json;
    },
    async review(id, signal) {
      return (await request<ReviewAnswer>('GET', `/reviews/${encodeURIComponent(String(id))}`, undefined, { signal })).json;
    },
    async handoff(text, mode, signal) {
      return (await request<HandoffResponse>('POST', '/handoff', { text, mode }, { signal, auth: false })).json;
    },
    async connect(deviceName, signal) {
      return (await request<ConnectStart>('POST', '/connect', { client: options.client, device_name: deviceName.slice(0, 60) }, { signal, auth: false })).json;
    },
    async pollConnect(deviceCode, signal) {
      const { status, json } = await request<Record<string, unknown>>('POST', '/connect/token', { device_code: deviceCode }, { signal, auth: false });
      if (status === 202 || json?.status === 'pending') return { status: 'pending' };
      if (json?.status === 'approved' && typeof json.token === 'string') {
        return { status: 'approved', token: json.token, user: (json.user as User) ?? null, account: (json.account as Account) ?? null };
      }
      throw new ApiError(status, 'bad_response', 'The connect answer was not understood.');
    },
    async revoke(signal) {
      await request<null>('DELETE', '/token', undefined, { signal });
    },
  };
}

export interface DeviceFlowOptions {
  api: ApiClient;
  deviceName: string;
  /** Called once with what the person needs: the page to open and the code to compare. */
  onCode: (start: ConnectStart) => void | Promise<void>;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export type DeviceFlowResult =
  | { outcome: 'approved'; token: string; user: User | null; account: Account | null }
  | { outcome: 'denied'; message: string }
  | { outcome: 'expired'; message: string }
  | { outcome: 'cancelled' };

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

/** Runs the device connect flow: start, show the code, poll every `interval` seconds until a decision or expiry. */
export async function runDeviceFlow(options: DeviceFlowOptions): Promise<DeviceFlowResult> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const start = await options.api.connect(options.deviceName, options.signal);
  await options.onCode(start);
  const deadline = now() + start.expires_in * 1000;
  const interval = Math.max(1, start.interval || 5);
  let wait = interval;

  while (now() < deadline) {
    await sleep(wait * 1000, options.signal);
    wait = interval;
    if (options.signal?.aborted) return { outcome: 'cancelled' };
    try {
      const poll = await options.api.pollConnect(start.device_code, options.signal);
      if (poll.status === 'approved') return { outcome: 'approved', token: poll.token, user: poll.user, account: poll.account };
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.code === 'cancelled') return { outcome: 'cancelled' };
      if (error.code === 'access_denied') return { outcome: 'denied', message: error.message };
      if (error.code === 'expired_code') return { outcome: 'expired', message: error.message };
      if (error.code === 'slow_down') {
        // Wait as long as the server asks, then go on polling at the usual interval.
        wait = Math.max(interval, error.retryAfter ?? interval);
        continue;
      }
      // A network hiccup while the person is on the approval page should not end the flow.
      if (error.code === 'network_error' || error.code === 'timeout' || error.status >= 500) continue;
      throw error;
    }
  }
  return { outcome: 'expired', message: 'The connection request expired before it was approved. Start again.' };
}
