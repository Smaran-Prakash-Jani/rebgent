# Rebgent

Claude Code, Codex, Gemini (Antigravity), your local Ollama models and API models (DeepSeek,
Qwen, Grok, OpenRouter) working on one project **at the same time**, or thinking through one
question together in a paced council.

How it works, step by step: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)

![A build: Claude and Codex work at the same time, then Rebgent merges their branches and runs the tests](docs/screenshots/build.png)

Every agent is a track on one shared clock. Bars are stretches of work, thin marks are tool
calls, solid marks are file edits. The harness's own steps (setup, merge, tests) are drawn
across all tracks.

| Council | Team memory |
| --- | --- |
| ![A council: blind round, discussion round, one shared answer and each member's sign-off](docs/screenshots/council.png) | ![The Memory view: a project note with the lessons the agents saved](docs/screenshots/memory.png) |
| Everyone answers alone first, then reads the others and replies in rounds of equal length. One member writes the answer; everyone says whether it represents them. | Rebgent's own notes app over a folder of Markdown notes. Agents read it before they start and write lessons back when they finish. |

## Download

Installers for Windows, macOS and Linux are on the
[Releases page](https://github.com/Smaran-Prakash-Jani/rebgent/releases/latest):

| System | File |
| --- | --- |
| Windows | `…-windows-x64-setup.exe` (or `arm64` for Windows on ARM) |
| macOS | `…-mac-arm64.dmg` for Apple chips, `…-mac-x64.dmg` for Intel |
| Linux, any distro | `…-linux-x86_64.AppImage` |
| Ubuntu, Debian | `…-linux-amd64.deb` |
| Fedora, openSUSE | `…-linux-x86_64.rpm` |

The builds are not code-signed yet. On Windows click **More info → Run anyway**; on macOS
open it once, then **System Settings → Privacy & Security → Open Anyway**.

## The app from source

```bash
git clone https://github.com/Smaran-Prakash-Jani/rebgent
cd rebgent
npm install   # once
npm start     # opens the Rebgent window
```

No folder? Leave it empty and type a project name, or none at all: Rebgent uses the folder whose
name is in the task ("fix the login in units" finds `~/units`), or makes a new one in
`~/rebgent-projects`. The Build page says which before you start.

Usage limits: the **Agents** view shows every subscription's 5-hour and weekly use with reset
times (Claude Code's and Codex's saved figures, `agy usage`), and the balance of DeepSeek and
OpenRouter keys. Reading them spends no tokens. **Local models** there starts Ollama, shows which
models fit your graphics card, and downloads new ones from ollama.com.

Views: **Build** (everyone builds at once, then cross-reviews each other's branches before the merge), **Council** (everyone's opinion, paced), **Memory**
(Rebgent's own notes app over the shared vault, with links, backlinks and a graph), **Agents**
(live test, context windows, usage limits, API keys) and **Guide**. While something runs, every
agent is a track on one shared clock, and the harness's steps are drawn across all of them.

## Use it from the terminal

```bash
git clone https://github.com/Smaran-Prakash-Jani/rebgent
cd rebgent

# 1. Is everything connected? (live test of every agent at once)
node engine/cli.cjs doctor

# 2. Build: each agent gets its own part, all at once; then they review each other's
#    branches, fix what was found, and the parts are merged and tested
node engine/cli.cjs run --repo ~/my-app \
  --task claude="build the API" --task codex="build the UI" \
  --task gemini="write the tests" --task local="write the README"

# 3. Think: everyone's opinion, blind first, then discussion, summary and sign-off
node engine/cli.cjs council "Postgres or SQLite for this app?" --members claude,codex,gemini,local

# 4. More models: add a key (typing is hidden), then use them like any other agent
node engine/cli.cjs key set deepseek
node engine/cli.cjs council "…" --members claude,codex,gemini,local,deepseek

# 5. Team memory: the shared vault every agent reads before it starts
node engine/cli.cjs vault
```

Models: pick one per agent in the app (Build, Council or Agents), or list them with
`node engine/cli.cjs models` and pass `--model codex=gpt-6-luna`. Blank means the agent's own default.

Options: `--model local=qwen3:8b` · `--ctx local=32768` · `--rounds 2` · `--words 250` ·
`--moderator claude` · `--memory 2G` · `--no-vault` · `--no-review`

## Needs

Linux (any distro), Windows or macOS · git · and whichever agents you want:
`claude`, `codex`, `agy`, Ollama. Node 20+ only when you run it from source or the terminal.
`npm test` runs the tests (CI runs them on all three systems). `npm run dist:linux`,
`dist:win` or `dist:mac` builds the installers into `release/`.

On Windows use `node engine\cli.cjs …` the same way (PowerShell or cmd).
