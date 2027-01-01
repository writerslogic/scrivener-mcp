# MCP Client Setup

Copy-paste configuration for connecting scrivener-mcp to common MCP clients. All clients use
**stdio** transport — you only need a `command` and `args`.

Use stable Node.js 22.12.0 or newer; Node 24.24.0 or a newer Node 24 patch is recommended. Releases
without the current security patches (older than 22.24.0 on Node 22, 24.24.0 on Node 24, 26.15.1 on
Node 26, and every Node 23 or 25) still run, and setup prefers a patched Node when it finds one and
warns otherwise. See the
[runtime policy](forward-compatibility.md#runtime-and-dependency-changes).

## Quick setup (recommended)

The setup tool finds your installed AI apps, adds Scrivener MCP to each one, and then starts the
server once to prove it works:

```bash
npx --package scrivener-mcp scrivener-setup
```

It supports Claude Desktop, the ChatGPT desktop app and Codex, Claude Code, Cursor, VS Code, LM
Studio, BoltAI, and Grok Build, and opens an install dialog for Raycast. What it does for you:

- **Fixes PATH problems.** Apps on macOS do not see your shell's PATH, which is the usual reason a
  server "fails to start". The tool writes the full path to `npx` and the matching PATH into each
  config.
- **Repairs old entries.** An older `npx scrivener-mcp` entry is updated instead of skipped.
- **Preserves settings and saves backups.** Other servers and settings are kept, and the previous
  bytes are backed up beside the file before an atomic replacement. Invalid JSON is left untouched.
- **Checks the result.** `npx --package scrivener-mcp scrivener-setup --check` reports each app's
  state and runs the start-up test without changing anything.

Useful options: `--client cursor` (one app only), `--remove`, `--links` (one-click install links),
`--print` (the JSON for manual setup), `--yes` (no questions), and `--json` (for scripts).

Close configuration editors while running setup. Setup rechecks the original file immediately
before replacement and refuses detected concurrent changes, but external programs do not share an
atomic compare-and-swap protocol. The automatic npm postinstall uses the same writer and preserves
existing Scrivener entries; explicit setup can repair them.

Configuration files must be regular UTF-8 files no larger than 1 MiB; symlinks are refused. Keep a
manual copy before replacing a symlink with a regular file. Successful updates retain three backups
with generated timestamp-and-UUID names `<config>.scrivener-backup-*`, including the backup reported
by the latest update. Legacy or manually named backups are left alone. To restore,
close the client and copy the chosen backup over its configuration file. Failed updates keep any
completed backup; incomplete staging files are removed when cleanup succeeds. After a killed process,
check the configuration and backups, then remove leftover `<config>.scrivener-tmp-*` files only after
all setup processes have stopped. Retrying setup rereads the current configuration. File contents are
synced before publication; power-loss durability across all filesystems has not been established.

If a source checkout has no built setup code when postinstall runs, automatic configuration is
skipped with a message. Finish the build, then run the setup command above.

### No Node.js installed?

On a Mac without a usable Node.js installation, run the one-line installer. It accepts an existing
stable runtime only if it meets the range and Node-API requirement above and has npx. Otherwise it
downloads the official Node.js build into `~/.scrivener-mcp/node`, checks its SHA-256, and needs no
administrator password:

```bash
curl -fsSL https://raw.githubusercontent.com/writerslogic/scrivener-mcp/main/scripts/bootstrap-mac.sh | sh
```

Add `-s -- --check` after `sh` to check instead of change. Remove the private runtime at any time by
deleting `~/.scrivener-mcp/node`.

## Standard server snippet

This is the config block every client needs. The wizard uses `npx` so you always get the latest
published version without a global install:

```json
{
	"mcpServers": {
		"scrivener": {
			"command": "npx",
			"args": ["scrivener-mcp"]
		}
	}
}
```

If you installed globally (`npm install -g scrivener-mcp`), you can use the binary directly:

```json
{
	"mcpServers": {
		"scrivener": {
			"command": "scrivener-mcp",
			"args": []
		}
	}
}
```

For local development from a git checkout, point at the built entry file:

```json
{
	"mcpServers": {
		"scrivener": {
			"command": "node",
			"args": ["/absolute/path/to/scrivener-mcp/dist/index.js"]
		}
	}
}
```

Run `npm run build` in the repo before using the local path.

Server startup alone does not establish native C2PA coverage. Activate the `credentials` skill and
call `c2pa_capabilities` to inspect the installed SDK. The new per-format/platform native matrix is
still pending; [Content Credentials](content-credentials.md) records setup, mode limits and the
evidence required before claiming support.

---

## Codex (local fork)

Build the checkout with `npm ci --ignore-scripts` and `npm run build`. If native dependencies need a
binary for your Node version, run `npm rebuild @photostructure/sqlite`. The launcher keeps the server's
cache/database working directory in the checkout.

Add this block to `~/.codex/config.toml`, adjusting both absolute paths:

```toml
[mcp_servers.scrivener]
command = 'C:\path\to\node.exe'
args = ['C:\Coding\scrivener-mcp\scripts\codex-launcher.mjs']
startup_timeout_sec = 60

[mcp_servers.scrivener.env]
SCRIVENER_MCP_EAGER_TOOLS = "1"
SCRIVENER_QUIET = "true"
SCRIVENER_SKIP_SETUP = "true"
```

On macOS/Linux, use the corresponding absolute paths instead. Restart Codex after changing the
configuration. Eager registration makes document tools available during the initial handshake,
including on clients that do not refresh a changed tool list
([upstream issue #50](https://github.com/writerslogic/scrivener-mcp/issues/50)).

## Claude Desktop

### Config file location

| Platform | Path                                                              |
| -------- | ----------------------------------------------------------------- |
| macOS    | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows  | `%APPDATA%\Claude\claude_desktop_config.json`                     |
| Linux    | `~/.config/claude/claude_desktop_config.json`                     |

On Windows, Claude Desktop keeps a private copy of this file once it has saved its own settings:
`%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude_desktop_config.json`.
When that copy exists, edit it instead. `scrivener-setup` picks the right one.

### Example

Merge the `scrivener` entry into the existing `mcpServers` object (create the file if it does not
exist):

```json
{
	"mcpServers": {
		"scrivener": {
			"command": "npx",
			"args": ["scrivener-mcp"]
		}
	}
}
```

### Verify

1. **Quit and restart** Claude Desktop (MCP servers load only at startup).
2. Open a new chat and ask: **"What Scrivener tools do you have?"**
3. You should see the 14 project tools plus `list_skills`, `use_skill` and `read_result` (17 startup tools total).
   These include `open_project`, `get_structure`, `refresh_project`, `close_project`, and
   `discover_projects`.

---

## Claude Code

### Config file location

Claude Code reads MCP servers from dedicated MCP config files — **not** from `settings.json`:

| Scope               | Path                                          |
| ------------------- | --------------------------------------------- |
| User (all projects) | `~/.claude.json` (top-level `mcpServers` key) |
| Project             | `.mcp.json` in your project root              |

> **Note:** `~/.claude/settings.json` and `.claude/settings.json` are for permissions, hooks, and
> other settings. Putting `mcpServers` there has no effect.

The CLI writes to the correct file automatically:

```bash
claude mcp add scrivener -- npx scrivener-mcp
```

### Example (project scope)

Create `.mcp.json` in your project root:

```json
{
	"mcpServers": {
		"scrivener": {
			"command": "npx",
			"args": ["scrivener-mcp"]
		}
	}
}
```

For user-wide setup, add the same `scrivener` entry under the top-level `mcpServers` key in
`~/.claude.json`.

### Verify

1. Start a new Claude Code session in the configured project (config is read at session start).
2. Run `/mcp` to confirm the server is connected, or ask: **"What Scrivener tools do you have?"**
3. You should see the 14 project tools plus `list_skills`, `use_skill` and `read_result` (17 startup tools total).
   These include `open_project`, `get_structure`, `refresh_project`, `close_project`, and
   `discover_projects`.

---

## Cursor

Cursor supports MCP via a project config file or a global config written by `scrivener-setup`.

### Project-level (recommended)

Create or edit `.cursor/mcp.json` in your project root:

```json
{
	"mcpServers": {
		"scrivener": {
			"command": "npx",
			"args": ["scrivener-mcp"]
		}
	}
}
```

### Global config

Cursor reads `~/.cursor/mcp.json` for every project. `npx --package scrivener-mcp scrivener-setup`
writes it for you, or paste the `mcpServers.scrivener` snippet above into that file yourself.

### Verify

1. Reload the Cursor window (**Developer: Reload Window**) or restart Cursor.
2. In Agent or Chat, ask: **"What Scrivener tools do you have?"**
3. Confirm the server connects and lists the startup tools.

---

## VS Code (GitHub Copilot MCP)

VS Code 1.99+ supports MCP through a workspace or user `mcp.json` file.

### Config file location

| Scope     | Path                                                                                          |
| --------- | --------------------------------------------------------------------------------------------- |
| Workspace | `.vscode/mcp.json` in your project root                                                       |
| User      | VS Code user profile `mcp.json` (see **MCP: Open User Configuration** in the Command Palette) |

### Example (workspace)

Create `.vscode/mcp.json`:

```json
{
	"servers": {
		"scrivener": {
			"type": "stdio",
			"command": "npx",
			"args": ["scrivener-mcp"]
		}
	}
}
```

Some older clients used a top-level `mcpServers` key instead of `servers`. VS Code 1.99+ expects the
`servers` format shown above.

### Verify

1. Reload the VS Code window.
2. Open Copilot Chat and ask: **"What Scrivener tools do you have?"**
3. Confirm tools are listed and `open_project` works with a `.scriv` path.

---

## Optional environment variables

Pass env vars through your client config when needed:

```json
{
	"mcpServers": {
		"scrivener": {
			"command": "npx",
			"args": ["scrivener-mcp"],
			"env": {
				"LOG_LEVEL": "ERROR",
				"ANTHROPIC_API_KEY": "sk-ant-..."
			}
		}
	}
}
```

| Variable             | Purpose                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `LOG_LEVEL`          | Reduce log noise (`ERROR` recommended if you see JSON parse errors on old versions)                                                              |
| `ANTHROPIC_API_KEY`  | Enable AI-powered features with Claude (preferred chat provider)                                                                                 |
| `OPENAI_API_KEY`     | Enable provider-backed AI features with OpenAI; semantic indexing/scoring is local, but `semantic_search` still needs a configured chat provider |
| `OPENROUTER_API_KEY` | Enable AI-powered features via OpenRouter (any model in its catalog via `OPENROUTER_MODEL`)                                                      |
| `AI_PROVIDER`        | Chat provider when several keys are set (`anthropic`, `openai`, or `openrouter`)                                                                 |

Core read/write/search tools work without API keys. See
[Getting Started](./getting-started.md#environment-variables) for the full list.

---

## Troubleshooting

- **Server not listed:** Restart the client after editing config. MCP configs are read at startup.
- **JSON errors in Claude Desktop:** Update to scrivener-mcp v0.5.0+ or set `LOG_LEVEL=ERROR`. See
  [Troubleshooting](./troubleshooting.md).
- **Wizard did not find your client:** Use the manual snippets above for your platform.

For more help, see [Getting Started](./getting-started.md) and
[Troubleshooting](./troubleshooting.md).

---

## BoltAI

BoltAI keeps its servers in `~/.boltai/mcp.json`.
`npx --package scrivener-mcp scrivener-setup --client boltai` writes the entry. After it runs, open
**Settings > Plugins**, click the **...** menu, and choose **Reload Config**. You can also choose
**Import from Claude** or **Import from Cursor** in the same menu to copy servers you already set up
there.

## Grok Build

Grok Build, xAI's terminal agent, keeps its servers in `~/.grok/config.toml` (or
`$GROK_HOME/config.toml`). `npx --package scrivener-mcp scrivener-setup --client grok` adds a
`[mcp_servers.scrivener]` table and leaves the rest of the file, comments included, as it was. To paste it yourself, `--print --client grok` prints
the table. Start a
new `grok` session, then run `grok mcp doctor scrivener` to confirm it connects. Grok Build also reads
the servers in `~/.claude.json` and a project's `.mcp.json`, so a Claude Code setup may already show
up there. The Grok app and the xAI API need a remote server: see
[Remote clients over HTTP](#remote-clients-over-http).

## ChatGPT desktop app and Codex

The ChatGPT desktop app, the Codex CLI and the Codex IDE extension share one file,
`~/.codex/config.toml` (or `$CODEX_HOME/config.toml`).
`npx --package scrivener-mcp scrivener-setup --client codex` adds a `[mcp_servers.scrivener]` table
and leaves the rest of the file, comments included, as it was; `--print --client codex` prints the
table to paste yourself. Quit the ChatGPT app and reopen it, or start a new `codex` session, then
run `codex mcp list` to confirm it shows scrivener. ChatGPT on the web does not read this file.

## LM Studio

LM Studio reads `~/.lmstudio/mcp.json` (the **Edit mcp.json** button in its Program tab opens the
same file). Use `npx --package scrivener-mcp scrivener-setup --client lm-studio`, or
`npx --package scrivener-mcp scrivener-setup --links` for a one-click `lmstudio://` link.

## Raycast

Raycast stores servers in its own database, so there is no file to edit.
`npx --package scrivener-mcp scrivener-setup --client raycast` opens Raycast's **Install Server**
dialog with everything filled in. Click **Install** there. Raycast runs servers with the PATH from
your default shell, so `npx` must work in a new Terminal window.

## VS Code

VS Code uses a different file format from the other apps: a top-level `servers` key and an explicit
`"type": "stdio"`. The setup tool handles this and writes to
`~/Library/Application Support/Code/User/mcp.json` on a Mac. By hand, run `code --add-mcp` with the
JSON from `npx --package scrivener-mcp scrivener-setup --links`.

## Remote clients over HTTP

Clients that run in the cloud, such as the Grok app and the xAI API, cannot start a program on your
Mac. For them, run the server in HTTP mode and give the client an HTTPS address that reaches it:

```bash
npx scrivener-mcp --http            # listens on http://127.0.0.1:3917/mcp
```

- **Access token.** Every request must carry a token. The first start creates one in
  `~/.scrivener-mcp/http-token` (owner-only), or set `SCRIVENER_MCP_TOKEN` (32 to 256 letters,
  digits, `-` or `_`). Send it as `Authorization: Bearer <token>`. A client that cannot set headers
  can use `/mcp/<token>` as the URL instead; that puts the token in the address, so treat the whole
  URL as a password.
- **Reaching it from the internet.** The server listens only on this Mac. Put an HTTPS tunnel in
  front of it, for example `cloudflared tunnel --url http://127.0.0.1:3917`, and allow the tunnel's
  hostname, which the server otherwise rejects to block DNS rebinding:
  `npx scrivener-mcp --http --allowed-host your-name.trycloudflare.com`. The client URL is then
  `https://your-name.trycloudflare.com/mcp`. If a request is refused with `Invalid Host: <name>`,
  allow exactly that name.
- **Options.** `--port N` (or `SCRIVENER_MCP_PORT`), `--host ADDR` to listen on another interface,
  `--allowed-origin NAME` for a browser client on another site.
- **Sign-in for connector apps.** Apps such as the Grok app add a server by URL and sign in with
  OAuth instead of a token. Start the server with its public address,
  `npx scrivener-mcp --http --public-url https://your-name.trycloudflare.com`, and add
  `https://your-name.trycloudflare.com/mcp` as a custom connector. When the app opens its sign-in
  page, the terminal asks you to allow it; check that the code it shows matches the page. With
  `--public-url` the `/mcp/<token>` form is turned off. Draftbridge runs this for you with
  `--control stdio`, answering sign-in requests in its own window.

Anyone with the URL and token can read and edit the projects this server can reach while it runs.
Stop the server when you are done, and delete `~/.scrivener-mcp/http-token` to revoke the token.

## One-click install links

`npx --package scrivener-mcp scrivener-setup --links` prints ready-made links for Cursor, LM Studio,
and Raycast, plus the `code --add-mcp` command for VS Code, each containing the full path to `npx`
on your machine. A link only opens the app's own install dialog and cannot install or repair
Node.js. If a link opens but the server fails to start, run the one-line installer above.

If you installed the Draftbridge app, you do not need Node.js at all. The app carries its own
runtime, and you can generate links that point at it:

```bash
npx --package scrivener-mcp scrivener-setup --links \
  --node "/Applications/Draftbridge.app/Contents/Resources/runtime/bin/node" \
  --script "/Applications/Draftbridge.app/Contents/Resources/server/dist/index.js"
```

The same `--node` and `--script` options work with `--print` and with the setup itself.
