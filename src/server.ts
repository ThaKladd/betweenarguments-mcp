// The MCP server: four tools over one Session.
import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { createSession, type Session, type SessionOptions } from './session.ts';
import { checkArgument, createHandoffLink, getAccountStatus, getReview, REVIEW_WAIT_MS, type CallContext } from './tools.ts';
import { PACKAGE_NAME, VERSION } from './version.ts';

const mode = z.enum(['quick', 'tone', 'deep']);

const accountSchema = z.object({
  tier: z.string().describe('guest, member (free account), plus, premium or api; other values may be added'),
  plan_name: z.string().nullable().describe("The tier's name in the server's list of plans, such as Premium; null when the list was not read"),
  connected: z.boolean(),
  max_length: z.number().nullable().describe('Longest text in characters this account may check; null means no limit'),
  cooldown_seconds: z.number().describe('Wait after each new check'),
  retry_after_seconds: z.number().describe('Seconds until the next new check is allowed; 0 when ready'),
  modes: z.array(z.string()),
  locked_modes: z.array(z.string()).describe('Modes this account cannot run'),
  deep_reviews: z.object({ remaining: z.number().nullable(), limit: z.number().nullable(), resets_at: z.string() }).nullable(),
  api_checks: z.object({ used: z.number(), limit: z.number().nullable(), resets_at: z.string() }).nullable(),
});

const upgradeSchema = z
  .object({ tier: z.string(), title: z.string(), message: z.string(), cta: z.string(), url: z.string(), action: z.string() })
  .nullable()
  .describe("The next plan BetweenArguments offers this account, in the server's words; null when there is none");

const pendingSchema = z
  .object({
    id: z.union([z.number(), z.string()]).describe('Pass to get_review to collect the review'),
    status: z.string().describe('queued, running or splitting (finding the arguments in the text)'),
    message: z.string().nullable(),
    report_url: z.string().nullable().describe('Where the review appears on the site as soon as it is written (for the signed-in account owner)'),
    retry_after_seconds: z.number().describe('When the site suggests asking again'),
  })
  .nullable()
  .describe('Set when a Premium review is still being written in the background (outcome pending)');

const onSiteSchema = z
  .object({ reason: z.string().describe('several_arguments, or another reason the review is shown only on the site'), message: z.string(), report_url: z.string().nullable() })
  .nullable()
  .describe('Set when the finished review can only be shown on the site, for example a text with several arguments (outcome on_site)');

const checkOutput = z.object({
  outcome: z.enum(['checked', 'pending', 'on_site', 'not_checked']),
  reason: z.string().nullable().describe('Why nothing was checked, as an error code such as text_too_long or cooldown; for on_site, its reason'),
  message: z.string().nullable(),
  mode: z.string().nullable(),
  result: z
    .object({
      title: z.string().nullable(),
      cached: z.boolean(),
      strength: z.object({ label: z.string(), level: z.string(), steps: z.number().nullable(), max_steps: z.number(), description: z.string().nullable() }),
      no_argument: z.object({ heading: z.string(), description: z.string() }).nullable().describe('Set when the text holds no argument to rate'),
      fallacies: z.array(
        z.object({
          title: z.string(),
          definition: z.string(),
          probability: z.number().nullable(),
          url: z.string().nullable(),
          severity: z.string().nullable(),
          explanation: z.string().nullable(),
          fix: z.string().nullable(),
        }),
      ),
      tone: z
        .object({
          highlights: z.array(z.object({ title: z.string(), label: z.string() })),
          ratings: z.array(z.object({ title: z.string(), label: z.string(), score: z.number().nullable(), max_score: z.number().nullable(), relevance: z.string().nullable() })),
        })
        .nullable(),
      deep: z
        .object({
          bottom_line: z.string().nullable(),
          main_claim: z.string().nullable(),
          strengths: z.array(z.string()),
          counts: z.record(z.string(), z.number()),
          method: z
            .object({ key: z.string(), title: z.string(), reason: z.string().nullable().describe('Why the site picked it for this text; null when the account default chose it'), url: z.string().nullable() })
            .nullable()
            .describe('Premium: the analysis method the site applied (it chooses; there is no method parameter)'),
        })
        .nullable(),
      report_url: z.string().nullable(),
    })
    .nullable(),
  shortened: z.object({ original_length: z.number(), checked_length: z.number() }).nullable(),
  pending: pendingSchema,
  on_site: onSiteSchema,
  account: accountSchema.nullable(),
  upgrade: upgradeSchema,
});

const statusOutput = z.object({
  base_url: z.string(),
  credential_source: z.enum(['env', 'stored', 'none']),
  user: z.object({ name: z.string(), token_name: z.string().nullable() }).nullable(),
  account: accountSchema.nullable(),
  upgrade: upgradeSchema,
  plans: z.array(
    z.object({
      tier: z.string(),
      name: z.string(),
      price: z.string(),
      max_length: z.number().nullable(),
      cooldown_seconds: z.number(),
      modes: z.array(z.string()),
      features: z.array(z.string()),
      url: z.string(),
    }),
  ),
  connect_command: z.string(),
  urls: z.record(z.string(), z.string()).describe('Pages on the site, such as account and connected_apps (where connected plugins are listed and revoked)'),
  notices: z.array(z.string()),
});

const handoffOutput = z.object({
  url: z.string().nullable(),
  mode: z.string().nullable(),
  text_length: z.number().nullable(),
  expires_in_seconds: z.number().nullable(),
  expires_at: z.string().nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});

interface HandlerContext {
  mcpReq: {
    signal: AbortSignal;
    _meta?: { progressToken?: string | number };
    notify: (notification: { method: string; params?: Record<string, unknown> }) => Promise<void>;
  };
}

function callContext(ctx: HandlerContext): CallContext {
  const token = ctx.mcpReq._meta?.progressToken;
  return {
    signal: ctx.mcpReq.signal,
    progress: token === undefined
      ? undefined
      : (message, elapsed) => {
          void ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: elapsed, message: `${message} (${elapsed} s)` } }).catch(() => {});
        },
  };
}

export function createServer(session: Session): McpServer {
  const server = new McpServer({ name: PACKAGE_NAME, title: 'BetweenArguments', version: VERSION }, { capabilities: { tools: {} } });

  server.registerTool(
    'check_argument',
    {
      title: 'Check the reasoning of a passage',
      description: [
        'Rates how well the reasons in a passage support its conclusion (assuming the premises are true) and lists likely logical fallacies with one-line definitions, using the BetweenArguments.com analyzer.',
        'Use it when the person asks to check, critique or assess the reasoning, logic, argument strength or fallacies of a specific text: a post, comment, essay paragraph, speech or their own draft. It is not a fact checker and does not verify claims.',
        'Pass the passage verbatim. Only the text and the mode are sent to betweenarguments.com.',
        "Modes: quick (default, a few seconds); tone (adds tone, factual support and objectivity ratings); deep (a full review with severities and suggested fixes, can take up to two minutes). Which modes, how many characters and how often depend on the person's BetweenArguments account; get_account_status reports them.",
        `With a Premium account a deep review is written in the background and can take a few minutes. This tool waits up to ${Math.round(REVIEW_WAIT_MS / 1000)} seconds; if the review is not ready by then, outcome is pending with an id and a report link, and get_review with that id collects it. A text holding several arguments gives outcome on_site: the site reviews each argument on its own and only the report link shows them.`,
        'When the text is longer than the account allows, nothing is checked and the result says by how much. Set shorten_to_fit to check only the opening part, cut at a sentence boundary, or use create_handoff_link to continue with the full text on the site.',
      ].join(' '),
      inputSchema: z.object({
        text: z.string().min(1).describe('The passage to check, verbatim. Line breaks are kept.'),
        mode: mode.default('quick').describe('quick, tone or deep. Defaults to quick.'),
        shorten_to_fit: z.boolean().default(false).describe("If the text is over the account's limit, check the longest opening part that ends at a sentence boundary instead of returning an error."),
      }),
      outputSchema: checkOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => checkArgument(session, args, callContext(ctx as unknown as HandlerContext)),
  );

  server.registerTool(
    'get_account_status',
    {
      title: 'BetweenArguments account status and limits',
      description:
        'Reports which BetweenArguments account (if any) this server uses and its current limits: tier, text length limit, wait between checks and seconds until the next check, available and locked modes, deep reviews left, API checks used, the next plan the server offers and the list of plans. Use it when the person asks about their BetweenArguments account, limits or plan, or before a long or deep check to see whether it can run. Sends no text.',
      inputSchema: z.object({}),
      outputSchema: statusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (_args, ctx) => getAccountStatus(session, callContext(ctx as unknown as HandlerContext)),
  );

  server.registerTool(
    'get_review',
    {
      title: 'Collect a Premium review written in the background',
      description: [
        'Collects a review that check_argument returned with outcome pending (Premium deep reviews are written in the background and can take a few minutes).',
        `Pass the id from that result. The tool waits up to ${Math.round(REVIEW_WAIT_MS / 1000)} seconds; it returns the finished review (outcome checked), outcome on_site when only the site can show it (a text with several arguments), or outcome pending again with the same id while it is still being written.`,
        'Each call is free. After ten minutes it stops waiting and leaves the report link, where the review appears as soon as it is written. Sends no text.',
      ].join(' '),
      inputSchema: z.object({
        id: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]).describe('The pending.id from check_argument'),
      }),
      outputSchema: checkOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args, ctx) => getReview(session, args, callContext(ctx as unknown as HandlerContext)),
  );

  server.registerTool(
    'create_handoff_link',
    {
      title: 'Continue on BetweenArguments.com',
      description:
        "Creates a short-lived link that opens the given text in the BetweenArguments analyzer on the website with a mode preselected. Nothing is analyzed until the person presses the button there, and the site applies the limits of whoever is signed in. The link is for the person to open in their own browser, once, within the expiry given in the result (15 minutes today); it stops working after the first browser opens it, so the assistant must not fetch, open or preview it. Use it when the person wants to continue on the site, when the text is longer than this account's limit, or when they want a deep review this account cannot run here. The link carries texts up to 90,000 characters today, much longer than a check here; the site then applies the limits of whoever is signed in (a Premium account analyzes that much there).",
      inputSchema: z.object({
        text: z.string().min(1).describe('The passage to open on the site, verbatim.'),
        mode: mode.default('quick').describe('Mode to preselect on the site: quick, tone or deep.'),
      }),
      outputSchema: handoffOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (args, ctx) => createHandoffLink(session, args, callContext(ctx as unknown as HandlerContext)),
  );

  return server;
}

export function createServerFactory(options: SessionOptions = {}): () => McpServer {
  // One session for the process, so a rejected BA_TOKEN stays forgotten across connections.
  const session = createSession(options);
  return () => createServer(session);
}
