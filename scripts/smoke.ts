// Smoke test of the API client and the tool handlers against a live server.
//   BA_BASE_URL=http://localhost:8787 npm run smoke
//   BA_BASE_URL=https://your-test-server.example BA_TOKEN=bap_... npm run smoke
// BA_BASE_URL is required, so the script never reaches production by accident.
import { ApiError, createApiClient } from '../src/api.ts';
import { createSession } from '../src/session.ts';
import { checkArgument, createHandoffLink, getAccountStatus, getReview } from '../src/tools.ts';
import { CLIENT_NAME, VERSION } from '../src/version.ts';

const baseUrl = process.env.BA_BASE_URL;
if (!baseUrl) {
  console.error('Set BA_BASE_URL, for example BA_BASE_URL=http://localhost:8787 npm run smoke');
  process.exit(2);
}
const token = process.env.BA_TOKEN || null;
const api = createApiClient({ baseUrl, token, client: CLIENT_NAME, version: VERSION });
let failures = 0;

async function step(name: string, run: () => Promise<string>) {
  try {
    console.log(`ok   ${name}: ${await run()}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${error instanceof ApiError ? `${error.status} ${error.code}: ${error.message}` : String(error)}`);
  }
}

let firstChecked = false;
const sample = `Two people I know chose it. Therefore everyone will. (smoke ${Date.now()})`;

await step('GET /me', async () => {
  const me = await api.me();
  return `tier=${me.account.tier} max_length=${me.account.max_length} cooldown=${me.account.cooldown} retry_after=${me.account.retry_after} modes=${me.account.modes.join('/')} user=${me.user?.name ?? 'none'} plans=${me.plans.length} upgrade=${me.upgrade?.title ?? 'none'}`;
});

await step('POST /check quick', async () => {
  try {
    const result = await api.check(sample, 'quick');
    firstChecked = true;
    return `strength=${result.data.strength.label} fallacies=${result.data.fallacies.map((f) => f.slug).join(',') || 'none'} cached=${result.cached} report_url=${result.data.report_url ?? 'none'}`;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'cooldown') return `cooldown as expected for this tier (retry_after=${error.retryAfter})`;
    throw error;
  }
});

await step('POST /check same text again (cached)', async () => {
  if (!firstChecked) return 'skipped, the first check hit the wait';
  const result = await api.check(sample, 'quick');
  if (!result.cached) throw new Error('expected cached: true');
  return 'cached=true';
});

await step('POST /check tone (locked unless plus or api)', async () => {
  try {
    const result = await api.check(sample, 'tone');
    return `tone highlights=${result.data.tone?.highlights.length ?? 'none'}`;
  } catch (error) {
    if (error instanceof ApiError && ['plan_required', 'cooldown'].includes(error.code)) return `${error.code}: ${error.message}`;
    throw error;
  }
});

await step('POST /check too long', async () => {
  const me = await api.me();
  if (me.account.max_length === null) return 'skipped, no limit';
  try {
    await api.check('Because. '.repeat(Math.ceil((me.account.max_length + 10) / 9)), 'quick');
    throw new Error('expected text_too_long');
  } catch (error) {
    if (error instanceof ApiError && error.code === 'text_too_long') return `limit=${String(error.body.limit)} length=${String(error.body.length)} upgrade=${error.upgrade?.title ?? 'none'}`;
    throw error;
  }
});

await step('POST /handoff', async () => {
  const result = await api.handoff(sample, 'deep');
  return `url=${result.url} expires_in=${result.expires_in}`;
});

const session = createSession({ env: { BA_BASE_URL: baseUrl, BA_TOKEN: token ?? undefined, BA_CONFIG_DIR: '/nonexistent-smoke' } });
await step('tool get_account_status', async () => (await getAccountStatus(session)).content[0]!.text.split('\n').slice(0, 2).join(' | '));
await step('tool check_argument (cached text)', async () => {
  const result = await checkArgument(session, { text: sample });
  return `${String(result.structuredContent.outcome)} | ${result.content[0]!.text.split('\n')[0]}`;
});
await step('tool check_argument deep (Premium: background review, then get_review)', async () => {
  if ((await api.me()).account.tier !== 'premium') return 'skipped, not a Premium token';
  const first = await checkArgument(session, { text: `${sample} Because it said so.`, mode: 'deep' });
  const pending = first.structuredContent.pending as { id: number } | null;
  if (!pending) return `${String(first.structuredContent.outcome)} | ${first.content[0]!.text.split('\n')[0]}`;
  const collected = await getReview(session, { id: pending.id });
  return `pending id=${pending.id}, then ${String(collected.structuredContent.outcome)} | ${collected.content[0]!.text.split('\n')[0]}`;
});
await step('tool create_handoff_link', async () => (await createHandoffLink(session, { text: sample })).content[0]!.text.split('\n')[0]!);

console.log(failures ? `${failures} step(s) failed` : 'all steps passed');
process.exit(failures ? 1 : 0);
