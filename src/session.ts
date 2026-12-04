// One server process, one session: decides which credential each call uses and forgets rejected ones.
import { createApiClient, DEFAULT_BASE_URL, normalizeBaseUrl, type ApiClient, type Mode, type Plan } from './api.ts';
import { deleteCredential, resolveCredential, type Env, type TokenSource } from './credentials.ts';
import { CLIENT_NAME, PACKAGE_NAME, VERSION } from './version.ts';

export interface SessionOptions {
  env?: Env;
  fetch?: typeof fetch;
  timeoutMs?: number;
  deepTimeoutMs?: number;
  /** The script this server runs from; defaults to process.argv[1]. Decides the connect command it shows. */
  script?: string;
}

export interface CurrentClient {
  api: ApiClient;
  source: TokenSource;
  /** A stored credential exists for another base URL and was not used. */
  skippedStoredFor: string | null;
  /** Set when BA_TOKEN was rejected earlier in this session and calls now run as a guest. */
  envTokenRejected: boolean;
}

/** A Premium review written in the background that a tool call left pending, by id. */
export interface TrackedReview {
  /** When this session first saw it pending (ms since the epoch); collecting gives up ten minutes later. */
  since: number;
  mode: Mode | null;
  report_url: string | null;
}

export interface Session {
  readonly baseUrl: string;
  /** The terminal command that connects an account for this server, with the same base URL and config folder. */
  readonly connectCommand: string;
  /**
   * The server's list of plans, read once per process, so every result names the account's plan the same way
   * get_account_status does. Null until read.
   */
  plans: Plan[] | null;
  /** Background reviews seen in this process, so `get_review` knows their age and mode. */
  readonly reviews: Map<string, TrackedReview>;
  current(): Promise<CurrentClient>;
  /** Called after a 401 invalid_token: forgets a stored token, or stops sending BA_TOKEN for this session. */
  forgetToken(source: TokenSource): Promise<void>;
}

const shellQuote = (value: string) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

/**
 * The `connect` command for a server started from `script` with `env`. Run from a local folder (before the package
 * is on npm) it is `node <that path>`; installed or run through npx it is `npx betweenarguments-mcp`. A base URL
 * other than the default and a custom config folder are included, because a connection is stored per folder and
 * only used with the base URL it was made for.
 */
export function connectCommandFor(env: Env, script: string | undefined): string {
  const launcher = !script || /[\\/](node_modules|_npx)[\\/]/.test(script) ? `npx ${PACKAGE_NAME}` : `node ${shellQuote(script)}`;
  const vars: string[] = [];
  const baseUrl = normalizeBaseUrl(env.BA_BASE_URL);
  if (baseUrl !== DEFAULT_BASE_URL) vars.push(`BA_BASE_URL=${shellQuote(baseUrl)}`);
  const configDir = env.BA_CONFIG_DIR?.trim();
  if (configDir) vars.push(`BA_CONFIG_DIR=${shellQuote(configDir)}`);
  return [...vars, launcher, 'connect'].join(' ');
}

export function createSession(options: SessionOptions = {}): Session {
  const env = options.env ?? process.env;
  const baseUrl = normalizeBaseUrl(env.BA_BASE_URL);
  let envTokenRejected = false;

  const makeApi = (token: string | null) =>
    createApiClient({
      baseUrl,
      token,
      client: CLIENT_NAME,
      version: VERSION,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
      deepTimeoutMs: options.deepTimeoutMs,
    });

  return {
    baseUrl,
    connectCommand: connectCommandFor(env, 'script' in options ? options.script : process.argv[1]),
    plans: null,
    reviews: new Map(),
    async current() {
      // Resolved on every call, so `connect` and `disconnect` in a terminal take effect without restarting the client.
      const resolved = await resolveCredential(baseUrl, envTokenRejected ? { ...env, BA_TOKEN: undefined } : env);
      return { api: makeApi(resolved.token), source: resolved.source, skippedStoredFor: resolved.skippedStoredFor, envTokenRejected };
    },
    async forgetToken(source) {
      if (source === 'stored') await deleteCredential(env);
      if (source === 'env') envTokenRejected = true;
    },
  };
}
