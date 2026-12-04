import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { configDir, credentialPath, deleteCredential, readCredential, resolveCredential, writeCredential } from '../src/credentials.ts';

const dirs: string[] = [];
after(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });
const tempEnv = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ba-mcp-'));
  dirs.push(dir);
  return { BA_CONFIG_DIR: join(dir, 'config') };
};
const credential = (base = 'http://localhost:8787') => ({ token: 'bap_' + 'a'.repeat(64), base_url: base, user_name: 'Ada', token_name: 'T', tier: 'member', connected_at: '2026-11-29T00:00:00Z' });

describe('credentials', () => {
  it('uses the usual config directory on each platform', () => {
    assert.equal(configDir({}, 'linux', '/home/u'), '/home/u/.config/betweenarguments');
    assert.equal(configDir({ XDG_CONFIG_HOME: '/x' }, 'linux', '/home/u'), '/x/betweenarguments');
    assert.equal(configDir({}, 'darwin', '/Users/u'), '/Users/u/Library/Application Support/BetweenArguments');
    assert.match(configDir({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32', 'C:\\Users\\u'), /BetweenArguments$/);
    assert.equal(configDir({ BA_CONFIG_DIR: '/custom' }, 'linux', '/home/u'), '/custom');
  });

  it('stores the token readable by the owner only', { skip: process.platform === 'win32' }, async () => {
    const env = await tempEnv();
    const path = await writeCredential(credential(), env);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(env.BA_CONFIG_DIR)).mode & 0o777, 0o700);
    assert.deepEqual(await readCredential(env), credential());
  });

  it('tightens the mode of an existing file', { skip: process.platform === 'win32' }, async () => {
    const env = await tempEnv();
    await writeCredential(credential(), env);
    await writeFile(credentialPath(env), '{}', { mode: 0o644 });
    const { chmod } = await import('node:fs/promises');
    await chmod(credentialPath(env), 0o644);
    await writeCredential(credential(), env);
    assert.equal((await stat(credentialPath(env))).mode & 0o777, 0o600);
  });

  it('prefers BA_TOKEN, then the stored token for the same base URL only', async () => {
    const env = await tempEnv();
    assert.deepEqual(await resolveCredential('http://localhost:8787', env), { token: null, source: 'none', baseUrl: 'http://localhost:8787', skippedStoredFor: null });
    await writeCredential(credential(), env);
    assert.equal((await resolveCredential('http://localhost:8787', env)).source, 'stored');
    const other = await resolveCredential('https://betweenarguments.com', env);
    assert.equal(other.token, null);
    assert.equal(other.skippedStoredFor, 'http://localhost:8787');
    const fromEnv = await resolveCredential('http://localhost:8787', { ...env, BA_TOKEN: 'ba_' + 'c'.repeat(64) });
    assert.equal(fromEnv.source, 'env');
  });

  it('deletes and tolerates a missing or broken file', async () => {
    const env = await tempEnv();
    assert.equal(await deleteCredential(env), false);
    await writeCredential(credential(), env);
    await writeFile(credentialPath(env), 'not json');
    assert.equal(await readCredential(env), null);
    assert.equal(await deleteCredential(env), true);
  });
});
