# BetweenArguments MCP server

Lets AI assistants such as Claude, ChatGPT, Cursor or Copilot check the reasoning of a passage with
[BetweenArguments.com](https://betweenarguments.com). Ask your assistant to check an argument, and it gets back a
strength rating, the likely logical fallacies with plain definitions and links, and, on plans that include them,
tone ratings and a deep review with suggested fixes.

It is not a fact checker: it rates how well the reasons support the conclusion, assuming the premises are true.

Works at once without an account. Needs Node.js 20 or newer.

## Install

**Claude Code**

```sh
claude mcp add betweenarguments --transport stdio --scope user -- npx -y betweenarguments-mcp
```

**Claude Desktop, Cursor, Gemini CLI and most other apps** use an `mcpServers` block in their settings file
(Claude Desktop: Settings → Developer → Edit Config; Cursor: `~/.cursor/mcp.json`). Add this and restart the app:

```json
{
  "mcpServers": {
    "betweenarguments": {
      "command": "npx",
      "args": ["-y", "betweenarguments-mcp"]
    }
  }
}
```

**VS Code with Copilot**: the same block with `"type": "stdio"` added, in a workspace `.mcp.json`.

**OpenAI Codex CLI and the ChatGPT desktop app** (`~/.codex/config.toml`):

```toml
[mcp_servers.betweenarguments]
command = "npx"
args = ["-y", "betweenarguments-mcp"]
tool_timeout_sec = 200   # deep reviews can take two minutes
```

Then ask, for example: *"Check the reasoning in this paragraph: …"*

## Connect your account (optional)

Without an account you get quick checks of short passages. To use a Free, Plus or Premium account, run once in a
terminal:

```sh
npx -y betweenarguments-mcp connect
```

It prints a link and a code. Open the link, check that the page shows the same code, sign in or register, and
choose Connect. The assistant uses the account from its next check; no restart is needed.

```sh
npx -y betweenarguments-mcp status       # which account is used and its limits
npx -y betweenarguments-mcp disconnect   # revoke the connection and remove it from this computer
```

You can also see and revoke connections on the site under Account → Connected apps.

## Tools

| Tool | What it does |
| --- | --- |
| `check_argument` | Checks a passage in `quick`, `tone` or `deep` mode. Returns the strength rating, likely fallacies and, by plan, tone ratings and the deep review. `shorten_to_fit` checks only the opening part when the text is over the limit. |
| `get_review` | Collects a Premium deep review that is still being written. Costs nothing. |
| `get_account_status` | Shows the account's plan, limits, the wait until the next check and deep reviews left. Sends no text. |
| `create_handoff_link` | Opens the text in the analyzer on the website, for longer texts or to continue there. Nothing is analyzed until you press the button on the site. |

## Plans

| | Text per check | Wait between checks | Modes |
| --- | --- | --- | --- |
| No account | 500 characters | 5 minutes | quick |
| Free account | 2,400 characters | 1 minute | quick; reviews saved to your account |
| Plus | 6,000 characters | 20 seconds | quick, tone, 30 deep reviews a month |
| Premium | 6,000 characters (90,000 on the site) | 20 seconds | quick, tone, 90 deep reviews a month, each with the analysis method that fits the text |
| API access | 6,000 characters | none | quick, tone; 1,000 checks a month |

These are today's values; the server always uses the site's current ones. Plans are bought on
[betweenarguments.com](https://betweenarguments.com), not through this package. The package itself is free.

## Privacy

- Text is sent only when the assistant calls `check_argument` or `create_handoff_link`, and only the passage and
  the mode, to betweenarguments.com. Nothing else: no analytics, telemetry or crash reports.
- The connection token is stored on your computer with owner-only permissions; nothing else is stored.
- With a Free, Plus or Premium account, checked texts are saved as reviews in your account.
- Your assistant app may send tool results to its AI provider, under that app's own privacy terms.

Full policy: https://betweenarguments.com/privacy

## Settings

| Variable | Meaning |
| --- | --- |
| `BA_TOKEN` | Optional. An API token (`ba_…`) or plugin token (`bap_…`), used instead of a connected account. |
| `BA_CONFIG_DIR` | Optional. Where `connect` stores the token. Defaults to your user config folder. |
| `BA_BASE_URL` | Optional. Defaults to `https://betweenarguments.com`. |

## License

MIT
