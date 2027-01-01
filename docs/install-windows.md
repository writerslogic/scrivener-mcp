# Install on Windows

There are two ways to connect your AI apps to Scrivener on Windows. Both use the same server.

|                                              | Draftbridge app                | Free command-line setup |
| -------------------------------------------- | ------------------------------ | ----------------------- |
| Cost                                         | $9.99, one time                | Free                    |
| Setup                                        | Open the app and click Connect | PowerShell, below       |
| Node.js                                      | Included                       | You install it          |
| Repairs a connection after an AI app updates | One click                      | Run the setup again     |

## Get the Draftbridge app

You need Windows 10 or 11, 64-bit (x64), and an AI app such as Claude Desktop, ChatGPT, Cursor, VS
Code or LM Studio.

1. Download
   [Draftbridge for Windows](https://updates.writerslogic.com/draftbridge/windows/Draftbridge-latest-setup.exe)
   and open it. It installs for you alone and asks for no administrator password.
2. The installer is signed by WritersLogic, Inc. Until enough people have downloaded a new version,
   Windows may still show **Windows protected your PC**. Choose **More info**, check that the
   publisher is **WritersLogic, Inc**, then choose **Run anyway**.
3. Click **Connect** beside your AI app. The first time, paste your license key, or
   [buy one](https://buy.stripe.com/28EaEP2PA2PSaEW1Onc7u00). One key works on up to 3 computers,
   Mac or Windows in any mix.
4. Restart the AI app and ask it to list your Scrivener projects.

With [Scoop](https://scoop.sh):

```powershell
scoop bucket add writerslogic https://github.com/writerslogic/scoop-bucket
scoop install draftbridge
```

To remove it, choose **Disconnect** in the menu beside each connected app, then uninstall
Draftbridge in Settings, Apps. Your projects and your AI apps' other settings are not touched.

## Free: the command line

The public server and setup tool provide all editorial features. Use stable Node.js 22.12.0 or
newer. Node 24.24.0 or a newer Node 24 patch is recommended; install the official Windows
distribution from [nodejs.org](https://nodejs.org/en/download), including npm. Releases without the
current security patches (`^22.24.0 || ^24.24.0 || >=26.15.1` is the patched set) run with a
warning. Scrivener 3 projects use a `.scriv` directory containing a `.scrivx` file.

In PowerShell:

```powershell
node --version
npm.cmd install --global scrivener-mcp
scrivener-setup.cmd --client claude-desktop
scrivener-setup.cmd --check --json
```

Setup backs up an existing client file before changing it. Restart the selected client after setup.
Use `--client cursor`, `--client vscode` or another identifier printed by
`scrivener-setup.cmd --help` to select a different client. Claude Code uses `--client claude-code`.

For a manual entry without changing configuration:

```powershell
scrivener-setup.cmd --print
```

The Windows entry runs npm's `npx-cli.js` through the absolute `node.exe` path, avoiding a
shell-dependent `.cmd` launch inside the MCP client. Keep the Node installation in place after
setup. [Client setup](CLIENT_SETUP.md) documents supported configuration formats and locations.

Run a real first session in an isolated, newly created sample directory:

```powershell
scrivener-setup.cmd --demo
```

The command starts the server, opens an original CC0 sample copy, runs local analysis and previews a
persisted edit. It verifies the sample manuscript is unchanged. It changes no client configuration
and uses no provider key or client sampling.
`--demo-dir C:\Users\YourName\Documents\NewSampleSession` keeps the sample at an explicitly selected
**new** directory; existing directories are refused.

For this unreleased local checkout, build and exercise the candidate directly:

```powershell
npm.cmd ci
npm.cmd run build
node dist/cli/setup.js --demo --node (Get-Command node).Source --script (Join-Path $PWD 'dist/index.js')
```

The [compatibility matrix](SCRIVENER_COMPATIBILITY.md) distinguishes Windows-shaped fixtures tested
on macOS from native Windows execution. Native Windows CI is configured, but the patched-floor and
new C2PA native-matrix results remain pending until the respective checks complete. A local macOS
session cannot verify Windows process launching or a live Scrivener installation. See
[Content Credentials](content-credentials.md) for native SDK availability, format/mode evidence and
offline signing/validation limits.
