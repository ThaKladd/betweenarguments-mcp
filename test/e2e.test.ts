// End to end: a real MCP client starts the built server over stdio (node dist/cli.js), the server
// talks to an in-process stub of the API. Run `npm run build` first (`npm test` does).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { account, checkData, MEMBER_TOKEN, METHOD, pendingBody, PREMIUM_TOKEN, startStub, type Stub } from './stub-api.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'dist', 'cli.js');

let stub: Stub;
let dir: string;
before(async () => {
  assert.ok(existsSync(cli), 'dist/cli.js is missing; run npm run build');
  stub = await startStub();
  dir = await mkdtemp(join(tmpdir(), 'ba-mcp-e2e-'));
});
after(async () => {
  await stub.close();
  await rm(dir, { recursive: true, force: true });
});

const baseEnv = (): Record<string, string> => ({ PATH: process.env.PATH ?? '', BA_BASE_URL: stub.baseUrl, BA_CONFIG_DIR: join(dir, 'config') });

for (const negotiation of ['legacy', 'auto'] as const) {
  describe(`over stdio (${negotiation === 'legacy' ? '2025-era initialize' : 'version negotiation auto'})`, () => {
    let client: Client;

    before(async () => {
      client = new Client({ name: 'e2e', version: '1.0.0' }, { versionNegotiation: { mode: negotiation } });
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: baseEnv(), stderr: 'ignore' }));
    });
    after(async () => {
      await client.close();
    });

    it('lists the four tools with titles, schemas and annotations', async () => {
      const { tools } = await client.listTools();
      const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
      assert.deepEqual(Object.keys(byName).sort(), ['check_argument', 'create_handoff_link', 'get_account_status', 'get_review']);
      assert.equal(byName.get_account_status!.annotations?.readOnlyHint, true);
      assert.equal(byName.get_review!.annotations?.readOnlyHint, true);
      assert.deepEqual(byName.get_review!.inputSchema.required, ['id']);
      assert.equal(byName.check_argument!.annotations?.readOnlyHint, false);
      assert.deepEqual(byName.check_argument!.inputSchema.required, ['text']);
      assert.ok(byName.check_argument!.outputSchema, 'check_argument has an output schema');
      for (const tool of tools) assert.ok(tool.title && tool.description && tool.description.length > 80, tool.name);
    });

    it('check_argument returns text and structured content', async () => {
      const result = await client.callTool({ name: 'check_argument', arguments: { text: 'Two people chose it. Therefore everyone will.' } });
      assert.notEqual(result.isError, true);
      const text = (result.content as { type: string; text: string }[])[0]!.text;
      assert.match(text, /Reasoning strength: Limited/);
      assert.equal((result.structuredContent as { outcome: string }).outcome, 'checked');
      const request = stub.requests.findLast((r) => r.path === '/check')!;
      assert.match(String(request.headers['x-ba-client']), /^mcp\/\d+\.\d+\.\d+$/);
      assert.equal(request.headers.authorization, undefined);
    });

    it('get_account_status returns the guest account', async () => {
      const result = await client.callTool({ name: 'get_account_status', arguments: {} });
      assert.equal((result.structuredContent as { account: { tier: string } }).account.tier, 'guest');
    });

    it('create_handoff_link returns a link', async () => {
      const result = await client.callTool({ name: 'create_handoff_link', arguments: { text: 'Some text.', mode: 'deep' } });
      assert.equal((result.structuredContent as { url: string }).url, 'https://example.test/open/abc');
    });

    it('rejects a bad mode through the input schema', async () => {
      const result = await client.callTool({ name: 'check_argument', arguments: { text: 'x', mode: 'loud' } });
      assert.equal(result.isError, true);
    });
  });
}

describe('over stdio with BA_TOKEN', () => {
  it('sends the token', async () => {
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: { ...baseEnv(), BA_TOKEN: MEMBER_TOKEN }, stderr: 'ignore' }));
    try {
      const result = await client.callTool({ name: 'get_account_status', arguments: {} });
      assert.equal((result.structuredContent as { account: { tier: string } }).account.tier, 'member');
      assert.equal(stub.requests.at(-1)!.headers.authorization, `Bearer ${MEMBER_TOKEN}`);
    } finally {
      await client.close();
    }
  });
});

describe('over stdio with a Premium token', () => {
  it('collects a background review and returns pending and on_site results that match the output schema', { timeout: 20_000 }, async () => {
    const client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli], env: { ...baseEnv(), BA_TOKEN: PREMIUM_TOKEN }, stderr: 'ignore' }));
    try {
      stub.on('POST /check', () => ({ status: 202, body: pendingBody(200, { retry_after: 1 }) }));
      stub.on('GET /reviews/:id', () => ({ status: 200, body: { data: checkData({ mode: 'deep', deep: { bottom_line: 'B.', method: METHOD }, report_url: 'https://example.test/notebook/200' }), cached: false, account: account('premium'), upgrade: null } }));
      const done = await client.callTool({ name: 'check_argument', arguments: { text: 'x', mode: 'deep' } });
      assert.notEqual(done.isError, true);
      const out = done.structuredContent as { outcome: string; result: { deep: { method: { key: string } } } };
      assert.equal(out.outcome, 'checked');
      assert.equal(out.result.deep.method.key, 'toulmin');

      stub.on('GET /reviews/:id', () => ({ status: 200, body: { data: null, on_site: { reason: 'several_arguments', message: 'Two arguments.', report_url: 'https://example.test/notebook/201' }, account: account('premium'), upgrade: null } }));
      const onSite = await client.callTool({ name: 'get_review', arguments: { id: 201 } });
      assert.notEqual(onSite.isError, true);
      assert.equal((onSite.structuredContent as { outcome: string }).outcome, 'on_site');

      stub.on('GET /reviews/:id', () => ({ status: 404, body: { code: 'not_found', message: 'No such review.' } }));
      const missing = await client.callTool({ name: 'get_review', arguments: { id: '202' } });
      assert.equal(missing.isError, true);
      assert.equal(stub.requests.at(-1)!.path, '/reviews/202');
    } finally {
      await client.close();
      stub.reset();
    }
  });
});
