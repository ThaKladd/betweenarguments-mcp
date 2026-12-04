// Tool handlers. They take a Session and plain arguments and return an MCP tool result,
// so they can be tested against stubbed HTTP without an MCP client.
//
// Results state facts only: what was found, what the account allows, and what the server offers.
// They contain no instructions aimed at the assistant and no sales copy of our own; the upgrade
// text is the server's, passed on as data.
import { ApiError, isOnSite, isPending, MODES, type Account, type CheckData, type CheckResponse, type Mode, type OnSiteResponse, type Pending, type Plan, type ReviewAnswer, type Upgrade } from './api.ts';
import type { Session } from './session.ts';
import { charCount, cutAtSentence, normalizeText } from './text.ts';

export interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

export interface CallContext {
  signal?: AbortSignal;
  /** Reports progress while a long check runs, when the client asked for progress. */
  progress?: (message: string, elapsedSeconds: number) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** How long one call waits for a Premium review written in the background before it returns it as pending. */
  reviewWaitMs?: number;
  now?: () => number;
}

/**
 * A call waits this long for a background review, then returns it as pending with its id, so that every call
 * ends well inside the 60-second tool timeout many clients use. `get_review` collects it later.
 */
export const REVIEW_WAIT_MS = 45_000;
/** The contract: give up collecting a background review after ten minutes and leave the report link. */
export const REVIEW_MAX_AGE_MS = 10 * 60 * 1000;

const fmt = (n: number) => n.toLocaleString('en-US');
const plural = (n: number, word: string) => `${fmt(n)} ${word}${n === 1 ? '' : 's'}`;
const isoIn = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });

// ---------------------------------------------------------------------------------------------
// Shapes shared by the tools' structured content

export interface AccountSummary {
  tier: string;
  /** The tier's name from the server's list of plans (for example "Premium"), when the list was at hand. */
  plan_name: string | null;
  connected: boolean;
  max_length: number | null;
  cooldown_seconds: number;
  retry_after_seconds: number;
  modes: string[];
  locked_modes: string[];
  deep_reviews: { remaining: number | null; limit: number | null; resets_at: string } | null;
  api_checks: { used: number; limit: number | null; resets_at: string } | null;
}

export function summarizeAccount(account: Account, plans: Plan[] = []): AccountSummary {
  const modes = Array.isArray(account.modes) ? account.modes : ['quick'];
  return {
    tier: account.tier,
    plan_name: plans.find((plan) => plan.tier === account.tier)?.name ?? null,
    connected: account.tier !== 'guest',
    max_length: account.max_length ?? null,
    cooldown_seconds: account.cooldown ?? 0,
    retry_after_seconds: account.retry_after ?? 0,
    modes,
    locked_modes: MODES.filter((mode) => !modes.includes(mode)),
    deep_reviews: account.deep ?? null,
    api_checks: account.api ?? null,
  };
}

const upgradeOut = (upgrade: Upgrade | null | undefined) =>
  upgrade ? { tier: upgrade.tier, title: upgrade.title, message: upgrade.message, cta: upgrade.cta, url: upgrade.url, action: upgrade.action } : null;

export function accountLines(account: AccountSummary): string[] {
  const lines = [
    `Account tier: ${account.tier}${account.plan_name ? ` (${account.plan_name})` : ''}${account.connected ? '' : ' (no account connected)'}.`,
    `Text limit: ${account.max_length === null ? 'none' : plural(account.max_length, 'character')} per check. ` +
      `Wait between new checks: ${account.cooldown_seconds ? plural(account.cooldown_seconds, 'second') : 'none'}. ` +
      `Next new check: ${account.retry_after_seconds ? `in ${plural(account.retry_after_seconds, 'second')}` : 'possible now'}.`,
    `Modes available: ${account.modes.join(', ')}.${account.locked_modes.length ? ` Not included in this tier: ${account.locked_modes.join(', ')}.` : ''}`,
  ];
  if (account.deep_reviews) {
    const { remaining, limit, resets_at } = account.deep_reviews;
    lines.push(`Deep reviews: ${remaining === null ? 'unlimited' : `${fmt(remaining)}${limit === null ? '' : ` of ${fmt(limit)}`} left`}, resets ${resets_at}.`);
  }
  if (account.api_checks) {
    const { used, limit, resets_at } = account.api_checks;
    lines.push(`API checks used this month: ${fmt(used)}${limit === null ? '' : ` of ${fmt(limit)}`}, resets ${resets_at}.`);
  }
  return lines;
}

export function upgradeLines(upgrade: Upgrade | null | undefined, connectCommand: string): string[] {
  if (!upgrade) return [];
  const how = upgrade.action === 'connect'
    ? `An account is connected by running \`${connectCommand}\` in a terminal (sign in or register at ${upgrade.url}).`
    : `Details: ${upgrade.url}`;
  return [`Offered by BetweenArguments for this account: ${upgrade.title}. ${upgrade.message} ${how}`];
}

// ---------------------------------------------------------------------------------------------
// check_argument

export interface CheckArgs {
  text: string;
  mode?: Mode;
  shorten_to_fit?: boolean;
}

function resultOut(data: CheckData, cached: boolean) {
  const rated = data.strength.steps !== null && data.strength.steps !== undefined;
  const noArgument = data.reasoning?.heading || data.reasoning?.description
    ? { heading: data.reasoning.heading ?? 'No argument to assess', description: data.reasoning.description ?? '' }
    : null;
  return {
    title: data.title ?? null,
    cached,
    strength: {
      label: data.strength.label,
      level: data.strength.level,
      steps: rated ? data.strength.steps : null,
      max_steps: data.strength.max_steps ?? 5,
      description: data.strength.description ?? null,
    },
    no_argument: noArgument,
    fallacies: (data.fallacies ?? []).map((f) => ({
      title: f.title,
      definition: f.definition,
      probability: f.probability ?? null,
      url: f.url ?? null,
      severity: f.severity ?? null,
      explanation: f.explanation && f.explanation !== f.definition ? f.explanation : null,
      fix: f.fix ?? null,
    })),
    tone: data.tone
      ? {
          highlights: (data.tone.highlights ?? []).map((t) => ({ title: t.title, label: t.label })),
          ratings: (data.tone.ratings ?? []).map((t) => ({ title: t.title, label: t.label, score: t.score ?? null, max_score: t.max_score ?? null, relevance: t.relevance?.label ?? null })),
        }
      : null,
    deep: data.deep
      ? {
          bottom_line: data.deep.bottom_line ?? null,
          main_claim: data.deep.main_claim ?? null,
          strengths: data.deep.strengths ?? [],
          counts: data.deep.counts ?? {},
          method: data.deep.method
            ? { key: data.deep.method.key, title: data.deep.method.title, reason: data.deep.method.reason ?? null, url: data.deep.method.url ?? null }
            : null,
        }
      : null,
    report_url: data.report_url ?? null,
  };
}

type CheckResultOut = ReturnType<typeof resultOut>;

function resultLines(result: CheckResultOut): string[] {
  const lines: string[] = [];
  if (result.title) lines.push(`Title: ${result.title}`);
  if (result.no_argument) {
    lines.push(`${result.no_argument.heading}. ${result.no_argument.description}`.trim());
  } else if (result.strength.steps !== null) {
    lines.push(`Reasoning strength: ${result.strength.label} (${result.strength.steps} of ${result.strength.max_steps}).${result.strength.description ? ` ${result.strength.description}` : ''}`);
  } else {
    lines.push(`Reasoning strength: ${result.strength.label} (not rated on the five-step scale).${result.strength.description ? ` ${result.strength.description}` : ''}`);
  }
  if (result.fallacies.length) {
    lines.push('Likely fallacies:');
    result.fallacies.forEach((f, i) => {
      const detail = [f.probability !== null ? `probability ${Math.round(f.probability * 100)}%` : null, f.severity ? `severity ${f.severity}` : null].filter(Boolean).join(', ');
      lines.push(`${i + 1}. ${f.title}${detail ? ` (${detail})` : ''}: ${f.definition}${f.url ? ` ${f.url}` : ''}`);
      if (f.explanation) lines.push(`   In this text: ${f.explanation}`);
      if (f.fix) lines.push(`   Possible fix: ${f.fix}`);
    });
  } else if (!result.no_argument) {
    lines.push('No likely fallacies found.');
  }
  if (result.tone) {
    if (result.tone.highlights.length) lines.push(`Tone highlights: ${result.tone.highlights.map((t) => `${t.title}: ${t.label}`).join('; ')}.`);
    if (result.tone.ratings.length) {
      lines.push(`Tone ratings: ${result.tone.ratings.map((t) => `${t.title}: ${t.label}${t.score !== null && t.max_score !== null ? ` (${Math.round(t.score * 10) / 10} of ${t.max_score})` : ''}`).join('; ')}.`);
    }
  }
  if (result.deep) {
    if (result.deep.bottom_line) lines.push(`Bottom line: ${result.deep.bottom_line}`);
    if (result.deep.main_claim) lines.push(`Main claim: ${result.deep.main_claim}`);
    if (result.deep.strengths.length) lines.push(`Strengths: ${result.deep.strengths.join(' ')}`);
    const counts = Object.entries(result.deep.counts);
    if (counts.length) lines.push(`Counts: ${counts.map(([key, value]) => `${key.replace(/_/g, ' ')} ${fmt(value)}`).join(', ')}.`);
    const method = result.deep.method;
    if (method) {
      const why = method.reason ? ` (chosen by BetweenArguments for this text). ${method.reason}` : " (the account's default method).";
      lines.push(`Analysis method: ${method.title}${why}${method.url ? ` About the method: ${method.url}` : ''}`);
    }
  }
  if (result.report_url) lines.push(`Full report (opens for the signed-in account owner): ${result.report_url}`);
  if (result.cached) lines.push('This text was checked recently; the saved result was returned and no new check was used.');
  return lines;
}

function notChecked(reason: string, message: string, extra: Record<string, unknown>, lines: string[], mode: string | null): ToolResult {
  return {
    content: [{ type: 'text', text: [`Not checked: ${message}`, ...lines].join('\n') }],
    structuredContent: { outcome: 'not_checked', reason, message, mode, result: null, shortened: null, pending: null, on_site: null, account: null, upgrade: null, ...extra },
    isError: true,
  };
}

/** Reads the server's list of plans once per process (a GET that sends no text), so results can name the plan. */
async function ensurePlans(session: Session, api: Awaited<ReturnType<Session['current']>>['api'], signal?: AbortSignal): Promise<void> {
  if (session.plans) return;
  try {
    session.plans = (await api.me(signal)).plans ?? null;
  } catch {
    // Not essential: the result names the tier without the plan, and the next call tries again.
  }
}

/** Turns an API error into a factual result. Shared by every tool. */
async function errorResult(error: unknown, session: Session, source: Awaited<ReturnType<Session['current']>>['source'], mode: string | null, text?: string): Promise<ToolResult> {
  if (!(error instanceof ApiError)) throw error;
  if (error.account) await ensurePlans(session, (await session.current()).api);
  const account = error.account ? summarizeAccount(error.account, session.plans ?? []) : null;
  const upgrade = upgradeOut(error.upgrade);
  const base = { account, upgrade };
  const tail = [...(account ? accountLines(account) : []), ...upgradeLines(error.upgrade, session.connectCommand)];

  switch (error.code) {
    case 'invalid_token': {
      await session.forgetToken(source);
      const line = source === 'env'
        ? 'The token in the BA_TOKEN environment variable was rejected by BetweenArguments (unknown or revoked). Further calls in this session run as a guest. Replace or remove BA_TOKEN in the MCP client configuration to change that.'
        : `The stored BetweenArguments connection is no longer valid (it was revoked or expired) and has been removed. Further calls run as a guest until an account is connected again with \`${session.connectCommand}\`.`;
      return notChecked('invalid_token', error.message, { ...base, reconnect_command: session.connectCommand }, [line], mode);
    }
    case 'request_too_large':
    case 'text_too_long': {
      const limit = typeof error.body.limit === 'number' ? error.body.limit : null;
      const length = typeof error.body.length === 'number' ? error.body.length : text ? charCount(normalizeText(text)) : null;
      const shortenedLength = limit && text ? charCount(cutAtSentence(text, limit)) : null;
      const lines = [
        `Text length: ${length === null ? 'unknown' : plural(length, 'character')}. Limit for this account: ${limit === null ? 'unknown' : plural(limit, 'character')}.`,
        ...(shortenedLength ? [`The longest opening part that ends at a sentence boundary within the limit has ${plural(shortenedLength, 'character')}.`] : []),
        ...tail,
      ];
      return notChecked(error.code, error.message, { ...base, text_length: length, limit, shortened_length: shortenedLength }, lines, mode);
    }
    case 'cooldown':
    case 'rate_limited':
    case 'analysis_in_progress': {
      const wait = error.retryAfter;
      const lines = [...(wait !== null ? [`Next new check possible in ${plural(wait, 'second')} (at ${isoIn(wait)}).`] : []), ...tail];
      return notChecked(error.code, error.message, { ...base, retry_after_seconds: wait, retry_at: wait !== null ? isoIn(wait) : null }, lines, mode);
    }
    case 'plan_required':
      return notChecked('plan_required', error.message, base, tail, mode);
    case 'deep_limit_reached':
    case 'monthly_limit_reached': {
      const resetsAt = typeof error.body.resets_at === 'string' ? error.body.resets_at : null;
      const lines = [...(resetsAt ? [`The allowance resets at ${resetsAt}.`] : []), ...tail];
      return notChecked(error.code, error.message, { ...base, resets_at: resetsAt }, lines, mode);
    }
    case 'analysis_unavailable':
      return notChecked(error.code, error.message, base, ['The BetweenArguments review service failed for this request. A later attempt may succeed.'], mode);
    case 'invalid_request':
    case 'invalid_mode':
    case 'text_required':
    case 'subscription_required':
    case 'analysis_access_paused':
      return notChecked(error.code, error.message, base, tail, mode);
    default:
      // server_error, not_found, network problems and codes this version does not know.
      return notChecked(error.code, error.message, base, ['A later attempt may succeed.', ...tail], mode);
  }
}

/** Adds `limit`, `account` and `upgrade` from /me to a 413 request_too_large error, which carries none. */
async function withAccountLimit(error: ApiError, api: Awaited<ReturnType<Session['current']>>['api'], signal?: AbortSignal): Promise<void> {
  try {
    const me = await api.me(signal);
    Object.assign(error.body, { limit: me.account.max_length, account: me.account, upgrade: me.upgrade });
  } catch {
    // Keep the original error; the result then shows the message without numbers.
  }
}

export async function checkArgument(session: Session, args: CheckArgs, ctx: CallContext = {}): Promise<ToolResult> {
  const mode: Mode = args.mode ?? 'quick';
  const sleep = ctx.sleep ?? defaultSleep;
  let text = normalizeText(args.text);
  let shortened: { original_length: number; checked_length: number } | null = null;
  const current = await session.current();

  if (text === '') {
    return notChecked('text_required', 'The text to check is empty.', {}, [], mode);
  }

  const started = Date.now();
  let progressMessage = mode === 'deep' ? 'Deep review running' : 'Check running';
  const ticker = ctx.progress
    ? setInterval(() => ctx.progress?.(progressMessage, Math.round((Date.now() - started) / 1000)), 10_000)
    : null;

  try {
    for (let attempt = 0; ; attempt++) {
      try {
        // poll: true lets a Premium deep review run in the background; other accounts answer as before.
        let answer: ReviewAnswer = await current.api.checkPolling(text, mode, ctx.signal);
        if (isPending(answer)) {
          track(session, answer.pending, mode, ctx);
          progressMessage = answer.pending.message ?? progressMessage;
          answer = await waitForReview(current.api, answer.pending, ctx, (message) => { progressMessage = message; });
        }
        const notices = [
          ...(shortened ? [`Checked the first ${plural(shortened.checked_length, 'character')} of ${fmt(shortened.original_length)}, cut at a sentence boundary to fit the account's limit.`] : []),
        ];
        const tail = current.envTokenRejected ? ['BA_TOKEN was rejected earlier in this session, so this check ran as a guest.'] : [];
        await ensurePlans(session, current.api, ctx.signal);
        return answerResult(session, answer, mode, ctx, { shortened, notices, tail });
      } catch (error) {
        if (error instanceof ApiError && error.code === 'request_too_large') {
          // The body was over the server's size cap, so it sent no limit: read the account's limit and nudge from /me.
          await withAccountLimit(error, current.api, ctx.signal);
        }
        if (error instanceof ApiError && attempt === 0) {
          // Shorten once if asked to and the server told us the limit.
          if ((error.code === 'text_too_long' || error.code === 'request_too_large') && args.shorten_to_fit && typeof error.body.limit === 'number') {
            const cut = cutAtSentence(text, error.body.limit);
            if (cut !== '' && charCount(cut) < charCount(text)) {
              shortened = { original_length: charCount(text), checked_length: charCount(cut) };
              text = cut;
              continue;
            }
          }
          // The same text is already being checked (for example a retried call): wait briefly once.
          if (error.code === 'analysis_in_progress' && error.retryAfter !== null && error.retryAfter <= 15) {
            await sleep(error.retryAfter * 1000, ctx.signal);
            if (!ctx.signal?.aborted) continue;
          }
        }
        return await errorResult(error, session, current.source, mode, text);
      }
    }
  } finally {
    if (ticker) clearInterval(ticker);
  }
}

// ---------------------------------------------------------------------------------------------
// Background reviews (Premium): pending, on_site, collecting with get_review

function pendingOut(pending: Pending) {
  return {
    id: pending.id,
    status: String(pending.status ?? 'queued'),
    message: pending.message ?? null,
    report_url: pending.report_url ?? null,
    retry_after_seconds: Math.min(30, Math.max(1, Number(pending.retry_after) || 5)),
  };
}

function track(session: Session, pending: Pending, mode: Mode | null, ctx: CallContext) {
  const key = String(pending.id);
  const known = session.reviews.get(key);
  session.reviews.set(key, {
    since: known?.since ?? (ctx.now ?? Date.now)(),
    mode: known?.mode ?? mode,
    report_url: pending.report_url ?? known?.report_url ?? null,
  });
}

/** Asks for a background review every `retry_after` seconds until it is done or this call's wait is used up. */
async function waitForReview(api: Awaited<ReturnType<Session['current']>>['api'], first: Pending, ctx: CallContext, onPending: (message: string) => void): Promise<ReviewAnswer> {
  const sleep = ctx.sleep ?? defaultSleep;
  const budget = ctx.reviewWaitMs ?? REVIEW_WAIT_MS;
  let pending = first;
  let waited = 0;
  for (;;) {
    const wait = pendingOut(pending).retry_after_seconds * 1000;
    if (waited + wait > budget) return { pending };
    await sleep(wait, ctx.signal);
    waited += wait;
    if (ctx.signal?.aborted) return { pending };
    const answer = await api.review(pending.id, ctx.signal);
    if (!isPending(answer)) return answer;
    pending = answer.pending;
    if (pending.message) onPending(pending.message);
  }
}

interface AnswerExtras {
  shortened?: { original_length: number; checked_length: number } | null;
  notices?: string[];
  tail?: string[];
}

/** The tool result for a finished check, a finished background review, a review shown only on the site, or one still pending. */
function answerResult(session: Session, answer: ReviewAnswer, mode: Mode | null, ctx: CallContext, extras: AnswerExtras = {}): ToolResult {
  const shortened = extras.shortened ?? null;
  const notices = extras.notices ?? [];
  const tail = extras.tail ?? [];

  if (isPending(answer)) {
    const pending = pendingOut(answer.pending);
    const tracked = session.reviews.get(String(pending.id));
    const since = tracked?.since ?? (ctx.now ?? Date.now)();
    const reportUrl = pending.report_url ?? tracked?.report_url ?? null;
    const reportLine = reportUrl ? [`The review appears at ${reportUrl} (for the signed-in account owner) as soon as it is written.`] : [];
    if ((ctx.now ?? Date.now)() - since > REVIEW_MAX_AGE_MS) {
      const message = 'The review is taking longer than usual. It will appear on BetweenArguments as soon as it is written.';
      return notChecked('review_slow', message, { pending: { ...pending, report_url: reportUrl } }, [...notices, ...reportLine, ...tail], mode);
    }
    const lines = [
      ...notices,
      `${pending.message ?? 'The review is being written.'} BetweenArguments writes this review in the background (status: ${pending.status}).`,
      `get_review with id ${pending.id} returns it once it is written. The site suggests asking again after ${plural(pending.retry_after_seconds, 'second')}; asking costs nothing.`,
      ...reportLine,
      ...tail,
    ];
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { outcome: 'pending', reason: null, message: pending.message, mode, result: null, shortened, pending: { ...pending, report_url: reportUrl }, on_site: null, account: null, upgrade: null },
    };
  }

  if (isOnSite(answer)) {
    const onSite = (answer as OnSiteResponse).on_site;
    const account = answer.account ? summarizeAccount(answer.account, session.plans ?? []) : null;
    for (const [key, tracked] of session.reviews) if (tracked.report_url && tracked.report_url === onSite.report_url) session.reviews.delete(key);
    const lines = [
      ...notices,
      `Shown on the site only: ${onSite.message}`,
      ...(onSite.report_url ? [`Open on BetweenArguments (for the signed-in account owner): ${onSite.report_url}`] : []),
      ...(account ? accountLines(account) : []),
      ...tail,
    ];
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: {
        outcome: 'on_site',
        reason: String(onSite.reason ?? 'on_site'),
        message: onSite.message,
        mode,
        result: null,
        shortened,
        pending: null,
        on_site: { reason: String(onSite.reason ?? 'on_site'), message: onSite.message, report_url: onSite.report_url ?? null },
        account,
        upgrade: upgradeOut(answer.upgrade),
      },
    };
  }

  const response = answer as CheckResponse;
  const account = summarizeAccount(response.account, session.plans ?? []);
  const result = resultOut(response.data, response.cached);
  if (result.report_url) for (const [key, tracked] of session.reviews) if (tracked.report_url === result.report_url) session.reviews.delete(key);
  const lines = [...notices, ...resultLines(result), ...accountLines(account), ...tail];
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: { outcome: 'checked', reason: null, message: null, mode: response.data.mode ?? mode, result, shortened, pending: null, on_site: null, account, upgrade: upgradeOut(response.upgrade) },
  };
}

export interface ReviewArgs {
  id: number | string;
}

/** get_review: collects a Premium review that check_argument left pending. */
export async function getReview(session: Session, args: ReviewArgs, ctx: CallContext = {}): Promise<ToolResult> {
  const key = String(args.id);
  const tracked = session.reviews.get(key);
  const mode = tracked?.mode ?? null;
  const current = await session.current();
  const started = Date.now();
  let progressMessage = 'Review being written';
  const ticker = ctx.progress
    ? setInterval(() => ctx.progress?.(progressMessage, Math.round((Date.now() - started) / 1000)), 10_000)
    : null;
  try {
    let answer = await current.api.review(args.id, ctx.signal);
    if (isPending(answer)) {
      track(session, answer.pending, mode, ctx);
      const age = (ctx.now ?? Date.now)() - session.reviews.get(key)!.since;
      if (age <= REVIEW_MAX_AGE_MS) answer = await waitForReview(current.api, answer.pending, ctx, (message) => { progressMessage = message; });
    }
    await ensurePlans(session, current.api, ctx.signal);
    return answerResult(session, answer, mode, ctx);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.code !== 'invalid_token') session.reviews.delete(key);
    if (error.code === 'not_found') {
      return notChecked('not_found', error.message, {}, [`No review with id ${key} belongs to the account this server uses.`], mode);
    }
    if (error.code === 'analysis_unavailable') {
      return notChecked(error.code, error.message, {}, ['The background review was not written and its deep review was returned to the allowance. check_argument with the same text starts a new one.'], mode);
    }
    return await errorResult(error, session, current.source, mode);
  } finally {
    if (ticker) clearInterval(ticker);
  }
}

// ---------------------------------------------------------------------------------------------
// get_account_status

export async function getAccountStatus(session: Session, ctx: CallContext = {}): Promise<ToolResult> {
  const current = await session.current();
  try {
    const me = await current.api.me(ctx.signal);
    if (me.plans) session.plans = me.plans;
    const account = summarizeAccount(me.account, me.plans ?? []);
    const notices: string[] = [];
    if (current.envTokenRejected) notices.push('BA_TOKEN was rejected earlier in this session, so calls run as a guest.');
    if (current.skippedStoredFor) notices.push(`A stored connection exists for ${current.skippedStoredFor}, which is not the configured base URL, so it is not used.`);
    const source = current.source === 'env' ? 'the BA_TOKEN environment variable' : current.source === 'stored' ? `a connection stored by \`${session.connectCommand}\`` : 'none';
    const lines = [
      `BetweenArguments at ${session.baseUrl}.`,
      me.user ? `Connected as ${me.user.name}${me.user.token_name ? ` (connection "${me.user.token_name}")` : ''}. Credential: ${source}.` : 'No account connected; checks run as a guest.',
      ...accountLines(account),
      ...upgradeLines(me.upgrade, session.connectCommand),
      ...notices,
    ];
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: {
        base_url: session.baseUrl,
        credential_source: current.source,
        user: me.user ? { name: me.user.name, token_name: me.user.token_name ?? null } : null,
        account,
        upgrade: upgradeOut(me.upgrade),
        plans: (me.plans ?? []).map((plan: Plan) => ({
          tier: plan.tier,
          name: plan.name,
          price: plan.price,
          max_length: plan.max_length ?? null,
          cooldown_seconds: plan.cooldown ?? 0,
          modes: plan.modes ?? [],
          features: plan.features ?? [],
          url: plan.url,
        })),
        connect_command: session.connectCommand,
        urls: Object.fromEntries(Object.entries(me.urls ?? {}).filter(([key, value]) => ['home', 'account', 'connected_apps', 'connect', 'privacy'].includes(key) && typeof value === 'string')),
        notices,
      },
    };
  } catch (error) {
    if (error instanceof ApiError && error.code === 'invalid_token') {
      // Forget the token, then report the guest status so the answer is still useful.
      await session.forgetToken(current.source);
      const guest = await getAccountStatus(session, ctx);
      const line = current.source === 'env'
        ? 'The token in BA_TOKEN was rejected (unknown or revoked); this session now runs as a guest.'
        : `The stored connection was rejected (revoked or expired) and has been removed. Connect again with \`${session.connectCommand}\`.`;
      guest.content[0]!.text = `${line}\n${guest.content[0]!.text}`;
      (guest.structuredContent.notices as string[]).unshift(line);
      return guest;
    }
    const failed = await errorResult(error, session, current.source, 'quick');
    failed.content[0]!.text = failed.content[0]!.text.replace(/^Not checked: /, 'Could not read the account status: ');
    return { ...failed, structuredContent: { base_url: session.baseUrl, credential_source: current.source, user: null, account: null, upgrade: null, plans: [], connect_command: session.connectCommand, urls: {}, notices: [], error: { code: failed.structuredContent.reason, message: failed.structuredContent.message } } };
  }
}

// ---------------------------------------------------------------------------------------------
// create_handoff_link

export interface HandoffArgs {
  text: string;
  mode?: Mode;
}

export async function createHandoffLink(session: Session, args: HandoffArgs, ctx: CallContext = {}): Promise<ToolResult> {
  const mode: Mode = args.mode ?? 'quick';
  const text = normalizeText(args.text);
  const current = await session.current();
  if (text === '') return handoffError('text_required', 'The text to send is empty.', []);
  try {
    const response = await current.api.handoff(text, mode, ctx.signal);
    const expiresAt = isoIn(response.expires_in);
    const lines = [
      `Link that opens this text (${plural(charCount(text), 'character')}) in the BetweenArguments analyzer with the ${mode} mode selected: ${response.url}`,
      `The link opens once, in one browser, within ${plural(Math.round(response.expires_in / 60), 'minute')} (until ${expiresAt}); after that it shows "link expired". Nothing is analyzed until the person presses the button on the site, and the site applies the limits of whoever is signed in there.`,
    ];
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { url: response.url, mode, text_length: charCount(text), expires_in_seconds: response.expires_in, expires_at: expiresAt, error: null },
    };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    const lines: string[] = [];
    if (error.code === 'text_too_long' && typeof error.body.limit === 'number') {
      lines.push(`Text length: ${plural(charCount(text), 'character')}. The site accepts up to ${plural(error.body.limit, 'character')} this way.`);
    }
    if (error.retryAfter !== null) lines.push(`A new link can be created in ${plural(error.retryAfter, 'second')}.`);
    return handoffError(error.code, error.message, lines);
  }
}

function handoffError(code: string, message: string, lines: string[]): ToolResult {
  return {
    content: [{ type: 'text', text: [`No link created: ${message}`, ...lines].join('\n') }],
    structuredContent: { url: null, mode: null, text_length: null, expires_in_seconds: null, expires_at: null, error: { code, message } },
    isError: true,
  };
}
