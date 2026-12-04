import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { runCli } from '../src/cli.ts';
import { credentialPath, readCredential, writeCredential } from '../src/credentials.ts';
import { API_TOKEN, MEMBER_TOKEN, startStub, type Stub } from './stub-api.ts';
import { VERSION } from '../src/version.ts';

let stub: Stub;
let dir: string;
before(async () => {
  stub = await startStub();
  dir = await mkdtemp(join(tmpdir(), 'ba-mcp-cli-'));
});
after(async () => {
  await stub.close();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => stub.reset());

let n = 0;
function io(extra: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), env: { BA_BASE_URL: stub.baseUrl, BA_CONFIG_DIR: join(dir, `c${n++}`), ...extra }, sleep: async () => {} },
  };
}

describe('cli', () => {
  it('connect prints the link and code, polls, and stores the token for the owner only', async () => {
    let polls = 0;
    stub.on('POST /connect/token', () => (++polls < 2
      ? { status: 202, body: { status: 'pending' } }
      : { status: 200, body: { status: 'approved', token: MEMBER_TOKEN, user: { name: 'Ada', token_name: 'MCP server on Linux' }, account: { tier: 'member' } } }));
    const t = io();
    assert.equal(await runCli(['connect'], t.io), 0);
    const printed = t.out.join('\n');
    assert.match(printed, /Open https:\/\/example\.test\/connect\?code=WDJB-MJHT/);
    assert.match(printed, /code WDJB-MJHT/);
    assert.match(printed, /Connected as Ada \(tier: member\)/);
    const stored = await readCredential(t.io.env);
    assert.equal(stored?.token, MEMBER_TOKEN);
    assert.equal(stored?.base_url, stub.baseUrl);
    if (process.platform !== 'win32') assert.equal((await stat(credentialPath(t.io.env))).mode & 0o777, 0o600);
    const start = stub.requests.find((r) => r.path === '/connect')!;
    assert.equal(start.body!.client, 'mcp');
    assert.match(String(start.body!.device_name), /^MCP server on /);
    assert.doesNotMatch(printed, /d{64}/, 'the device code stays secret');
  });

  it('connect accepts a device name', async () => {
    const t = io();
    await runCli(['connect', '--name', 'Work laptop'], t.io);
    assert.equal(stub.requests.find((r) => r.path === '/connect')!.body!.device_name, 'Work laptop');
  });

  it('connect stores nothing when the person cancels on the site', async () => {
    stub.on('POST /connect/token', () => ({ status: 403, body: { code: 'access_denied', message: 'The connection was cancelled.' } }));
    const t = io();
    assert.equal(await runCli(['connect'], t.io), 1);
    assert.match(t.err.join('\n'), /Not connected: The connection was cancelled\./);
    assert.equal(await readCredential(t.io.env), null);
  });

  it('status shows guest limits and the server nudge', async () => {
    const t = io();
    assert.equal(await runCli(['status'], t.io), 0);
    const printed = t.out.join('\n');
    assert.match(printed, /Credential: none \(guest\)/);
    assert.match(printed, /Text limit: 500 characters/);
    assert.match(printed, /Create a free account/);
  });

  it('status reports a revoked stored token', async () => {
    const t = io();
    await writeCredential({ token: 'bap_' + 'f'.repeat(64), base_url: stub.baseUrl, user_name: null, token_name: null, tier: null, connected_at: '' }, t.io.env);
    assert.equal(await runCli(['status'], t.io), 1);
    assert.match(t.err.join('\n'), /no longer valid/);
  });

  it('disconnect revokes the token on the server and removes it', async () => {
    const t = io();
    await writeCredential({ token: MEMBER_TOKEN, base_url: stub.baseUrl, user_name: 'Ada', token_name: null, tier: 'member', connected_at: '' }, t.io.env);
    assert.equal(await runCli(['disconnect'], t.io), 0);
    const revoke = stub.requests.find((r) => r.method === 'DELETE')!;
    assert.equal(revoke.headers.authorization, `Bearer ${MEMBER_TOKEN}`);
    assert.equal(await readCredential(t.io.env), null);
    assert.match(t.out.join('\n'), /revoked and removed/);
  });

  it('disconnect removes the local copy even when the server is unreachable', async () => {
    const t = io();
    await writeCredential({ token: MEMBER_TOKEN, base_url: 'http://127.0.0.1:9', user_name: null, token_name: null, tier: null, connected_at: '' }, t.io.env);
    assert.equal(await runCli(['disconnect'], t.io), 0);
    assert.match(t.err.join('\n'), /Could not revoke/);
    assert.equal(await readCredential(t.io.env), null);
  });

  it('disconnect does not try to revoke an API token', async () => {
    const t = io();
    await writeCredential({ token: API_TOKEN, base_url: stub.baseUrl, user_name: null, token_name: null, tier: 'api', connected_at: '' }, t.io.env);
    assert.equal(await runCli(['disconnect'], t.io), 0);
    assert.equal(stub.requests.filter((r) => r.method === 'DELETE').length, 0);
  });

  it('prints help and version, and rejects unknown commands', async () => {
    const t = io();
    assert.equal(await runCli(['--version'], t.io), 0);
    assert.equal(t.out[0], VERSION);
    assert.equal(await runCli(['--help'], t.io), 0);
    assert.match(t.out.join('\n'), /BA_TOKEN/);
    assert.equal(await runCli(['frobnicate'], t.io), 2);
  });
});
