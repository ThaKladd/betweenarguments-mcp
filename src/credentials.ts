// Where the token comes from: the BA_TOKEN environment variable, or a credential stored by `connect`.
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface StoredCredential {
  token: string;
  base_url: string;
  user_name: string | null;
  token_name: string | null;
  tier: string | null;
  connected_at: string;
}

export type Env = Record<string, string | undefined>;

/** The per-user config directory: BA_CONFIG_DIR, else the platform's usual place. */
export function configDir(env: Env = process.env, platform: NodeJS.Platform = process.platform, home: string = homedir()): string {
  if (env.BA_CONFIG_DIR) return env.BA_CONFIG_DIR;
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'BetweenArguments');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'BetweenArguments');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'betweenarguments');
}

export function credentialPath(env: Env = process.env): string {
  return join(configDir(env), 'mcp-credential.json');
}

export async function readCredential(env: Env = process.env): Promise<StoredCredential | null> {
  let raw: string;
  try {
    raw = await readFile(credentialPath(env), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StoredCredential>;
    if (typeof parsed.token !== 'string' || typeof parsed.base_url !== 'string') return null;
    return {
      token: parsed.token,
      base_url: parsed.base_url,
      user_name: parsed.user_name ?? null,
      token_name: parsed.token_name ?? null,
      tier: parsed.tier ?? null,
      connected_at: parsed.connected_at ?? '',
    };
  } catch {
    return null;
  }
}

/** Writes the credential readable and writable by the owner only (0600, directory 0700). */
export async function writeCredential(credential: StoredCredential, env: Env = process.env): Promise<string> {
  const dir = configDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = credentialPath(env);
  await writeFile(path, JSON.stringify(credential, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  // writeFile keeps the mode of an existing file, so set it again.
  await chmod(path, 0o600);
  return path;
}

export async function deleteCredential(env: Env = process.env): Promise<boolean> {
  const path = credentialPath(env);
  try {
    await rm(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export type TokenSource = 'env' | 'stored' | 'none';

export interface ResolvedCredential {
  token: string | null;
  source: TokenSource;
  baseUrl: string;
  /** Set when a stored credential exists but belongs to another base URL, so it is not sent. */
  skippedStoredFor: string | null;
}

/**
 * BA_TOKEN wins. Otherwise the stored credential is used, but only for the base URL it was created for,
 * so a production token is never sent to a test server and the other way round.
 */
export async function resolveCredential(baseUrl: string, env: Env = process.env): Promise<ResolvedCredential> {
  const fromEnv = env.BA_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: 'env', baseUrl, skippedStoredFor: null };
  const stored = await readCredential(env);
  if (!stored) return { token: null, source: 'none', baseUrl, skippedStoredFor: null };
  if (stored.base_url !== baseUrl) return { token: null, source: 'none', baseUrl, skippedStoredFor: stored.base_url };
  return { token: stored.token, source: 'stored', baseUrl, skippedStoredFor: null };
}
