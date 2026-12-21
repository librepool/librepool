# librepool

Point your coding agent at a [LibrePool](https://github.com/librepool/librepool)
gateway in one command. The generators read the models your server is actually
serving and write the config file each tool expects.

```bash
npx librepool setup-claude --url http://localhost:3001 --api-key <your-key>
```

No install step, no account. The unified API key comes from your LibrePool
dashboard (or the tray popover in the desktop app).

## Run LibrePool

```bash
npx librepool@latest start
```

Starts the API and dashboard on <http://127.0.0.1:3001>, without Docker or a
desktop app. Open that address in a browser on the same computer to create your
account and add provider keys. Press Ctrl+C to stop, and run the same command
again to start it, with a newer release if there is one.

Your database and the key that encrypts it are in `~/.librepool`, so back up the
folder as a whole. Set `PORT` or `HOST` to listen elsewhere, and
`LIBREPOOL_DB_PATH` to keep the database somewhere else.

## Commands

| Command | Tool |
| --- | --- |
| `start` | Run the LibrePool API and dashboard on this computer |
| `setup-claude` | Claude Code |
| `setup-codex` | Codex CLI |
| `setup-cline` | Cline |
| `setup-continue` | Continue |
| `setup-aider` | Aider |
| `setup-opencode` | OpenCode |
| `setup-goose` | Goose |
| `setup-qwen` | Qwen Code |
| `setup-roo` | Roo Code |
| `setup-kilo` | Kilo Code |
| `setup-crush` | Crush |
| `setup-dsh` | DeepSeek Harness (`dsh`) |
| `setup-mimo` | MiMo Code (`mimo`) |
| `setup-atomcode` | AtomCode (`atomcode`) |
| `setup-openclaw` | OpenClaw |
| `setup-hermes` | Hermes Agent (`hermes`) |
| `setup-pi` | Pi (`pi`) |
| `setup-reasonix` | Reasonix (`reasonix`) |
| `setup-zcode` | ZCode (`zcode`) |
| `setup-zero` | Zero (`zero`) |
| `setup-dyad` | Dyad (prints the custom provider values) |
| `setup-cursor` | Cursor |
| `setup-generic` | Any OpenAI-compatible client |
| `launch` | Run Claude Code with credentials injected into the child process |
| `launch-codex` | Run Codex the same way |
| `list` | Print the supported tools and their base URLs |
| `keys` | Add, list, remove, or test provider keys (`keys --help`) |

## Options

| Flag | Meaning |
| --- | --- |
| `--url URL` | Gateway base URL (default `http://localhost:3001`) |
| `--api-key KEY` | Unified API key |
| `--profile NAME` | Add a named profile/provider entry beside the default. Tools with a single setup (Cline, Continue, Aider, Qwen Code, Roo Code, Kilo Code, MiMo Code, AtomCode, Dyad) write nothing |
| `--model ID` | Pin a specific model instead of the catalog default |
| `--dry-run` | Print the diff and write nothing |

`LIBREPOOL_URL` and `LIBREPOOL_API_KEY` work in place of `--url` / `--api-key`.

`launch` and `launch-codex` pass every other argument to the agent, in order:

```bash
npx librepool launch-codex --yolo
npx librepool launch -p "fix the failing tests"
npx librepool launch -- --help   # after --, flags this CLI also uses (--help, --model...) go to the agent
```

Other commands reject options they do not know.

## Provider keys

The `keys` commands use a **dashboard session token**. Set
`LIBREPOOL_DASHBOARD_TOKEN`, or pass `--token TOKEN` to override it. This is the
session returned by dashboard sign-in (stored in the signed-in browser's local
storage as `librepool_dashboard_token`). The unified `--api-key` /
`LIBREPOOL_API_KEY` used by coding agents cannot authenticate these commands.
The CLI does not log in or persist the dashboard token.

```bash
export LIBREPOOL_URL=http://localhost:3001
export LIBREPOOL_DASHBOARD_TOKEN='<dashboard-session-token>'

npx librepool keys add groq                 # hidden provider-key prompt
npx librepool keys add groq --key '<key>'   # non-interactive alternative
LIBREPOOL_PROVIDER_KEY=<key> npx librepool keys add groq   # or piped stdin; keeps the key out of argv
npx librepool keys list
npx librepool keys test groq                # check every stored Groq key
npx librepool keys test groq --id 7         # check one key
npx librepool keys remove groq --id 7
```

`keys list` prints each key's ID, platform, enabled chat model count,
enabled/disabled state, and stored health status. Counts respect the key's model
scope; custom keys count models registered to their endpoint. Credentials and
masked keys are never printed. Use the IDs from this list when a platform has
multiple keys: `remove` requires `--id` in that case, and also checks that the ID
belongs to the requested platform. With one matching key, `--id` is optional.

`add` saves the key and immediately validates it through the gateway. A failed or
inconclusive check exits with code 1 and **leaves the key saved** for later testing
or removal. `test` also exits with code 1 if any selected key is not healthy or the
gateway cannot confirm its validity (for example, after a provider network
failure). Successful commands exit with code 0; argument, authentication, and
request errors exit with code 1. Validation uses the gateway's usual health
checks, including its policy of disabling a key after repeated confirmed failures.

Keyless providers skip the prompt. Custom endpoints need a URL and model
registration, so create them in the dashboard; existing custom keys can be
listed, tested, and removed here. Requests accept `--url` / `LIBREPOOL_URL` and
`--timeout MS` (30,000 ms per request by default). `--dry-run` is not supported for
`keys`; it is rejected before any request.

## Safety

Every generator is non-destructive: it merges into your existing configuration
rather than replacing it, and takes a timestamped backup before touching a file
that already exists. `--dry-run` shows the exact diff first.

The two `launch` commands never write credentials to disk at all — they inject
them into the child process environment for that run only.

## Requirements

Node.js >= 20.18 and < 25 for `setup-*`, `launch`, `launch-codex`, `list`,
`doctor` and `keys`. `start` needs Node.js 22 to 24, on 64-bit (x64 or arm64)
macOS, Windows or Linux. The other commands talk to a running LibrePool
gateway: `start`, or one from the
[install guide](https://github.com/librepool/librepool/blob/main/docs/en/install/01-install.md).

## Links

- [Clients & coding agents guide](https://github.com/librepool/librepool/blob/main/docs/en/clients/01-agent-clients.md)
- [Issue tracker](https://github.com/librepool/librepool/issues)

MIT © Tashfeen Ahmed
