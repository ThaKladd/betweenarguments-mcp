#!/usr/bin/env node
// betweenarguments-mcp: with no arguments it serves MCP over stdio. Subcommands manage the stored connection.
import { platform } from 'node:os';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { ApiError, createApiClient, isApiToken, normalizeBaseUrl, runDeviceFlow, type ApiClient } from './api.ts';
import { credentialPath, deleteCredential, readCredential, resolveCredential, writeCredential, type Env } from './credentials.ts';
import { connectCommandFor } from './session.ts';
import { accountLines, summarizeAccount, upgradeLines } from './tools.ts';
import { CLIENT_NAME, PACKAGE_NAME, VERSION } from './version.ts';

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Env;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const HELP = `${PACKAGE_NAME} ${VERSION}: BetweenArguments as tools for AI assistants (Model Context Protocol).

Usage:
  ${PACKAGE_NAME}              Serve MCP over stdio. AI clients start this for you.
  ${PACKAGE_NAME} connect [--name "Laptop"]  Connect your BetweenArguments account: prints a link and a code.
  ${PACKAGE_NAME} disconnect   Revoke and remove the stored connection.
  ${PACKAGE_NAME} status       Show which account is used and its limits.
  ${PACKAGE_NAME} --help | --version

Environment:
  BA_TOKEN       A plugin token (bap_...) or API token (ba_...). Used instead of the stored connection.
  BA_BASE_URL    Defaults to https://betweenarguments.com. For testing, for example http://localhost:8787.
  BA_CONFIG_DIR  Where the connection is stored. Defaults to your user config directory.

Without a token, checks run as a guest. Only the text and the mode you check are sent.`;

function api(io: CliIo, token: string | null): ApiClient {
  return createApiClient({ baseUrl: io.env.BA_BASE_URL, token, client: CLIENT_NAME, version: VERSION, fetch: io.fetch });
}

// The device name is shown on the approval page and in the account's list of connected apps.
// It names only the operating system, not the computer, unless the person passes --name.
function defaultDeviceName(): string {
  const os = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[platform() as string] ?? platform();
  return `MCP server on ${os}`;
}

async function connect(io: CliIo, args: string[]): Promise<number> {
  const baseUrl = normalizeBaseUrl(io.env.BA_BASE_URL);
  const nameIndex = args.indexOf('--name');
  const deviceName = nameIndex >= 0 && args[nameIndex + 1] ? args[nameIndex + 1]!.slice(0, 60) : defaultDeviceName();
  if (io.env.BA_TOKEN) io.err('Note: BA_TOKEN is set, and it is used instead of a stored connection while it is set.');

  const result = await runDeviceFlow({
    api: api(io, null),
    deviceName,
    signal: io.signal,
    sleep: io.sleep,
    onCode: (start) => {
      io.out(`To connect "${deviceName}" to your BetweenArguments account:`);
      io.out('');
      io.out(`  1. Open ${start.verification_url}`);
      io.out(`  2. Check that the page shows the code ${start.user_code}, then choose Connect.`);
      io.out('');
      io.out(`Waiting for approval (the request expires in ${Math.round(start.expires_in / 60)} minutes). Press Ctrl+C to cancel.`);
    },
  });

  if (result.outcome === 'cancelled') {
    io.err('Cancelled. Nothing was stored.');
    return 130;
  }
  if (result.outcome !== 'approved') {
    io.err(`Not connected: ${result.message}`);
    return 1;
  }
  const path = await writeCredential(
    {
      token: result.token,
      base_url: baseUrl,
      user_name: result.user?.name ?? null,
      token_name: result.user?.token_name ?? deviceName,
      tier: result.account?.tier ?? null,
      connected_at: new Date().toISOString(),
    },
    io.env,
  );
  io.out(`Connected${result.user?.name ? ` as ${result.user.name}` : ''}${result.account ? ` (tier: ${result.account.tier})` : ''}.`);
  io.out(`The token is stored in ${path}, readable only by you. Restarting your AI client is not needed.`);
  return 0;
}

async function disconnect(io: CliIo): Promise<number> {
  const stored = await readCredential(io.env);
  if (!stored) {
    io.out('No stored connection. Nothing to do.');
    if (io.env.BA_TOKEN) io.out('BA_TOKEN is set in this environment; remove it from your AI client configuration to stop using it.');
    return 0;
  }
  let revoked = false;
  if (isApiToken(stored.token)) {
    io.out('This is an API token; it is removed here but stays valid. Manage it on the site under your API settings.');
  } else {
    try {
      await createApiClient({ baseUrl: stored.base_url, token: stored.token, client: CLIENT_NAME, version: VERSION, fetch: io.fetch }).revoke(io.signal);
      revoked = true;
    } catch (error) {
      if (error instanceof ApiError && error.code === 'invalid_token') {
        revoked = true; // Already revoked on the site.
      } else {
        io.err(`Could not revoke the token on ${stored.base_url}: ${error instanceof Error ? error.message : String(error)}`);
        io.err('It is removed from this computer anyway. You can revoke it on the site under Account, Connected apps.');
      }
    }
  }
  await deleteCredential(io.env);
  io.out(revoked ? 'Disconnected. The token was revoked and removed from this computer.' : 'Removed the stored connection from this computer.');
  return 0;
}

async function status(io: CliIo): Promise<number> {
  const baseUrl = normalizeBaseUrl(io.env.BA_BASE_URL);
  const resolved = await resolveCredential(baseUrl, io.env);
  io.out(`Base URL: ${baseUrl}`);
  io.out(`Credential: ${resolved.source === 'env' ? 'BA_TOKEN environment variable' : resolved.source === 'stored' ? `stored connection (${credentialPath(io.env)})` : 'none (guest)'}`);
  if (resolved.skippedStoredFor) io.out(`A stored connection exists for ${resolved.skippedStoredFor}; it is not used with this base URL.`);
  try {
    const me = await api(io, resolved.token).me(io.signal);
    if (me.user) io.out(`Account: ${me.user.name}${me.user.token_name ? ` (connection "${me.user.token_name}")` : ''}`);
    for (const line of accountLines(summarizeAccount(me.account, me.plans ?? []))) io.out(line);
    for (const line of upgradeLines(me.upgrade, connectCommandFor(io.env, process.argv[1]))) io.out(line);
    return 0;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'invalid_token') {
      io.err(resolved.source === 'stored'
        ? `The stored connection is no longer valid (revoked or expired). Run \`${PACKAGE_NAME} connect\` again, or \`${PACKAGE_NAME} disconnect\` to remove it.`
        : 'The token in BA_TOKEN is not valid (unknown or revoked).');
      return 1;
    }
    io.err(`Could not read the status: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'connect':
        return await connect(io, rest);
      case 'disconnect':
        return await disconnect(io);
      case 'status':
        return await status(io);
      case '--version':
      case '-v':
        io.out(VERSION);
        return 0;
      case '--help':
      case '-h':
      case 'help':
        io.out(HELP);
        return 0;
      default:
        io.err(`Unknown command: ${command}\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === 'serve') {
    const { serveStdio } = await import('@modelcontextprotocol/server/stdio');
    const { createServerFactory } = await import('./server.ts');
    // Fail early on a bad base URL, with a message in the client's server log (stderr).
    normalizeBaseUrl(process.env.BA_BASE_URL);
    const handle = serveStdio(createServerFactory(), { onerror: (error) => console.error(`${PACKAGE_NAME}: ${error.message}`) });
    const stop = () => void handle.close().finally(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    console.error(`${PACKAGE_NAME} ${VERSION} serving MCP over stdio for ${normalizeBaseUrl(process.env.BA_BASE_URL)}`);
    return;
  }
  const controller = new AbortController();
  process.on('SIGINT', () => controller.abort());
  // `betweenarguments-mcp status | head -1` closes the pipe early; that is not an error.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit(process.exitCode ?? 0);
    throw error;
  });
  const code = await runCli(argv, {
    out: (line) => process.stdout.write(line + '\n'),
    err: (line) => process.stderr.write(line + '\n'),
    env: process.env,
    signal: controller.signal,
  });
  process.exitCode = code;
}

const invokedDirectly = (() => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? '')).href;
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(`${PACKAGE_NAME}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
