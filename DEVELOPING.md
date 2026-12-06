# BetweenArguments MCP server: developer notes

For people working on this server. What it does and how to install it is in [README.md](README.md), which is also
the npm page.

The server is a *local* MCP server: the assistant app starts it on the user's computer and talks to it over
standard input and output (stdio), and the server calls the BetweenArguments plugin API over HTTPS. It is written in
TypeScript with the official MCP TypeScript SDK v2 (`@modelcontextprotocol/server`).

## Contents

1. [Build and run from source](#1-build-and-run-from-source)
2. [How results are shaped](#2-how-results-are-shaped)
3. [Automated tests](#3-automated-tests)
4. [Releasing](#4-releasing)
5. [Privacy](#5-privacy)
6. [Known limits](#6-known-limits)

## 1. Build and run from source

You need Node.js 20 or newer (22.18 or newer to run the tests).

```sh
git clone https://github.com/ThaKladd/betweenarguments-mcp.git
cd betweenarguments-mcp
npm install
npm run build          # writes dist/
node dist/cli.js --help
```

To try your build in an assistant, point the app at `node /path/to/betweenarguments-mcp/dist/cli.js` instead of
`npx -y betweenarguments-mcp`. In Claude Code (the name goes first, because `--env` takes every value after it up
to `--`):

```sh
claude mcp add betweenarguments --transport stdio --scope user -- node /path/to/betweenarguments-mcp/dist/cli.js
```

Or call the tools by hand, without an assistant, with the MCP Inspector:

```sh
npx @modelcontextprotocol/inspector node dist/cli.js
```

Settings are environment variables:

| Variable | Meaning |
| --- | --- |
| `BA_BASE_URL` | Defaults to `https://betweenarguments.com`. Point it at a test server while developing. |
| `BA_TOKEN` | Optional. A plugin token (`bap_…`) or an API token (`ba_…`). Takes precedence over a stored connection. |
| `BA_CONFIG_DIR` | Optional. Where `connect` stores the token. Defaults to `~/.config/betweenarguments` on Linux, `~/Library/Application Support/BetweenArguments` on macOS and `%APPDATA%\BetweenArguments` on Windows. |

`node dist/cli.js connect` connects an account (it prints a link and a code), `status` shows the account and its
limits, and `disconnect` revokes the token and deletes the local copy. Run them with the same `BA_BASE_URL` the
server uses: a stored token is only sent to the base URL it was created for. When a result asks the person to
connect, it shows the command for the way the server was started, including `BA_BASE_URL` and `BA_CONFIG_DIR`
when they are set.

## 2. How results are shaped

The server offers four tools:

| Tool | What it does | Changes anything? |
| --- | --- | --- |
| `check_argument` | Sends a passage and a mode (`quick`, `tone` or `deep`) and returns the strength rating, the "no argument to assess" explanation when that applies, likely fallacies with definitions and links, tone ratings, the deep review (bottom line, main claim, strengths, counts, severities, fixes, and for Premium the analysis method), and the link to the saved report. `shorten_to_fit` checks only the opening part, cut at a sentence boundary. | Uses one check of the account's allowance; saves the review for Free, Plus and Premium accounts. |
| `get_review` | Collects a Premium review that `check_argument` left `pending`: waits up to 45 seconds and returns the review, `on_site`, or `pending` again. Stops waiting after ten minutes and leaves the report link. | No. Marked read-only. |
| `get_account_status` | The account, its plan and limits, the next-plan offer and the list of plans. | No. Marked read-only. |
| `create_handoff_link` | A short-lived link that opens the text in the analyzer on the website. Nothing is analyzed until the person presses the button. The link opens once, so the tool description tells the assistant not to fetch or preview it. | Creates a link that expires. |

- **Two parts per result**: a short plain-text summary for the assistant, and the same information as structured
  data (`structuredContent`, with a declared output schema).
- **Limits come from the server.** Text length, waits, modes and allowances are never hardcoded; the server sends
  them with every answer, and the plan names come from its list of plans, read once per process.
- **Premium deep reviews** are written in the background: `check_argument` sends `"poll": true`, follows the review
  for up to 45 seconds with progress notifications, and otherwise returns `pending` with an id for `get_review`. A
  text with several arguments is reviewed on the site only, and the tool returns `on_site` with the link.
- **When a limit is hit**, the result starts with "Not checked:", gives the server's message and the numbers, and
  passes on the server's `upgrade` object as plain facts. Results contain no instructions aimed at the assistant and
  no sales copy of their own, and a successful check does not repeat the upgrade offer in its text.

## 3. Automated tests

```sh
npm test          # builds, then runs every test with Node's built-in test runner
npm run typecheck
npm run lint
```

The tests need no network. They start a small stub of the API inside the test process.

- `test/api.test.ts`: the API client sends `X-BA-Client: mcp/<version>` on every request and the token only where
  it belongs; error bodies, `Retry-After`, timeouts, unreachable servers, non-JSON answers; the device flow.
- `test/tools.test.ts`: every tool handler against stubbed HTTP: ratings, tone, deep, cached results, text too long
  with and without `shorten_to_fit`, cooldowns, locked modes, used-up allowances, every error in the contract,
  revoked tokens, progress, handoff links, Premium background reviews, the plan name and the connect command, and a
  check that results contain no wording aimed at the assistant.
- `test/cli.test.ts`: `connect`, `status`, `disconnect`, help and version.
- `test/credentials.test.ts`: config directories per platform, file permissions, which token is used when.
- `test/e2e.test.ts`: starts the built server as a child process and connects the official MCP client over stdio,
  with both the 2025-era `initialize` handshake and 2026-07-28 version negotiation.

`npm run smoke` runs the API client and the tool handlers against a live server. It needs `BA_BASE_URL` (and
optionally `BA_TOKEN`), so it never reaches production by accident.

## 4. Releasing

1. Change `version` in `package.json`, `src/version.ts` and both places in `server.json` (a test keeps them all
   equal), commit and tag (`v0.1.2`).
2. `npm pack --dry-run` shows exactly which files go out: `dist/`, `README.md`, `LICENSE`, `package.json`.
3. `npm publish`. It runs typecheck, lint and tests first (`prepublishOnly`).
4. `mcp-publisher publish` updates the listing in the official MCP Registry from `server.json` (after
   `mcp-publisher login github` as ThaKladd). The registry checks that the npm package's `mcpName` matches.

Notes:

- **Two-factor is required** to publish. With a passkey (such as Windows Hello) npm prints a link to approve in the
  browser instead of asking for a code; run the publish in a terminal where you can see that link while it waits.
- **The first release went through review.** npm put a placeholder `0.0.0-stage` on the new name and held 0.1.0
  for review before a staged release. `npm stage list betweenarguments-mcp` shows staged versions; approving one
  (`npm stage approve <id>`) asks for two-factor.
- **Official MCP Registry** (registry.modelcontextprotocol.io): listed as `io.github.ThaKladd/betweenarguments-mcp`
  from 0.1.1, published and active since 4 December 2026. The listing:
  https://registry.modelcontextprotocol.io/v0/servers?search=io.github.ThaKladd/betweenarguments-mcp `mcp-publisher` is a single binary from the releases of github.com/modelcontextprotocol/registry;
  `mcp-publisher validate` checks `server.json` without publishing.

The package is free and MIT-licensed. Plans are sold on the BetweenArguments site only; the API decides what an
account may do by its token.

## 5. Privacy

- **Requests go to `BA_BASE_URL` (betweenarguments.com by default) and nowhere else.** No analytics, telemetry or
  crash reporting, and no remote code.
- **`check_argument`** and **`create_handoff_link`** send the passage and the mode (the handoff without the token).
  `get_account_status` and `get_review` send no text.
- **`connect`** sends the client name `mcp` and a device name such as "MCP server on Linux" (the computer's name only
  with `--name`), then the device code while waiting.
- **Every request** carries `X-BA-Client: mcp/<version>` and, with a token, `Authorization: Bearer <token>`. No page
  URLs, file names, conversation contents, user names or machine details.
- **Stored on the computer**: the token from `connect`, the base URL it belongs to, the account's name and tier and
  the time, with owner-only permissions (file `0600`, folder `0700`).
- **The assistant app sees** the tool results, including the account's display name (never the email address).
- With a Free, Plus or Premium account, checked texts are saved to the account as reviews. Privacy policy:
  https://betweenarguments.com/privacy

## 6. Known limits

- **Tested by hand in Claude Code** (guest, Free and Premium, including a background deep review). Claude Desktop,
  Cursor, VS Code and Codex use the same protocol but have not been tried.
- **Windows file permissions**: `connect` sets mode `0600`, which Windows ignores; the file sits in the user's
  `%APPDATA%` folder, which other users cannot read by default. Not tested on Windows or macOS.
- **Tool timeouts**: a deep review can take two minutes, longer than some clients' default tool timeout (Codex: 60
  seconds). Progress notifications help only where the client asks for them. Premium reviews avoid this with
  `pending`.
- **Pending reviews are remembered per process**: after a restart, the ten-minute limit counts from the next call.
- **Text result format**: the MCP spec suggests repeating the structured JSON in a text block for old clients; this
  server puts a readable summary there instead.
- **Texts over the request size cap** (512 KB) get `413 request_too_large` without a limit; the server then reads
  the limit from `/me`, so `shorten_to_fit` still works.
- **Handoff links can be used up by link previews** in clients that unfurl links.
- **The assistant chooses the text**, and may paraphrase or shorten it despite the tool description.
