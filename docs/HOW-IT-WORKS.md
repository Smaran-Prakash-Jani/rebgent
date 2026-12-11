# How Rebgent works

Rebgent gets several AI models to work on one project at the same time, or to think
through one question together. You give the instruction; Rebgent (the "harness") runs the
agents, keeps them out of each other's way, and brings their work back together.

While anything runs, the harness reports each step, so you can see what it is doing and why: in the
app as pale lines and bands across the timeline and in the Harness tab, in the terminal as lines
marked **◆ Rebgent**.

## The agents

| Agent | What runs | Signed in with | Context window (where the number comes from) |
|---|---|---|---|
| **Claude** | Claude Code CLI (`claude -p`) | your Claude subscription | 1M for Opus 5.5, reported by Claude Code itself |
| **Codex** | Codex CLI (`codex exec`) | your ChatGPT account | 258k for GPT-6-Astra, read from Codex's own session log |
| **Gemini** | Antigravity CLI (`agy -p`) | your Google account | about 1.05M for Gemini 4 Hydrogen (published figure; agy doesn't report one) |
| **Local** | Rebgent's built-in agent + a model in Ollama | nothing, it runs on this laptop | 16k by default: the size Rebgent asks Ollama for (`--ctx local=32768` to change it) |
| **DeepSeek, Qwen, Grok, OpenRouter** | Rebgent's built-in agent + the provider's API | an API key you add | the provider's published figure |

- Every agent runs as **its own official program**, signed in its own way. Rebgent never
  sees or stores those logins.
- API keys (only for DeepSeek / Qwen / Grok / OpenRouter) are typed in with a hidden prompt
  (`rebgent key set deepseek`) and kept in `keys.env` in Rebgent's settings folder (see
  "Where things are saved"), readable only by you.
- **The built-in agent** exists because local and API models have no coding CLI of their own. It
  gives the model a small set of tools (list, read, write and edit files, run a short command),
  confined to the project folder. Its instructions are about 400 tokens. Codex's are about 22k,
  which is more than a local model on a 6 GB GPU can hold.

## How an agent is run

```
Rebgent ──► memory cap ──► agent program ──► JSON lines ──► Rebgent's reader ──► common events
            (systemd scope, or a watchdog)
```

1. Each agent starts in **its own memory-capped process group** (2 GB by default). If one runs out
   of memory, only that agent is stopped. Your terminal, the other agents and Rebgent keep running.
   Stopping an agent also stops every process it started, and if Rebgent itself quits, it stops all
   of its agents first.
2. The task goes in on **stdin** for Claude and Codex, which avoids quoting problems and command-line
   length limits. Gemini (agy) gets it as an argument, because agy cannot read a prompt from stdin.
3. The agent runs in **headless mode** and prints one JSON object per line.
4. A small reader for each agent turns those lines into the same few **common events**: started,
   said something, ran a tool, changed a file, context used, limit used, finished.
5. Everything else (the terminal printout, the desktop app, the saved log) only uses those
   common events, so adding a new AI only needs a new reader.

## Work mode: everyone builds at once

```
 you ── tasks ──►  ◆ Rebgent
                     │ 1. one copy of the repo per agent (git worktree), all from the same commit
                     │ 2. each agent gets its task + what every teammate is doing
                     ▼ 3. all agents start at the same moment
        ┌──────────┬──────────┬──────────┬──────────┐
      Claude     Codex     Gemini     Local    …   (each in its own copy, own branch, own memory cap)
        └──────────┴──────────┴──────────┴──────────┘
                     │ 4. each agent's work is committed to its branch as it finishes
                     │ 5. cross-review: each branch is reviewed by another agent, and its
                     │    author fixes what was found (see below)
                     │ 6. all branches are merged into  rebgent/<run>/merged
                     │    (a branch that conflicts is set aside and reported, not forced in)
                     ▼ 7. the project's tests run on the merged result
                  result
```

- **Split tasks** (`--task claude="…" --task codex="…"`): each agent has its own part.
- **Same task** (`--same "…"`): everyone solves the same thing alone, and you compare the branches.
- Your checked-out branch is never touched. Rebgent only adds `rebgent/…` branches to your repo.
- Agents start from your **last commit**. Uncommitted changes are not in their copies (Rebgent warns you).
- If your repo has `node_modules`, it is linked into each copy so tests can run. An agent that runs
  `npm install` therefore installs into your real `node_modules`.

### Cross-review: a second agent checks every branch before the merge

A branch can merge cleanly and still be wrong, or break something another agent relies on. So
before the merge, every agent's branch is reviewed by a different agent (on by default with two or
more agents; switch it off in the Build form or with `--no-review`).

1. **Branch tests.** Rebgent runs the project's tests on each branch on its own.
2. **Review.** Reviewers are paired in a ring (Codex reviews Claude, Claude reviews Codex; with
   three, A reviews B, B reviews C, C reviews A). The reviewer gets the author's task, what the
   others were doing, the change (`git diff`) and that branch's test result. It runs **read-only
   inside the author's copy**, so it can open any file for context but change nothing.
   It replies with at most 6 findings, each tied to a file and line: `bug` (wrong now), `risk`
   (likely to break soon) or `nit` (optional). An empty list is a good result. If the reply has
   no findings block, Rebgent asks once more.
3. **Fixes.** Bugs and risks go back to the author, in its own copy with write access. For each
   finding it either fixes it or leaves the code and says why the finding is wrong, ending with
   `1. FIXED: …` / `2. DISMISSED: …` lines. Nits are shown to you but not sent back.
4. **Commit and re-test.** Rebgent commits the fixes as a separate commit on the author's branch
   (`claude: fixes from codex's review…`) and runs that branch's tests again.
5. **Measure.** Every run records what the review cost and caught: findings by severity, fixed,
   dismissed, unanswered, bugs fixed, branches whose tests went from failing to passing (or the
   other way), and the time added before the merge. You see it in the **Review** tab, in the
   result line, in `result.json` (`review`) and in the run's note in the vault (`## Cross-review`).

If a review fails or times out, that branch is merged without it and the log says so. Stopping a
build also stops the review.

## Council mode: everyone's opinion, properly paced

For questions that need thinking, not code. Nobody talks over anybody:

```
 Round 1  BLIND OPENING   all answer at once; nobody can see anyone else's answer
             │            (so nobody copies whoever was fastest)
             ▼  ── waits until EVERY member has answered ──
 Round 2+ DISCUSSION      everyone reads all earlier answers, then writes:
             │            what they agree with (and who said it), what they disagree with and why,
             │            and their updated position, saying plainly whether they changed their mind
             ▼  ── waits until EVERY member has answered ──
 SUMMARY                  one member (random, or chosen with --moderator) writes the joint answer,
             │            including every disagreement that is left
             ▼
 SIGN-OFF                 every member says AGREE or DISAGREE with the summary, and why
             │
             ▼  if anyone disagrees:
 REVISION                 the writer fixes the summary using every objection, then everyone signs
                          off again (up to 2 revisions, --revisions)
```

Pacing rules:
- **A round starts only when every member has finished the last one.** The fast models wait for the
  slow ones. A member that takes longer than 8 minutes misses that round, says so in the transcript,
  and stays in the council for the next round.
- **Same word limit for everyone** (250 by default, `--words`). Anything longer is cut before the
  others read it, so nobody can drown the others out.
- **The order rotates every round**, so the same model is not always read first.
- **The summary writer is chosen at random from the larger models.** The small local model takes
  full part in every round, but compressing eight or more answers fairly is beyond a 4B model; in
  testing nobody accepted its summary. You can still choose any member with `--moderator`.
- **Read-only:** in a council nobody can change files (Claude gets only Read/Grep/Glob, Codex runs
  read-only, Gemini runs in plan mode, the built-in agent gets no write tools).
- **One more try for an empty answer:** if a member finishes without writing anything (for example
  it ended on a tool call), the harness asks it once more to answer in plain text, and says so.
- The full transcript is saved as `council.md` in the council's folder (see "Where things are saved"),
  and the answer plus the discussion go into the team memory (next section).

## Team memory: the shared vault

AI agents forget everything when a session ends. Rebgent keeps a **vault**, a folder of plain
Markdown notes with `[[links]]` between them. Every agent uses the same vault, so the team does not
start from zero next time.

**Before any agent starts**, the harness puts the same memory into every agent's instructions:
- **Standing notes**: your own rules for every agent (edit `Standing notes.md` yourself, in the app's
  Memory view or in any text editor);
- **the project's note**: its lessons, decisions and run history;
- **recent council decisions**.

This works the same for every model (Claude, Codex, Gemini, local and API models), because it is part
of the instructions and needs no file access. It is capped at about 6,000 characters (4,000 in a
council) so it never crowds a context window, including the local model's 16k.

**Afterwards**, the harness writes back:
- a note per run (`Runs/`): each agent's task, outcome and summary;
- a note per council (`Councils/`): the answer, the sign-off and the whole discussion;
- the project's note (`Projects/<repo>.md`): run history, decisions from councils that had the
  project open, and **lessons**. Every agent ends its summary with "Notes for the team memory:" and
  1-3 lasting lessons (conventions, gotchas). Those go into the project's note, so every later agent
  sees them.
- one note per agent (`Agents/`) listing what it took part in, and `Home.md` with recent activity.

The harness shows both steps in the timeline ("Gave every agent the same team memory…", "Saved this
run to the team memory…").

The vault is `~/RebgentVault` on every system (set `REBGENT_VAULT` to move it). In the terminal,
`rebgent vault` lists the notes, `rebgent vault show "Standing notes"` prints one, and `--no-vault`
runs without the memory.

### The Memory view: Rebgent's own notes app

The app has its own notes app for the vault, so nothing else needs to be installed:
- **list and search** on the left (folders for Projects, Councils, Runs and Agents);
- **read or edit** a note in the middle (`Ctrl+E` switches, it saves by itself, `Ctrl+S` saves now).
  Type `[[` while editing to link another note; links to notes that do not exist yet are dashed,
  and clicking one creates the note;
- **links** on the right: which notes link here (with the line), what this note links to, a small
  graph of its neighbours, and its tags;
- **Graph**: every note and link in the vault. Drag to move, scroll to zoom, click to open;
- **rename** a note and every `[[link]]` to it is updated; **move to trash** puts it in the
  vault's `.trash` folder, so nothing is ever deleted.

The notes are ordinary Markdown files, so any editor can open them too.

## The desktop app

`npm start` (or **Rebgent** in the app menu) opens the window:
- **Build** and **Council**: fill in the form, start, and watch the **multitrack**. Every agent is a
  track on one shared clock; a bar is a stretch of work, thin marks are tool calls, solid marks are
  file edits, dots are messages. The harness draws its phases as bands (Setup, Agents working,
  Cross-review, Fixes, Merge, Tests, or Round 1, Round 2, Summary, Sign-off) and its other steps as thin lines. In a council you
  can see the pacing: every round starts together, and fast members wait for the slowest one.
  Below the timeline: the harness log, each agent's live output, each round's answers side by side,
  and the final answer with every member's sign-off. After a build with cross-review, the
  **Review** tab shows each reviewer's findings (file:line, severity, suggested fix) next to the
  author's answer, plus the totals. **Compact** gives the panes below more room.
- **Recent sessions** (left) reopens any past build or council as its full timeline.
- **Memory**: the notes app above.
- **Agents**: installed, signed in, context window, 5-hour and weekly use, reply time, the live test,
  API keys and the local model.
- **Guide**: this document.

Shortcuts: `Ctrl+1` to `Ctrl+5` switch views.

## Context windows

Every agent shows how full its context window is, e.g. `context 36k / 1M (4%)`. The line is printed
each time it crosses another 10%, with a warning from 80%.

| Agent | "Used" is measured from |
|---|---|
| Claude | token counts on each model call (input + cache + output) |
| Codex | Codex's session log (`last_token_usage`, `model_context_window`) |
| Gemini | token counts on each agy step |
| Local / API | the model's reported prompt size. When it gets close to the limit, Rebgent removes the oldest tool output first so the task itself is never lost |

## Usage limits

| Agent | Source |
|---|---|
| Claude | 5-hour and 7-day windows, reported live while it runs |
| Codex | 5-hour and weekly windows, from its session log |
| Gemini | `agy usage` (5-hour and weekly), read before a run |
| Local | none (your laptop) |
| API models | pay per token on your key |

Every run uses your real subscriptions. A council of 4 with 2 rounds is about 4 × 4 = 16 agent calls.

## Connection check

`rebgent doctor` checks that every agent is installed and signed in, and that its key works.
Then it asks every connected agent for a live "pong" **at the same time** and shows its model,
context window, limits and response time.

## Runs on Linux (any distro), Windows and macOS

| | Linux | Windows | macOS |
|---|---|---|---|
| Memory cap per agent | systemd scope; distros without systemd (Alpine, Void, Gentoo/OpenRC…) use the watchdog | watchdog (reads every process's memory through PowerShell) | watchdog (`ps`) |
| Stopping an agent and its children | its process group, plus the systemd scope | `taskkill /T` (whole tree) | its process group |
| Shell for tests and commands | bash, or plain `sh` where there's no bash | `cmd.exe` | bash |
| Starting CLIs | directly | `.exe` directly; npm's `.cmd` wrappers through `cmd.exe` with safe quoting | directly |
| Finding CLIs | PATH, plus `~/.local/bin`, `/usr/local/bin`, `/snap/bin` | PATH + PATHEXT, plus `%APPDATA%\npm` | PATH, plus `/opt/homebrew/bin` and `/usr/local/bin` (apps started from the Dock get a short PATH) |
| `node_modules` in the copies | symlink | junction (no admin rights needed) | symlink |

The **watchdog** checks the total memory of an agent and everything it started every 2 seconds
(4 on Windows), and stops the whole group if it goes over the cap.

Tested: everything on this Linux machine with systemd, and again in a sandbox with **no bash and no
systemd**, like a minimal distro. `.github/workflows/test.yml` runs the same tests on Windows, macOS
and Ubuntu, and inside Alpine, Fedora, Arch, openSUSE and Debian containers, once the code is on GitHub.

**Desktop app builds (when the window is done):** AppImage (runs on any distro), `.deb`, `.rpm`
and Flatpak for Linux; an installer and a portable `.exe` for Windows; a `.dmg` for macOS (Intel +
Apple Silicon). Each one is built on its own OS by GitHub Actions, the same way as Orbit's releases.
Without an Apple Developer account the Mac build is unsigned: you open it the first time with
right-click → Open.

## Where things are saved

| What | Linux | Windows | macOS |
|---|---|---|---|
| runs, councils | `~/.local/share/rebgent/` | `%LOCALAPPDATA%\Rebgent\` | `~/Library/Application Support/Rebgent/` |
| team memory (the vault) | `~/RebgentVault/` | `%USERPROFILE%\RebgentVault\` | `~/RebgentVault/` |
| API keys (`keys.env`) | `~/.config/rebgent/` (mode 600) | `%APPDATA%\Rebgent\` | `~/Library/Application Support/Rebgent/` (mode 600) |

Inside the data folder: `runs/<repo>-<time>/` (one copy per agent, `merged/`, `events.jsonl`,
`run.json`, `result.json`) and `councils/<time>/` (`council.md`, `events.jsonl`, `result.json`). Set `REBGENT_HOME` to keep
everything in one folder instead (for a portable install).

## Not built yet

- **Team board:** live messages between agents while they work, plus a shared API contract and file claims.
- **Conflict fixing:** an agent resolves a merge conflict instead of leaving it for you, with
  cross-review checking the fix.
- **Planner:** you type one instruction, it's split into tasks, you approve, and everyone starts.
