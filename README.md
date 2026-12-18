<p align="center">
  <img src="docs/ttt-logo.svg" width="360" alt="Talk To Teammate logo" />
</p>

<h1 align="center">Talk To Teammate (ttt)</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@tasarren/ttt"><img src="https://img.shields.io/npm/v/@tasarren/ttt.svg" alt="npm version" /></a>
  <a href="https://github.com/tasarren/ttt/actions/workflows/ci.yml"><img src="https://github.com/tasarren/ttt/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/tasarren/ttt.svg" alt="license" /></a>
  <a href="https://ko-fi.com/tasarren"><img src="https://img.shields.io/badge/Ko--fi-Support-FF5E5B?logo=ko-fi&logoColor=white" alt="Ko-fi" /></a>
</p>

Talk To Teammate (`ttt`) is a cross-harness orchestration and messaging tool for AI agents, with or
without tmux. Agents join a shared session as named teammates, assign work, and exchange durable
mail in threads. Teammates can use different harnesses and keep their existing chats. A shared
local store keeps mail available when they return.

Native hooks and [wake](#native-wake) support Claude Code, Codex, OpenCode v2, and Antigravity CLI.
A chat wake carries a batch of unread mail. Normal FYI (`--fyi`) mail does not wake a chat by itself. Use the optional tmux integration to
start harnesses, inspect panes, and deliver notices in the terminal.

```sh
ttt send CODER -- Review task AE2-001 and reply when done.
```

## Install

The current checkout requires Node.js 26.12.1 or newer for SQLite. Install tmux 3.2 or newer only if
you use tmux integration.

From the registry (no checkout needed):

```sh
pnpm add -g @tasarren/ttt   # or: npm install -g @tasarren/ttt
ttt --help
ttt --version               # prints the package version; needs no tmux pane or joined chat
```

One-shot, without installing:

```sh
pnpx @tasarren/ttt --help   # or: npx @tasarren/ttt --help
```

From a checkout, with no build step (the bin runs the TypeScript source directly):

```sh
pnpm install
pnpm add -g .
ttt --help
```

Global live link: the command above puts a `ttt` on your PATH that runs the checkout source. Edits
under `packages/*/src` take effect on the next invocation with no build. Verify with `which ttt` and
`ttt tmux tree` from outside the checkout (inside any tmux session). Re-run `pnpm add -g .` only if the
`bin` entry itself changes. Never point the link at `dist/` for development.

Build the package for machines without the checkout:

```sh
pnpm build                 # writes the CLI, internal store module and schema assets
node dist/ttt.mjs --help
```

`pnpm pack` at the repository root writes `tasarren-ttt-VERSION.tgz`, installable
with `pnpm add -g ./tasarren-ttt-VERSION.tgz`. The tarball has one `ttt` bin at `dist/ttt.mjs`, an internal
`dist/database.mjs` module, the daemon worker `dist/daemon-worker.mjs`, a shared `dist/database2.mjs` chunk and
generated SQL/snapshot files under `migrations/`. Keep the complete package
directory together; copying only `ttt.mjs` does not include the store resources. The internal module is
not a second command. Message commands now run through the daemon and SQLite store; the JSON board
remains only as offline migration input.

### Daemon lifecycle

`ttt daemon start`, `status`, `stop` and `restart` manage the shared SQLite owner for the selected
`TTT_HOME`. `ttt --daemon` runs it in the foreground. Status and stop never start it or require tmux.
Start and restart load settings; the daemon retains that effective revision until restart. A pending
DB restore, nonempty legacy boards without an initialized store, or an unsupported store leaves a
control-only owner with an explicit unavailable reason. Startup does not import or change legacy boards.

Stop targets the observed daemon instance and waits for positive ownership-release confirmation. An
unreachable or incompatible owner is reported, never replaced or killed from a PID file. A startup or
shutdown timeout does not prove the owner stopped. The daemon log lives at `TTT_HOME/logs/daemon.log`.

The internal daemon transport serves versioned mailbox operations and observations with bounded queues,
exact replay and validated body streams. Its SQLite schema (version 10) has nineteen tables, including an
offline-import provenance ledger. The internal `@ttt/engine` importer creates an imported store atomically from
validated JSON history while preserving source files; `ttt migrate` runs it. See
[development](docs/development.md) for the library boundaries.

### Durable recovery

`ttt recover` can inspect and retry immutable SQLite request envelopes under
`TTT_HOME/recovery/<incarnation>/<request-id>.json`:

```sh
ttt recover list --max 50
ttt recover show REQUEST_ID
ttt recover retry REQUEST_ID --incarnation INCARNATION_ID
```

List reads local files only. Show inspects an already reachable daemon without starting one or changing
receipts. Missing server results do not prove an earlier request was never committed. Retry requires the
original validated local envelope, keeps its exact input and key, and may start the daemon. It accepts no
replacement body, target or acting identity. Ordinary message commands keep their own local evidence;
`recover` covers the envelopes that exist.

Output uses JSON records, with optional body-chunk records before the final validated result. Chunks alone
do not establish complete output. Failed output keeps recovery evidence. Exit 3 reports unresolved outcome,
output or local cleanup. Retry exits 4 for an unavailable or incompatible daemon before dispatch. Show
reports those server conditions in JSON and exits 0 when that output succeeds. List/show never remove
records. Successful retry removes only reconciled envelopes after complete output.

### Store backup and restore

Stop the daemon first. These commands hold the ownership lock and refuse (exit 4) while a daemon runs:

```sh
ttt daemon stop
ttt db backup PATH        # PATH must not exist; writes ttt.sqlite, then manifest.json last
ttt db restore PATH       # verifies the manifest, installs the copy with a new incarnation
ttt db restore --resume   # resolves an interrupted restore from its record
```

Backup copies a consistent snapshot, including committed WAL contents. A folder without `manifest.json` is
incomplete and restore refuses it, as it refuses a size, digest, format or incarnation mismatch. Restore never
touches `run/owner.db` or pending recovery envelopes. It keeps the replaced store beside the new one as
`ttt.sqlite.before-restore-<id>` and reports that path; delete it yourself when it is no longer needed.
Envelopes from the old incarnation cannot execute against the restored store.

An interrupted restore leaves `recovery/restore.json`. The daemon then refuses intake with `RESTORE_REQUIRED`
until `ttt db restore --resume` either completes the install or puts the original store back.

See [CHANGELOG.md](https://github.com/tasarren/ttt/blob/next/CHANGELOG.md) for release history,
unreleased changes, and upgrade notes.

Docker checks (no host Node or tmux setup needed; details in [development](docs/development.md)):

```sh
TMUX_VERSION=3.4 docker compose run --build --rm test # CI: build + test suite; CI runs tmux 3.2, 3.4, 3.8
docker compose run --build --rm verify                # local harness lab, needs model access
docker compose up -d dev                              # local: checkout mounted at /workspace, use exec
```

`verify` installs the packed CLI beside the latest Claude Code, Codex, OpenCode and Antigravity CLIs,
then drives each real TUI in tmux: setup, join, notices, read and reply, mid-turn notices, native wake,
urgent steer, `ttt tmux create`, leave and setup removal. OpenCode runs in both server mode (the default
background service) and `--standalone` mode; `docker compose run --rm -e TTT_LAB_HARNESSES="opencode opencode-standalone" verify`
picks targets (`opencode` and `opencode-standalone` are separate). Each harness signs in with your own OAuth file
(a Compose secret from the ignored `docker/secrets/`), a native key in `docker/secrets/lab.env` (copy `docker/lab.env.example`), or an
optional proxy (not Antigravity), in that order; see [development](docs/development.md#dev-loop).
It prints live progress, then each harness's route and one `PASS`, `FAIL step` or `n/a` line per case.

Tmux machine output uses UTF-8 even when the invoking environment uses the C locale.
On older tmux, detached `doctor` checks omit the unavailable client message log and still report
session/profile/skill findings.
Pastes reject already-dead panes before reaching tmux, avoiding the tmux 3.2 dead-pane paste crash.

## Quick start

### Join existing agent chats (no tmux required)

Run `ttt setup` to install hooks or plugins for your harnesses (see [setup details](#join-a-chat)).
In two chats that share the same local TTT store, join the same session with different names:

```sh
# In the first chat (for example, Claude Code)
ttt join team --name PLANNER

# In the second chat (for example, Codex)
ttt join team --name CODER

# In PLANNER
ttt send CODER -- 'Review the change and reply with findings.'

# In CODER, read the mail and use the reply command it prints
ttt read
```

### Use tmux panes

Two registered tmux teammates, `A` and `B`, in one session with pane delivery enabled. `A` sends
mail. `B` reads it and replies in the same thread:

```sh
# in window A
ttt send B -- 'hello from A'
# queued T20260902-1.1 -> B

# window B receives, about twenty seconds later, one pasted line:
# ttt: 1 new from A(1); 1 unread. Run: ttt read (none left means already read)

# in window B
ttt read
# T20260902-1 · A T20260902-1.1 · 17:33 (20s ago) · reply needed
# hello from A
# open: T20260902-1 (A)
ttt thread T20260902-1.1 reply -- 'on it'

# in window A
ttt thread T20260902-1   # newest message with receipts; --full for all
```

When the mailbox fills up, look before you read. Triage shows headers and one-line previews and
leaves everything unread, so nothing is accidentally marked handled:

```sh
ttt read --headers-only       # headers + one-line previews, stays unread
ttt read --count              # unread number only
```

To start a new harness in tmux, create a pane and wait for its ready prompt before assigning work:

```sh
ttt tmux create --window REVIEWER --harness claude --cwd ~/proj
# created REVIEWER @12 pane %31 (claude, ready after 2.1s)
ttt send REVIEWER --wait -- 'Review src/wait.ts for lost-wakeup bugs and reply with findings.'
```

For tmux delivery, a teammate gets notices in its bound pane (its *seat*). A registered pane
carries the `@ttt_agent` stamp. A window is only a place for
panes; a window name with no registered agent is an unknown target. A window can hold several agents,
each messageable by its own name. A new pane that runs ttt takes the window name when no agent in
the session has it, else `WINDOW-N`; that is only a naming default. Scratch names have the form `W-N`.

## Identity

Identity is automatic for a plain shell in tmux.
`ttt tmux create` registers every new shell, harness, or command pane immediately, so mail reaches it
before it runs ttt. `--standalone` creates a plain window or pane with no teammate. Your first ttt
run in any other pane registers it, `ttt whoami` included. No command acts as another teammate.
Cross-session sends use `SESSION:NAME` targets. Mail labels a teammate `NAME` in your session and
`SESSION:NAME` from another one.

### Join a chat

A Claude Code, Codex, OpenCode v2 or Antigravity CLI (`agy`) chat, or a plain shell, becomes a teammate with `ttt join`:

1. Run `ttt setup` to add the TTT hooks or OpenCode plugin entry for every installed harness: each one
   whose user config folder exists (`~/.claude`, Codex home, OpenCode config folder, `~/.gemini`).
   `ttt setup HARNESS` sets up one: `claude`, `codex`, `opencode` or `antigravity`. Setup edits only TTT
   entries. It uses user scope by default. `--project` writes at the top folder of the current git checkout
   (a worktree's own, else the current folder) from any folder inside it; with no harness it sets up all four.
   - **Claude Code:** Setup adds `UserPromptSubmit`, `SessionStart`, `FileChanged`, and `SessionEnd` hooks.
     If you already ran `ttt setup claude`, rerun it in the same scope to add any missing hooks.
   - **Codex:** Setup adds `UserPromptSubmit` and `SessionStart` hooks. Run `/hooks` once
     to trust them. Use one TTT hook location. Codex loads both
     `hooks.json` (what setup writes) and inline `config.toml` hooks, so a second TTT entry gives
     duplicate notices.
   - **Antigravity CLI:** Setup adds a `ttt` hook group with `PreInvocation` and `Stop` handlers to
     `~/.gemini/config/hooks.json` (`--project`: `.agents/hooks.json`; the folder must be trusted).
     To upgrade a setup from an earlier version (`PreInvocation` only), rerun `ttt setup antigravity`
     in the same scope. A new notice arrives once as a system message
     at the next model call, also mid-turn. At the end of a turn, `Stop` continues the turn once with a
     notice the chat has not seen. An idle chat gets a
     [native wake](#native-wake). [Antigravity CLI](docs/antigravity.md) lists the hook events,
     the delivery flow and the limits.
2. In the chat, run `ttt join [SESSION] [--name NAME] [--replace] [--harness claude|codex|opencode|antigravity]`.
   - Chat: `--harness`, else the one chat ID in the environment (`CLAUDE_CODE_SESSION_ID`,
     `CODEX_THREAD_ID`, `OPENCODE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID` or `TTT_CHAT`). With
     `ANTIGRAVITY_CONVERSATION_ID` set, the Antigravity chat wins: agy keeps the variables of the harness
     that started it. A plain shell with none gets a new
     `TTT_CHAT` ID and join prints `export TTT_CHAT=<id>`; run it with `eval "$(ttt join ...)"`.
   - Session: the argument, else the session of `TMUX_PANE`, else the session the chat already
       joined, else the project: the main checkout's folder name (a git worktree joins its main
       checkout's session), else the current folder's. Characters outside `A-Z a-z 0-9 _ -` become `-`;
       `/`, `$HOME` or a name with no letter or digit gives `dir-` and 8 hex digits of the folder path's
       hash. A chat started in another folder joins that folder's session. A joined chat whose `TMUX_PANE`
       is in another session is refused without the argument, so a stray pane variable never moves it
       across sessions.
   - Teammate: `--name`, else a new one named from the harness and a short chat ID, such as
     `codex-01a2`. Join never takes the pane teammate on its own.
   TTT creates missing sessions (like `ttt session create`) and teammates. From a pane of that session,
   join also binds the tmux session to it (like `ttt tmux create-session`), never the pane. Rejoining the same teammate keeps its binding and can
   [refresh its wake route](#native-wake). If another chat holds the teammate, join fails with one line:
   `S:N is held by a claude chat; if closed: ttt join S --name N --replace`. A chat joined before the
   last reboot is gone, so a plain join takes its teammate. TTT stores the boot ID with each chat
   binding; a binding from before v0.2.4 has none and is never taken this way.
   Use `--replace` to bind the teammate to this chat and keep its mail. With
   `TMUX_PANE` in that session, `--replace` also moves the pane to the teammate and restamps `@ttt_agent`;
   the pane's previous teammate keeps its mail but loses the pane. Without `TMUX_PANE` no pane moves.
   Without `--replace`, join does not change the pane binding.
3. A teammate holds one joined chat. The replaced chat gets no notices until it joins again. Claude
   `/clear` and forks start a new session ID, so run `ttt join --name NAME --replace` there.
   A teammate is `online` (an active binding; OpenCode and Codex chats stay online while TTT can wake them),
   `offline` (its chat ended without `ttt leave`: Claude `SessionEnd`, a closed pane, a reboot) or `left`
   (`ttt leave`). A resumed chat of an `offline` teammate rejoins by itself, with a fresh wake route, when it
   opens (Claude and Codex `SessionStart`, the OpenCode TUI showing a session) or at its next prompt hook
   (agy fires no `SessionStart` on resume), as long as it is still that teammate's newest chat. A `left`
   teammate comes back only through `ttt join`. Any other chat stays outside ttt: its first hook makes one
   lookup and leaves an empty `wake/outside-HARNESS-CHAT` file, so later hooks return at once with no daemon
   call. `ttt join` and a chat start remove that file.
4. Before you close a chat, run `ttt leave [--handoff PATH]`. Its chat and pane bindings end, the pane
   loses its `@ttt_agent` stamp, and the teammate keeps its name and mail but is `left`. It prints `left S:N` (`left S:N (handoff PATH)` with `--handoff`).
   `PATH` must exist; TTT stores its absolute path and never reads the file. The next join that binds
   the teammate prints `handoff: PATH` once (`(missing)` when the file is gone). Claude Code's
   `SessionEnd` hook ends only the chat binding: the pane and the handoff stay.
5. Join puts the teammate in the chat title: `NAME-DDMMYY_HHMM` (local time), or
   `NAME-DDMMYY_HHMM-OLD` when the chat had a title `OLD`. A title that already starts with `NAME-`
   stays. OpenCode renames through its service registration, Codex through the shared app-server
   (`thread/name/set`), Antigravity through its language server from the agent shell. Claude Code takes
   the title at the next prompt, from the `UserPromptSubmit` hook. If a harness refuses or is not
   reachable, the title stays and join still succeeds.
6. Inside tmux, the pane border names the chat it shows: `15 | opencode | Senior @ fix labels` (pane ID
   without `%`, harness, teammate, chat title without the `NAME-DDMMYY_HHMM-` start). Join, a chat opening or
   switching (session hooks, OpenCode TUI) and a rename (OpenCode) write it; a chat end clears it. The label
   shows only while the program that wrote it runs in the pane, so after a quit or crash the border reads
   `15 | -`. Prompt hooks never call tmux. Claude and Codex show a rename at the next `SessionStart`.
   Any session works, also a plain `tmux new -s foo`: the label write sets this border format on that pane
   only (unless the pane has its own) and turns the window's `pane-border-status` to `top` when it is off.
   For every pane, put the `pane-border-format` from [the `agents` profile](#the-agents-profile) in `tmux.conf`.

Callers resolve in this order:

1. A chat ID decides when present. Joined: its teammate, with no tmux call. Not joined: exit 2 with
   an error naming `ttt join`.
2. With no chat ID, the registered tmux pane.
3. With neither: exit 2, `ttt needs a registered tmux pane or a joined chat; run ttt join`.

So an agent in a harness joins once per chat, inside tmux too. A plain shell in a pane keeps its pane
identity.

Before each prompt the hook runs `ttt hook HARNESS`. The notice is at most 8,000 bytes, including
[sender warnings](#sender-warnings). The unread-mail section starts with
`ttt: N unread for SESSION:TEAMMATE. Run: ttt read`, followed by thread IDs. The notice contains names,
counts and IDs, not message subjects or bodies.
A chat that has not joined sees nothing: an agent outside ttt gets no ttt text. The prompt hook never registers
anyone or changes receipt states; its only join is the silent rejoin of an `offline` teammate (step 3 of
[Join a chat](#join-a-chat)). It exits 0 within 15 s.
On failure it prints one line to stderr.

Setup configures three more Claude Code hooks. All take hook JSON on stdin. Setup sets a 20-second
timeout for the first two and 3 seconds for `SessionEnd`:

- `SessionStart`: `ttt hook claude --watch` returns `<TTT_HOME>/wake/<session_id>` in `watchPaths`.
- `FileChanged`: Setup configures `ttt hook claude --wake` with `asyncRewake: true`. For a write to its
  own chat's trigger, the hook reads the chat's unread mail (it becomes `read`). If there was mail, it writes
  `<trigger>.fired`, prints the mail in full (as `ttt read` does) to stderr, and exits 2; Claude keeps it in the
  transcript, so the agent needs no `ttt read`. The hook exits 0 without output for other paths, trigger
  removal, or no unread mail.
- `SessionStart` also rejoins a resumed chat and labels the pane (steps 3 and 6 above).
- `SessionEnd`: `ttt hook claude --end` ends this chat's binding only and clears the pane label. It always exits 0.

Codex gets `SessionStart` (`ttt hook codex --start`) the same way, and no `SessionEnd`: it fires about a minute after
a quit while the thread stays wakeable. The border hides the label once Codex leaves the pane.
The OpenCode plugin's TUI part runs in each TUI and calls `ttt hook opencode --start ID [TITLE]` when the TUI
shows a session or the session is renamed, and `--end ID` when it leaves it. An OpenCode end keeps the chat
binding: the chat stays wakeable in the shared service.

ttt has no accounts. Your name is what `ttt whoami` prints as `name:`; it also prints the session,
window and pane, so agents never need raw tmux to learn them. Find agents with `ttt tmux tree`.

Mail marked `--fyi` is settled once read; there is no ack. Reply only when a header says `reply needed`,
with `ttt thread ID.M reply`. Never reply just to close a thread: an open thread with no message for 24 hours and
no owed reply closes by itself (closed by its first sender).

IDs: `T20260902-1` is a thread (UTC day of creation, then a counter across the whole home), `T20260902-1.3`
its third message. Commands also take the stored `ttt-...` IDs. A thread's name is shown beside its ID.

## Native wake

See [limitations](docs/limitations.md) for harness and scenario constraints.

New mail can start a turn in an idle, joined chat without a keystroke, a pane paste, or a pending
`ttt read --wait`. With `wake.enabled` on (the default), the daemon tries the addressed chat's wake
route first. A wake carries a batch of due unread mail, formatted like `ttt read`. The mail becomes `read` when
the route accepts it. Large bodies may appear as pointers to the thread.

Which mail wakes:

| Mail | Wake |
|---|---|
| `--urgent` | Bypasses the quiet window. Steering depends on the harness. |
| Normal, reply needed | After a quiet window: 10 s after the newest pending reply-needed message, at most 60 s after the first. Busy-chat delivery depends on the harness. |
| Normal FYI (`--fyi`) | Does not wake by itself. It can ride along with another wake. |

The quiet window is fixed. Mid-turn hooks (the OpenCode plugin's per-request line, agy `PreInvocation`) show mail only
while urgent mail is unread; Claude and Codex prompt hooks (turn start) show any unread mail.

Earlier host lab runs verified two idle wakes per CLI at the versions below. The Docker `verify` lab
reruns idle wake, mid-turn notices and urgent steer against the latest CLI releases and reports each
case in its summary:

| Tested CLI | What wake needs | While the chat is busy |
|---|---|---|
| OpenCode 2.2.7 | A registered shared background service that serves the chat. Native wake does not support `--standalone`, `--server`, or a disabled service. | Normal wakes queue for the next turn and are never withdrawn: they carry the mail and mark it read. Urgent wakes steer the running turn. |
| Codex 0.167.2 | The shared app-server daemon, with a control socket at `<CODEX_HOME>/app-server-control/app-server-control.sock`. `--no-daemon` is not supported. | TTT reads the thread's status over the control socket. An idle thread gets a turn with the notice. A thread the app-server unloaded after its TUI closed is resumed in the chat's working folder first, so it still wakes. A busy thread queues normal wakes for its next turn and steers urgent ones into the running turn. If the call fails, TTT queues the notice. |
| Antigravity CLI (`agy`) | `ttt setup antigravity` (the `Stop` hook marks an idle chat) and a `ttt join` or any later `ttt` command run by the agent, which saves the agy server address. The daemon runs `~/.gemini/antigravity-cli/bin/agentapi send-message`. | Normal wakes go only to an idle chat; a busy chat gets them from its `Stop` hook, which continues the turn once for urgent or reply-needed mail. Urgent notices always go and steer the running turn at its next model call. |
| Claude Code 2.1.322 | Run `ttt setup claude` to install the wake hooks. If you ran setup before, rerun it in the same scope. Use a trusted workspace with hooks enabled. The chat's `SessionStart` hook must register its wake file. | TTT uses the same hook for normal and urgent mail; the hook itself reads the mail. In one lab run, both reached a chat during a tool call. TTT does not request steering. |

If TTT queues a notice for Codex (busy thread or failed call), the notice waits for the thread's next
turn. Once TTT records acceptance, it does not warn the sender about that notice.

In the lab, Claude Code showed the wake notice after `Stop hook blocking error from command "FileChanged":`.
If the notice says `Run: ttt read`, run `ttt read` to get the mail.

Native wake does not support GUI clients, Cursor, Grok, or Claude Code background sessions (`claude --bg`).
Use one of the terminal modes above for native wake.

`ttt join` saves the wake route address, not credentials:

- OpenCode: path to the shared service registration file that serves the chat.
- Codex: `CODEX_HOME` (default `~/.codex`) and the chat's working directory.
- Claude Code: the chat's trigger path at `<TTT_HOME>/wake/<session_id>`.
- Antigravity CLI: the path of `<TTT_HOME>/wake/antigravity-<chat>.route` and of `agentapi`. The file (mode
  0600) holds the agy server address and CSRF token from the agent shell's `ANTIGRAVITY_LS_ADDRESS` and
  `ANTIGRAVITY_CSRF_TOKEN`. A resumed chat runs in a new agy process, so every `ttt` command run there
  rewrites a changed file. agy fires no hook on exit. The daemon checks `presence/<chat>.lock` in the agy home
  every 30 s and ends the chat binding when no process holds the lock (Linux `flock`).

```mermaid
sequenceDiagram
  participant S as Sender
  participant D as ttt daemon
  participant H as ttt hook antigravity
  participant A as agy chat
  A->>H: PreInvocation (before each model call)
  H-->>A: clears the idle mark and injects each new notice once as a system message
  A->>H: Stop (turn ends)
  alt unseen notice
    H-->>A: decision continue with the notice
  else nothing new
    H-->>H: write antigravity-CHAT.idle
  end
  S->>D: ttt send (normal or --urgent)
  alt urgent, or the idle mark exists
    D->>A: agentapi send-message CHAT NOTICE (server and token from the route file)
  else busy chat, normal mail
    D-->>D: accepted, the hooks show the notice
  end
```

On start, the daemon upgrades older stores to schema 10. It keeps chat bindings but does not fill their
wake routes. From each existing supported chat, run `ttt join SESSION --name NAME` with its current
session and teammate name. Use the explicit command again if the route address changes.

An OpenCode chat can still join if no service registration serves it. `ttt join` prints
`no OpenCode service registration serves this chat; it gets no native wake`.

If the wake route accepts the notice, TTT skips the pane paste. If the route is missing or refuses,
TTT can paste a notice into an eligible bound pane when tmux delivery is enabled. The daemon logs
route refusals as `ttt: wake for NAME refused: REASON`. Without a wake or paste, an active TTT prompt
hook or plugin can still show unread mail on the next prompt. A pane paste is typed input: one notice line, no
bodies, and it never marks mail read.

When the tmux module is on, the daemon checks bound panes every 30 seconds. It releases the tmux
binding of a pane that closed and logs `ttt: released NAME's closed pane %ID; mail waits for its next
pane or chat`. The teammate, its mail and its chat binding stay. An unreachable tmux server releases
nothing.

### Sender warnings

This warning applies to a message you sent to another teammate. The message must be at least
`wake.warnSeconds` seconds old (default 300), unread, and unexpired. TTT must not have recorded an
accepted wake or pane paste for that recipient:

```text
ttt: could not wake NAME for MESSAGE_ID; it waits for NAME's next prompt
```

For a recipient in another session, the warning uses `SESSION:NAME`. TTT shows the warning at most
once per message and recipient, in your prompt hook notice or on stderr of `ttt read --count`.
The prompt hook only shows warnings for an active chat or pane binding. Warnings that do not fit can
appear at a later prompt or in `ttt read --count` if they still qualify.
`ttt hook claude --wake` does not show warnings. The warning creates no new
message. The recipient can still run `ttt read` to get the original mail.

Set `wake.enabled` to `false` in [settings](#settings) to disable native wake and sender warnings.
Restart the daemon to apply the wake delivery change. This setting does not disable pane delivery or
prompt hooks.

## Commands

Always shell-quote message bodies and thread names as single arguments:
`ttt send B -- 'FOO BAR; BIZ'`. `--` ends CLI options, not shell parsing; an unquoted
semicolon starts another command before ttt can validate it. Prefer single quotes because double
quotes still expand `$` and backticks. Escape apostrophes as `'"'"'`, for example:
`ttt send B -- 'It'"'"'s done; tests passed'`. For complex message bodies, use
`--file PATH` or stdin with a quoted heredoc delimiter:

```sh
ttt send PLANNER <<'MESSAGE'
It's done; tests passed. Literal $variables and `backticks` stay text.
MESSAGE
```

Ways to send something:

| Command | What it does |
|---|---|
| `ttt send TARGET... [options] -- MESSAGE` | Queue a message for teammates (`NAME`, or `SESSION:NAME` in another session). It goes to your newest open unnamed thread whose participants are exactly you and the targets, else a new thread. Prints `queued T20261217-1.2 -> B`. |
| `ttt send TARGET [options] --file PATH` | Same, body read from a file. With neither `--` nor `--file`, the body is read from stdin. |
| `ttt thread new NAME --with A,B [--to A] [options] -- MESSAGE` | Open a named thread. The message goes to `--to` (default: all of `--with`); the others get one no-reply `added by YOU` note. |
| `ttt thread T.M reply [--all \| --to A,B] [--reopen] [options] -- MESSAGE` | Reply to message `T.M`: to its sender; `--all` to every participant; `--to` to some of them. `ttt thread T reply` without `.M` is a usage error. A reply to a closed thread fails `THREAD_CLOSED`; `--reopen` reopens it and replies in one step (participants only). |
| `ttt thread T send [--to A,B] [options] -- MESSAGE` | A new point in thread `T` to every participant (or `--to` some), not a reply. |
| `ttt thread T add NAME...` | Bring a teammate in: each gets one no-reply `added by YOU` note, so participants stay derived from messages. |
| `ttt send --all [options] -- MESSAGE` | Target every teammate of the sender's session with an active pane or chat binding. Skip the sender, scratch `W-N` names and names with no seat. |
| `ttt send owner [--subject S] [--level INFO\|WARN\|URGENT] [--file PATH] [-- TEXT]` | Notify the human owner on the Linux desktop through `notify-send` (libnotify). Title `SESSION:NAME` (`: SUBJECT` appended). Body: local `HH:MM`, `Check: PATH` for an existing `--file` (never read), then the text cut to 200 characters. `--level` sets the urgency (default `WARN`). No board message or receipt. `owner` must be the only target and cannot be a teammate or session name. Exit 1 when `notify-send` is missing or fails. |

Ways to catch up. Reading marks messages read; triage does not:

| Command | What it does |
|---|---|
| `ttt read [--max N] [--peek] [--latest]` | Print unread messages (oldest first) and mark them read. Each starts with one header, `T20261217-4 cache work · Senior T20261217-4.3 · 23:37 (47s ago) · reply needed` (thread ID and name, sender, message ID, local time and age, `reply needed` when owed), then the body; `---` separates messages. A last line appears only when more unread mail waits. Then `open: T20261217-4 cache work (Senior), ...` lists your five newest open threads, only when that line changed since your last read. `--peek` keeps them unread. `--latest` picks the newest N. An empty read reports `(N cancelled)` when senders have retracted mail. |
| `ttt read --headers-only` | Headers + one-line previews. No bodies, no state change. |
| `ttt read --count` | Print only the unread number. Any [sender warnings](#sender-warnings) go to stderr. |

Ways to check what happened to something you sent, or to look at another agent's screen:

| Command | What it does |
|---|---|
| `ttt cancel MESSAGE_ID...` | Retract messages you sent that the recipient has not read. Sender-only; replies included. A recipient who already read it is reported, not changed. An already-pasted line cannot be un-pasted. |
| `ttt thread T [--headers-only \| --full]` | The thread (`T` is a thread or message ID), oldest first: a first line `T20261217-4 cache work · open · A, B · 3 messages`, earlier messages as one line each (`T20261217-4.1 A 23:30 (7m ago) · reply needed: first line`), the newest with its message header and body; `--full` shows every body. `--name TEXT` (alias `--title`), `--close` and `--reopen` change it. Under each full message body, one indented line per recipient gives the receipt state and short stamps (`q/n/r/a` = queued/notified/read/acked; a cancelled receipt shows `cancelled` and when), with `by NAME` (the acting teammate) when someone else read, acked, or cancelled, and `expired` for mail past its TTL. `--headers-only` triages without bodies or receipts. |
| `ttt thread MESSAGE_ID --title TEXT \| --close \| --reopen` | Set the title (last writer wins), close or reopen the thread. Any participant may; others fail `NOT_PARTICIPANT`. Repeating the current state succeeds with no change. |
| `ttt threads [--session S] [--state open\|closed\|stale] [--with NAME] [--op NAME] [--max N] [--json]` | Threads of the session, newest activity first, with state, message and unread counts, the original poster and participants. `stale` means no message for `staleMinutes`. `--with` filters by participant, `--op` by original poster. |
| `ttt tmux capture TARGET [--lines N] [--raw] [--grep PATTERN] [--around PATTERN] [--context N]` | Last N lines of the agent's seat (the pane their name resolves to, never the focused one). TUI chrome (borders, spinners, padding) is cleaned; `--raw` skips the cleanup and keeps tmux line wrapping. `--grep` keeps matching lines. `--around` keeps matches plus N context lines each side (default 3). |
| `ttt whoami` | Print `session:`, `name:`, `window:` and `pane:`. Registers an unbound pane; on that run the pane line reads `pane: %id (registered now as NAME: messages to that name land here)`. |
| `ttt teammate list [--session S \| --all] [--offline] [--json]` | `online` teammates (an active pane or chat binding) in your session (`--session S`: another one; `--all`: every session, with a `SESSION` column; `--offline`: also `offline` and `left` ones): `NAME  STATUS  HARNESS  WINDOW`. No row prints `no online teammates; ttt teammate list --offline shows offline and left ones`. STATUS is `online`, `offline` (chat ended without `ttt leave`) or `left`. HARNESS is the joined chat's kind, WINDOW the window of the teammate's live pane on this tmux server; else `-`. Without tmux, or with it disabled, WINDOW is `-`, never an error. `--json` prints `[{session,name,status,harness,window}]` with `null` for `-`. Read-only. |
| `ttt teammate rename NEWNAME` | Rename yourself only. Your ID, mail, threads and bindings stay. If your teammate has a live pane on this tmux server (also when you rename from a joined chat), its stamp takes the new name, and its window too when the window carries the old name. Otherwise ttt makes no tmux call, prints `# no live tmux pane to update` and exits 0; a chat-only teammate never touches any pane. You cannot rename another teammate. Your previous name stays reserved: sending to it fails `RENAMED: OLD is now NEW (ID)` and sends nothing. A current or previous name of another teammate in the session fails `IDENTITY_CONFLICT`. You may take back your own previous name; after a second rename the oldest name is free. Renaming to your current name changes nothing. If the window rename fails after the commit, the rename stays and the error is reported. |
| `ttt join [SESSION] [--name NAME] [--replace] [--harness claude\|codex\|opencode\|antigravity]` | Bind this chat to a teammate; see [Join a chat](#join-a-chat). Prints `joined as S:T` (`already joined as S:T` on a repeat). A plain shell with no chat ID also gets `export TTT_CHAT=<id>`. Several chat IDs without `--harness`: exit 2. |
| `ttt leave [--handoff PATH]` | End this teammate's chat and pane bindings; see [Join a chat](#join-a-chat). Prints `left S:N`, plus `(handoff PATH)` with `--handoff`; the next join prints `handoff: PATH`. A missing `PATH`: exit 2. |
| `ttt setup [claude\|codex\|opencode\|antigravity] [--project] [--remove]` (admin) | Add or remove TTT entries. No harness: every installed harness (`skipped NAME: not installed` for others), or all four with `--project`. `--project` writes at the top folder of the current git checkout. Entries: four hooks for Claude Code, two for Codex, a plugin entry for OpenCode, or a `ttt` hook group for Antigravity CLI. The OpenCode entry names a copy at `<TTT_HOME>/opencode-plugin`, so upgrades keep it valid; entries from earlier setups are replaced. Prints `updated PATH` or `unchanged` (`unchanged PATH` per harness with no harness given). Refuses a file it cannot parse. Claude `--remove` also deletes `<TTT_HOME>/wake/`, even if no settings changed or `--project` is set. |
| `ttt hook claude\|codex\|antigravity [--start\|--end]` (hook JSON on stdin) / `ttt hook opencode [--start\|--end] SESSION_ID [TITLE]` | Hook commands, not for manual use. `--start`/`--end` report a chat opening or ending (rejoin, pane label). Print unread notices and sender warnings for the joined chat or pane; nothing for a chat outside ttt. For OpenCode the first line is always `ttt: joined as S:T` while joined; the plugin keeps that line in the system prompt and adds the mail lines at the end of the messages, so the cached prompt prefix stays unchanged. Exit 0. |
| `ttt hook claude --watch` / `ttt hook claude --wake` | Claude Code hook commands, not for manual use. See [Join a chat](#join-a-chat) for their events, output, and exit codes. |

Ways to clean up and to move the board forward across versions:

| Command | What it does |
|---|---|
| `ttt migrate [--dry-run] [--force] [--cleanup] [--backup]` | Offline import of `~/.ttt/boards` into the SQLite store. `--dry-run` writes nothing; `--force` rebuilds a guarded destination; `--backup` writes a verified archive; `--cleanup` removes old sources after a verified import (a TTY is asked once without it). Stop the daemon first. |

Admin commands (`setup`, `daemon`, `config`, `recover`, `db`, `migrate`) are listed by `ttt help admin`.

Message options (for `send`, `thread new`, `thread T send` and `thread T.M reply`):

| Option | Effect |
|---|---|
| `--fyi` | For your information only; does not wake an idle chat and is settled once read. |
| `--urgent` | Skip the quiet window. Try [native wake](#native-wake) or a pane paste. If a wait covers the message, the wait delivers it instead. |
| `--ttl SECONDS` | Self-expiring message: unread receipts lapse to `superseded` after SECONDS (max 30 days). History is kept. Expiry settles on next mailbox access. |
| `--wait` | Block until a reply lands in the thread, then print it in full (and mark it read). See [Waiting for messages](#waiting-for-messages). |
| `--timeout SECONDS` | With `--wait`: give up after SECONDS (1..`wait.maxSeconds`, default `wait.seconds`). Timeout is exit 0. |
| `--file PATH` | Read the body from PATH. |

Exit codes: `0` ok (including `--wait` timeouts and `doctor` warnings), `1` runtime failure (tmux,
board, dead pane, no client, `doctor` FAIL or `--strict` warn), `2` usage, settings, or layout-file
errors.

Thread and name errors (exit 1, nothing is sent or changed):

| Code | When |
|---|---|
| `THREAD_CLOSED` | Plain reply or send to a closed thread. Use `ttt thread ID.M reply --reopen`. |
| `NOT_PARTICIPANT` | Name, close, reopen or send in a thread you never sent to or received from, or `reply --to` a name outside the thread. |
| `RENAMED` | The target is a previous name; the error names the current name and ID. |
| `IDENTITY_CONFLICT` | Rename to a current or previous name of another teammate in the session. Join with a reserved previous name. Without `--replace`, join a teammate held by another chat or join from a chat already bound to another teammate. A pane binding alone does not block join. |

## How it works

- **Store.** The single owner process keeps messages, ordered audiences, receipts, retained results,
  identities and layouts in `<TTT_HOME>/ttt.sqlite` (WAL, full synchronous, foreign keys). No client
  opens that database directly; every command sends a bounded request to the daemon socket. Receipts
  move through `unread -> read -> acked`, or `superseded` (replaced or expired) or `cancelled`
  (retracted by the sender before you read it). Operations with a retained result commit their effects
  and result in one transaction. Retrying the same request ID returns that result instead of repeating
  the effect. `ttt migrate` imports a v0.2.0 `boards/` tree offline.
- **Batching.** Mail due together shares one wake (see [Native wake](#native-wake)). For a pane paste, it looks
  like `ttt: 3 new from A(2), B(1); 3 unread. Run: ttt read (none left means already read)`. The daemon records the notified time when
  a [wake route](#native-wake) or pane paste accepts. A failed paste is retried without marking mail read.
- **Urgent.** `--urgent` skips the quiet window. For a pane paste, the notice looks like
  `ttt: URGENT from NAME(1) [MESSAGE_ID]. Run: ttt read`. The message subject and body stay in the store.
- **Pane pastes.** TTT targets the pane bound to the recipient, not the currently active pane. Before a
  normal paste, TTT waits for 2 seconds of screen quiet, up to 15 seconds total. It checks screen changes,
  not keystrokes. TTT uses bracketed paste where the application supports it. A paste clears the target
  input line (`C-u`) first, so it can erase typing in progress.
- **GUI seats.** If a GUI app does not read its pane console, run `ttt tmux quiet` from that pane to
  stamp it `@ttt_gui` (`ttt tmux quiet --off` clears it). The stamp suppresses pane pastes for normal and urgent mail, including between
  waits. A background `ttt read --wait` in the pane can collect mail. The stamp does not disable a
  wake route for a joined chat.
- **Threads.** A plain `ttt send` reuses your newest open unnamed thread with exactly the same participants.
  An open thread with no message for 24 hours and no owed reply closes by itself during the next send, reply
  or read. A thread holding only one no-reply message is not listed as open.
- **Expiry and cancel.** `--ttl SECONDS` lapses unread receipts
  to `superseded` after the deadline instead. `ttt cancel` retracts a message you sent from recipients
  who had not read it: their receipt becomes `cancelled` and the message never appears in `ttt read`
  (an empty read says `(N cancelled)`), though it stays in `ttt thread`. All three keep history and
  count as terminal for delivery scheduling. Messages superseded by the retired `--replace` stay in history.
- **Badges.** After every command that changes receipts (send, thread, read, and the
  detached notifier), ttt mirrors each agent's unread counter into the `@ttt_unread` window option;
  a window's badge `[N]` sums the unread of every agent seated in it (lowest window id wins on
  duplicate names; a count of zero unsets the option).
  Attached clients' status bars redraw immediately. Other commands (thread, threads,
  tmux, whoami, migrate) leave badges alone. The mirror is best-effort: a failure
  prints one line (`ttt: badge sync skipped: ...`) and the command still succeeds; with no tmux session
  for the board session (a chat outside tmux) it prints nothing. A stale badge
  self-heals on anyone's next command. The default status line starts rendering the badge in a
  session that `ttt tmux restore` created; elsewhere, `tmux display -p -t <window> '#{@ttt_unread}'` shows the value.
- **Reads are cheap.** `ttt read` prints a compact batch: one header line per message, then the body.
  When the mailbox is busy, triage first (`ttt read --headers-only`): headers and previews only.

## Settings

Optional file `~/.ttt/config.jsonc` (or `config.json`). Comments and trailing commas are allowed.
`config.jsonc` wins when both exist; if it is malformed the command fails rather than falling back to
`config.json`. Unknown keys are rejected so typos surface immediately. `TTT_HOME` moves the whole
directory; boards always live in `<TTT_HOME>/boards`. Old `settings.jsonc`/`settings.json` files are no
longer read; they are input for migration only, and their `boardRoot` and `lock` keys have no replacement.
The daemon alone reads and validates runtime configuration at startup and holds that snapshot in memory until
`ttt daemon restart`. Ordinary commands get runtime settings from the running daemon rather than reading the
file on disk, so editing `config.jsonc` never breaks active commands. `ttt daemon restart` validates the new
file before stopping the running daemon; if validation fails, the current daemon stays running. Reading config
never rewrites it; edits are yours.

```sh
ttt config show       # active daemon settings as JSON (or disk values when stopped)
ttt config validate   # checks the disk file without applying it; prints "Configuration valid." or an error
ttt config --help
```

Neither diagnostic leaves a daemon running when stopped or creates a missing home. Help also works with
malformed config. `show` labels `source` as `"active"` (from a running daemon) or `"disk"` (when stopped),
represents harness regular expressions with their `source` and `flags`, and omits caller environment hints
and retired board-root/lock settings. Unknown options and literal arguments after `--` remain usage errors.
The effective serialized config snapshot must fit within the 64 KiB daemon control frame limit (enforced at
startup, validation, and restart preflight). Validation errors exit with code 2.

Copy the example below to `~/.ttt/config.jsonc` for every general setting and its default value.
For editor hints, copy the packaged `config.schema.json` beside your config file. Otherwise, omit `$schema`.
Harness presets inherit `bin` and `ready`; add either key to override it. The example selects
`opencode2` as default; remove `harnesses` for no default.

Vocabulary, stated once: a *harness* is an agent program that runs in a pane (claude, opencode2,
codex, whatever the operator declares). A *shell* is what a pane runs without one. The agent
vocabulary (agent, seat, scratch name) is stated in
[Quick start](#quick-start) and holds everywhere below.

```jsonc
{
  // editor hints and validation; ttt ignores this key
  "$schema": "./config.schema.json",
  "readMax": 10,
  "staleMinutes": 15,     // ttt threads marks a thread stale after this quiet time; 0 disables
  "capture": { "lines": 40, "maxLines": 500 },
  "wait": {
    "seconds": 120,         // default --timeout for --wait
    "maxSeconds": 300,      // upper bound for --timeout
    "maxIdle": 5            // consecutive empty read --waits before the next one exits idle
  },
  "tmux": {
    "enabled": "auto",      // "auto": on when tmux is on PATH; false: never loads; true: always on
    "inputSettleMs": 800,   // after clearing the target's input line
    "postPasteMs": 500,     // after the paste and between Enter presses
    "enterPresses": 3,      // slow TUIs swallow the first Enter
    "postSendMs": 300,
    "badges": true          // mirror unread counts into the @ttt_unread window option
  },
  "wake": { "enabled": true, "warnSeconds": 300 },
  "harnesses": {
    "opencode2": { "default": true }, // shipped v2 preset; bin and ready regex inherited
    "opencode":  {},                  // shipped v1 preset
    "claude":    {},                  // shipped preset
    "codex":    {}                   // shipped preset
  }
}
```

| Key | Type | Default | Description |
|---|---|---|---|
| `$schema` | string | absent | Editor schema location; ttt ignores it. The package also ships `config.schema.json` (in the install folder of `@tasarren/ttt`). |
| `notifySeconds`, `notifyOverrides`, `notifyCooldownSeconds`, `notifyCooldownOverrides` | - | - | Retired and ignored: normal mail wakes after a fixed quiet window. `ttt config validate` names them; remove them. |
| `readMax` | integer 1–1,000 | `10` | Default `--max` for `ttt read` and `ttt threads`. |
| `staleMinutes` | integer >= 0 | `15` | `ttt threads` marks a thread stale after this many minutes without a message; `0` disables. Delivery never reads it. |
| `capture.lines` | integer >= 1 | `40` | Default `--lines` for `ttt tmux capture`. |
| `capture.maxLines` | integer >= 1 | `500` | Upper bound for `--lines`. |
| `wait.seconds` | integer >= 1 | `120` | Default `--timeout` for `--wait`. |
| `wait.maxSeconds` | integer >= 1 | `300` | Upper bound for `--timeout`; keeps an agent from freezing indefinitely. |
| `wait.maxIdle` | integer >= 1 | `5` | Consecutive empty `read --wait`s before the next one exits idle instead of waiting. |
| `tmux.enabled` | `true`, `false` or `"auto"` | `"auto"` | `"auto"` turns the tmux module on when a `tmux` binary is on `PATH` (no subprocess). `false` never loads it: no pane registration, pastes, badges or labels, and `ttt tmux ...` exits 2 with `tmux is disabled`. `true` always loads it. Joined chats and mail work in every mode; outside tmux, pane features do nothing. |
| `tmux.inputSettleMs` | integer | `800` | See above. |
| `tmux.postPasteMs` | integer | `500` | See above. |
| `tmux.enterPresses` | integer | `3` | See above. |
| `tmux.postSendMs` | integer | `300` | See above. |
| `tmux.badges` | boolean | `true` | Mirror unread counts into the `@ttt_unread` window option after each command. |
| `wake.enabled` | boolean | `true` | Set to `false` to disable native wake and sender warnings for this TTT home. This does not disable pane delivery or prompt hooks. |
| `wake.warnSeconds` | integer 10–86,400 | `300` | Minimum age in seconds for a [sender warning](#sender-warnings) when an unread message has no accepted wake or pane paste. |
| `harnesses` | object | absent | The harnesses `ttt tmux create --harness` may start. Absent: every shipped preset (`claude`, `opencode`, `opencode2`, `codex`) is allowed and none is the default. Present: only declared names are allowed. Per entry: `bin` (string, default the preset's command; required without a preset), `ready` (string regex, default the preset's regex; required without a preset; invalid -> exit 2, `harnesses.NAME.ready is not a valid regular expression: ...`), `default` (boolean; exactly one true, else exit 2, `harnesses: 0 marked default; set harnesses.NAME.default to true on one of them` or `harnesses: 2 marked default: claude, codex; only one may be`), `limited` (string regex, placeholder: a screen line meaning the harness is out of tokens; no preset ships one yet and nothing matches against it). Unknown key -> `unknown setting "harnesses.claude.foo"`. Empty object -> `harnesses declares nothing; remove the section to allow the shipped presets`. Overriding `ready` drops the preset's note. |
| `remote` | object | absent | Optional WebSocket transport; see [Remote access](#remote-access). |

### Remote access

The daemon always listens on its local Unix socket. It can also accept clients over WebSocket:

```jsonc
"remote": {
  "enabled": true,
  "host": "127.0.0.1",   // bind address (default 127.0.0.1)
  "port": 7337,          // 0 picks a free port
  "token": "long-random-secret",   // required when enabled
  "tls": { "cert": "/path/cert.pem", "key": "/path/key.pem" }   // optional: native wss
}
```

Clients set `TTT_REMOTE_URL` (`ws://HOST:PORT` or `wss://HOST:PORT`) and `TTT_REMOTE_TOKEN`; the token goes in an
`Authorization: Bearer` header. Without `tls`, keep `host` on loopback, or put the listener behind a proxy (Traefik,
Nginx) that terminates TLS and forwards WebSocket upgrades. Treat the token like a password; it grants full mailbox
access for that home. Restart the daemon to apply changes.

### Events and library use

The daemon publishes 15 domain-pure JSON event envelopes (`type`, `timestamp`, `source`, `payload`) to
`subscribe` clients over either transport, optionally filtered by type (no secrets, routes, or pane details):

- Lifecycle: `daemon.started`, `daemon.stopping`
- Mail: `daemon.mail.sent`, `daemon.mail.read`, `daemon.mail.acked`, `daemon.mail.cancelled`
- Threads: `daemon.thread.updated`
- Sessions: `daemon.session.created`, `daemon.session.renamed`
- Teammates: `daemon.teammate.joined`, `daemon.teammate.renamed`, `daemon.teammate.left`
- Bindings: `daemon.binding.released`
- Delivery: `daemon.delivery.attempted`, `daemon.delivery.completed`

Module config sections (`tmux`, `harnesses`) are parsed by static `configParsers` registered at the
composition roots so `config show` and `config validate` always validate them with strictly JSON-serializable
output, even when the optional tmux module is disabled.

The package exports three subpaths for other Node programs:

| Import | Holds |
|---|---|
| `@tasarren/ttt/client` | `connectDaemon` (Unix socket or WebSocket), `execute`, `query`, `records`, `subscribe` (0 `commander`, 0 `zod`) |
| `@tasarren/ttt/events` | `EventBus` and the envelope types |
| `@tasarren/ttt/core` | shared request/result types, event maps, errors and module contracts (0 `commander`, 0 `zod` in root barrel) |

```ts
import { connectDaemon } from "@tasarren/ttt/client"

const client = await connectDaemon({ kind: "ws", url: process.env.TTT_REMOTE_URL!, token: process.env.TTT_REMOTE_TOKEN })
await client.subscribe({ types: ["daemon.mail.sent"] }, (event) => { console.log(event.type, event.payload) })
```

## Sessions

`ttt session` manages board sessions only; tmux session creation and binding live under `ttt tmux create-session`
and `ttt tmux restore`.

| Command | What it does |
|---|---|
| `ttt session create [--name NAME]` | Create board session `NAME` (default: the project session, see [Join a chat](#join-a-chat)). Prints `created session NAME`, or `session NAME exists`. No teammate is created. |
| `ttt session rename [OLD] NEW` | Rename the board session (default: your session), its session record and the layouts saved from it. Emits `cli.session.renamed` so `@ttt/tmux` renames its bound tmux session when enabled. Prints `renamed session OLD to NEW`. Mail, teammates and IDs stay. |
| `ttt session list` | `NAME  TEAMMATES  TMUX`: each board session, its teammate count, and `yes` when a tmux session of that name is live, else `-`. |

## Tmux setup

`ttt tmux create-session NAME [--layout L] [--profile P] [--cwd DIR]` and `ttt tmux restore LAYOUT` create a
ready-to-work tmux session with named windows, pinned tmux options, and unread badges, so agents and humans
share one normalized environment. Requires tmux 3.2 or newer. They create the session or error; they never
rework a session that already exists.

`ttt tmux quiet [--off]` marks `@ttt_gui` on the active pane to suppress paste notifications (`--off` clears it).

`ttt tmux` verbs have their own composition root: no board, no sender identity. They pick the session
like `ttt join`; `--session NAME` after the verb overrides it (`ttt tmux tree --session S`).

| Command | What it does |
|---|---|
| `ttt tmux save NAME [--force]` | Save the current session as layout `NAME` in the application store. Prints `saved N windows to layout NAME (revision R)`. Refuses to overwrite without `--force` (exit 1). |
| `ttt tmux restore NAME [--name SESSION] [--cwd DIR]` | Create a detached session `SESSION` (default `NAME`), normalize it with the layout's profile (default `agents`) and build the layout's windows. Prints `ttt: session S set up with profile agents: N options pinned, hook after-new-window installed.`, `layout NAME: N windows created[, skipped X, Y]`, then `attach with: tmux attach -t S`, plus `note: ...` lines for assert-only options that are off-profile. `--cwd` overrides the layout's cwd. Errors: session exists (exit 1), bad name or unknown layout (exit 2). Any failure after the session was created kills the session again and exits 1. See [Layouts](#layouts) for board semantics. |
| `ttt tmux layout list [--json]` | List saved layouts, one name per line (or a JSON array). Empty: `ttt: no layouts saved yet (ttt tmux save NAME).` |
| `ttt tmux layout import PATH [--name NAME] [--force]`, `ttt tmux layout export NAME PATH [--force]` | Move a layout between a JSONC file and the application store. Import validates the file; export refuses an existing `PATH` without `--force`. |
| `ttt tmux record import PATH [--force]`, `ttt tmux record export SESSION PATH [--force]` | Same for the session record (see [Tmux setup](#tmux-setup)). Export errors `no session record for SESSION` (exit 2) when none is stored. |
| `ttt tmux tree [--json]` | Live session > window > pane view: `S $id [(attached)]`, then `  index:name @id [*]`, then `    index %id command cwd [agent=..., title=..., harness=..., dead, active]`. `--json` prints the `TreeSession` object. Needs `--session S` after the verb when run outside tmux. |
| `ttt tmux doctor [--json] [--strict]` | Read-only check of a session against its profile. Lines `ok subject: detail`, `warn ...`, `FAIL ...`, each optionally followed by `fix: <command>`. Exit 1 on any FAIL; `--strict` also exits 1 on warn. |

`doctor` checks: tmux version, socket, config files; attached clients; session group; the
`@ttt_setup` marker and session record; every profile option (assert-only ones warn, pinned ones
FAIL with a `tmux set-option ...` fix); the hook; the hook binary path; run-shell failures from
`tmux show-messages`; the harnesses section
(`ok harnesses: opencode2, opencode, claude, codex; declared in /home/haze/.ttt/config.jsonc; default opencode2`
— or `; shipped presets (no harnesses section in settings); default none (a bare --harness is refused)`
— then per harness `ok harness opencode2: /home/haze/.config/scripts/bin/opencode2` or
`warn harness gemini: bin "gemini" not found on PATH`, fix `install it, or set harnesses.gemini.bin in config`);
per window (`warn window X: panes %a and %b are both stamped @ttt_agent=Y; the first wins`; dead panes —
the fix names the seated agent, `ttt tmux respawn REVIEWER-2`; history below the profile, warn); and
skill installs, read-only: `ok   skill <harness>: symlink -> <target>, vX`
(or `copy, vX`), `warn skill <harness>: ... vX but ttt is vY` (fix: `npx skills update ttt` for
copies, update the checkout for symlinks), `warn skill <harness>: symlink -> ... (target missing)`,
and `warn skill: no ttt skill installed for any agent` with the install command. Harness
directories checked: `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`,
`~/.config/opencode/skills`, `~/.cursor/skills`, `~/.gemini/skills`, `~/.copilot/skills`.

### The `agents` profile

"pin" = set the value and save the original as `@ttt_prev_<key>` on the same target; "assert" =
report only; "lower-only" = pin only when the current value is higher.

| Option | Scope | Value | Mode | Why |
|---|---|---|---|---|
| `allow-rename`, `automatic-rename` | window | off | pin | identity = window name |
| `remain-on-exit` | window | on | pin | a crashed agent keeps its window; respawn revives it |
| `synchronize-panes` | window | off | pin | a paste would hit every pane |
| `monitor-activity` | window | off | pin | pastes are activity; the badge is the signal |
| `pane-border-status`, `pane-border-format` | window | top, `#{s/%//:pane_id} \| #{?#{&&:#{@ttt_label},#{==:#{pane_current_command},#{@ttt_label_cmd}}},#{@ttt_label},#{?@ttt_title,#{@ttt_title},-}}#{?pane_dead, [dead],}` | pin | borders show the pane number and the chat label while its program runs, else a helper title or `-` |
| `window-status-format`, `window-status-current-format` | window | `#I:#W#{?@ttt_unread,[#{@ttt_unread}],}#{?window_flags,#{window_flags}, }` (current: bold) | pin | tabs show the unread badge |
| `base-index` | session | 1 | pin | window numbers on the bar match `prefix+N` |
| `pane-base-index` | window | 1 | pin | panes in existing and future windows use the same numbering |
| `renumber-windows` | session | on | pin | no gaps after closing |
| `history-limit` | session | 10000 | pin | capture depth |
| `destroy-unattached`, `detach-on-destroy` | session | off | pin | detached sessions survive; killing one does not detach |
| `visual-activity`, `visual-bell`, `bell-action` | session | off, `none` | pin | no flashes |
| `status` | session | on | pin | badges need a bar |
| `aggressive-resize` | session | on | assert | capture width follows the attached client |
| `escape-time` | server | 10 | lower-only | TUIs see Escape promptly |
| `focus-events` | server | on | pin | TUI harnesses expect it |

Worth knowing:

- Nothing is ever written with `-g`; the only server-scope writes are `escape-time` and
  `focus-events`. Your mouse, prefix, shell, and config files are never touched.
- Options your own config already satisfies are not pinned, so "N options pinned" varies by machine.
- On tmux before 3.7, `history-limit` changes affect new panes only. The initial setup pane keeps
  its creation-time limit; `doctor` reports short history. tmux 3.7+ updates existing panes too.
- Window options are applied per window id, and to windows opened later by a session hook — tmux
  has no session-level window-option layer (`set -w -t SESSION` leaks to every session). The hook
  `after-new-window` runs `ttt tmux _normalize-window #{window_id}` with an absolute binary path,
  because tmux's PATH is whatever the server started with. `_normalize-window` is internal, not for
  humans or agents, and silent on success.
- If the binary moves after setup, new windows silently stay unnormalized; `doctor` reports FAIL,
  and the fix is a new session via `ttt tmux create-session` or `ttt tmux restore`.

`ttt tmux create-session` and `ttt tmux restore` write a session record (`version`, `session`, `profile`,
`hookBin`, `createdAt`, `layout` when the session was built from one) to the application store and stamp
`@ttt_setup` on the session. `doctor` reads the record. `ttt tmux record export SESSION PATH [--force]` writes
the stored JSONC text to a file; `ttt tmux record import PATH [--force]` validates a file and stores it
under its session name. Session options last for the session's lifetime; windows opened later are
normalized by the hook.

## Layouts

A layout is stored as a named record in the application store, remembering the exact JSONC text it was
imported or saved from. Comments and trailing commas are allowed; unknown keys are rejected; every
error names the file and the path, exit 2. `ttt tmux layout import/export` transfers a JSONC file
explicitly; runtime never reads old layout files.

```jsonc
{
  "version": 1,
  "cwd": "~/proj",                      // optional default; relative pane cwds resolve against it; ~ expands
  "profile": "agents",                  // optional, default agents
  "windows": [
    {
      "name": "CODER",                  // required; same charset as window names; unique
      "layout": "a3b2,160x40,0,0{111x40,0,0[111x29,0,0,0,111x10,0,30,2],48x40,112,0,1}",
      "panes": [                        // built in file order; omitted = one shell agent
        { "command": "claude", "agent": true, "harness": "claude", "cwd": "." },   // an agent named like the window (CODER)
        { "command": "opencode", "agent": "SIDE", "harness": "opencode" },         // an agent registered as SIDE
        { "command": "pnpm test --watch", "title": "tests", "cwd": "app" },
        { "command": null }             // plain shell
      ]
    }
  ]
}
```

- `layout` is tmux's legacy checksum layout string (`cccc,WxH,X,Y...`, nested `{`/`[` included),
  what `#{window_layout}` printed through tmux 3.7. tmux 3.8 prints JSON from a normal client and
  has no legacy format; `ttt tmux save` reads the old string with one `tmux -C display-message`
  (no attach). A floating pane (`"z"` in the JSON) is refused: the legacy line would drop it.
  Required when a window has more than
  one pane, and its cell count must equal `panes.length` — tmux silently accepts a mismatch, ttt
  does not. There is no layout parser: the string round-trips exactly through `select-layout`,
  nested layouts included, and a layout saved at 160x40 restores at any size (tmux rescales on
  attach).
- `command` is the process each pane starts with. `agent` marks the pane a name seats: a string is
  an agent registered under that name, and `true` is shorthand for an agent named like the window.
  A window whose `panes` marks no agent is built with no agent (tab `W-1·`); that is what `save`
  writes for a `W-N` window. The shorthand `{ "name": "LEAD" }` (no `panes` key) means one shell pane
  with an agent named LEAD and parses as `[{ "command": null, "agent": true }]`.
- `title` (optional string) is a helper-pane title: stamped `@ttt_title`, shown in the border.
  Refused on an agent pane: exit 2,
  `<file>: windows[i].panes[j] is an agent pane and cannot carry a title`.
- `agent` errors, all exit 2: not `true`/`false`/a name -> `<file>: windows[i].panes[j].agent must
  be true, false, or an agent name`; one name seated twice in a window (`true` counts as the window
  name) -> `<file>: windows[i] seats agent "X" twice`.
- `harness` is per pane (the pane that runs it), not per window — a window-level key is exit 2,
  `<file>: windows[i].harness moved to windows[i].panes[j].harness (the pane that runs it)`. It
  stamps `@ttt_harness` on that pane, agent or helper. At `restore`, every
  pane's harness must be declared in settings: exit 2,
  `layout NAME: windows[CODER].panes[0].harness "x" is not a declared harness (opencode2, opencode, claude, codex)`.
- `ttt tmux restore` builds the windows: panes in file order — each extra pane is
  split from the pane created last, so `pane_index` 1..N follows the file and the saved `layout`
  string binds cells correctly — then the layout applied, then every layout window gets the
  profile's window options and the stamps: `@ttt_agent` on the agent pane, `@ttt_harness` on every
  pane with a harness, `@ttt_command` on every pane with a command, `@ttt_title` on every pane with
  a title. Windows
  already present by name are skipped, never duplicated, so reruns are idempotent. A failed build
  kills the session.
- Restoring under the same session name reconnects to the same durable session identity, so unread
  messages survive; `restore NAME --name OTHER` starts with a fresh mailbox. A missing
  layout exits 2 with `no layout named X (run: ttt tmux layout list)`.
- `ttt tmux save` captures each window's name, geometry (only for
  multi-pane windows), and panes in index order with cwd, command, the helper-pane title
  (`@ttt_title`), the agent (`@ttt_agent`: `true` when it equals the window name, else the name the
  stamp says), and the harness (`@ttt_harness`, agent or helper) when stamped. The command is `@ttt_command`
  when ttt started the pane; otherwise the launch line from the pane's process tree (full argv,
  so `codex resume X` restores with its session args), saved with `"source": "tree"` — or the
  foreground process name with `"source": "process"` when the tree shows only the shell — plus
  a warning to check them before restoring. The pane running the save itself is excluded, so a
  bare terminal never saves as `node`. Idle shells (`sh`, `bash`, `zsh`, `fish`, ...) save as
  `null`. `pane_start_command` is never read: it exposes the full argv, secrets included.
  The layout also records its origin session (`session:`, informational). After a restore,
  humans resume each harness session by hand.

tmux-resurrect does generic save/restore; ttt's is a scoped subset with identity, stamps, badges,
and hand-editable jsonc.

## Tmux commands

Every tmux operation lives behind `ttt tmux`. `ttt tmux --help` and `ttt tmux VERB --help` work
without settings or a tmux session. Outside tmux, select the session with `--session S` after the
verb; these commands never touch mailboxes.

An agent's seat is where its messages land: the pane stamped `@ttt_agent=NAME` in the session.
A window name is not an agent: a window with no registered agent is an unknown target. The first
`ttt` run from a pane registers it: a pane already stamped keeps its name; otherwise it takes the
window name when no agent in the session has it, else `WINDOW-N`, lowest free N (>= 2). That is a
naming default only. `ttt whoami` says `pane: %id (registered now as NAME: messages to that name
land here)` on the run that registered it. Sending to your own name is
`refusing to send a message to yourself`.

The bar and borders follow the stamps. Tabs: `3:W-1·` has no agent (trailing `·`, no stamp in the
window), `2:DOCUMENTER` holds at least one; the unread badge `[2]` sums the agents seated in the
window. Pane borders show the harness in every branch: `DOCUMENTER opencode ~/proj` for a stamped
pane, `tests ~/proj` for a titled helper from a saved layout, `pane 2 · bash ~/proj` for any unnamed
pane (a human `prefix "` split).

Hand-made windows (`prefix c`) get the profile pinned by the `after-new-window` hook and, when tmux
named the window itself (no window-local `automatic-rename`), a `W-N` name — lowest free N against
live windows and live stamps. A window named by its creator (`new-window -n`, `prefix ,`)
keeps the name. The hook never stamps; the first ttt run inside registers the seat.

`ttt send W-1 -- hi` to a window with no registered agent fails with `unknown target: W-1; names may have changed: run ttt tmux tree`.
`ttt send --all` sends to every teammate of your session with an active pane or chat binding. It skips
your own name, scratch names, and names with no seat; a direct `ttt send NAME` still queues for those. It reports scratch names on stderr, for example `ttt: skipping W-1: scratch name`.

| Command | What it does |
|---|---|
| `ttt tmux create --window NAME\|auto [--shell \| --harness [NAME] \| --standalone] [--ready REGEX\|none] [--ready-timeout SECONDS] [--cwd DIR] [-- COMMAND]` | Creates a detached window and registers an agent named like it immediately. Defaults to the session's shell. `auto` generates `HARNESS-N` for a harness or `SHELL-N` otherwise, avoiding live windows, agent names, and old mailboxes. Names use the window charset and fit within 12 characters. Existing window or agent names are refused, with no restart or adoption. Prints `created NAME @id pane %id`, adding the harness and ready time when applicable. `--in`, `--horizontal`, and `--size` apply only to panes. If registration fails, the window stays open and the error names it. `--standalone` skips the stamp and registration: the window is never a mail target, and it refuses `--harness` (exit 2). |
| `ttt tmux create --pane [NAME] [--shell \| --harness [NAME] \| --standalone] [--ready REGEX\|none] [--ready-timeout SECONDS] [--in WINDOW] [--horizontal] [--size PERCENT] [--cwd DIR] [-- COMMAND]` | Creates a registered teammate pane, including shells and custom commands. `--in` defaults to your own window and splits its lowest-index pane; outside tmux it is required. A nameless pane becomes `WINDOW-N` (N starts at 2), avoiding windows, agents, and old mailboxes. Named panes follow the same validation and collision rules as windows. `--horizontal` places it to the right, otherwise below; `--size` is 1..99 percent. Prints `created pane %id in WINDOW (agent NAME[, harness, ready after Ns])`. `--standalone` creates a pane with no teammate, as for windows. |
| `ttt tmux close NAME` | Kills the window; refuses to close the window the command itself runs in (exit 1). Prints `closed NAME @id`. Stored messages are untouched. Takes any window, registered or not. |
| `ttt tmux close --pane TARGET` | Kills one pane (`NAME`, `NAME.N`, or `%id`) in the selected session. Refuses the pane the command itself runs in. Closing the last pane closes its window. Message history remains on disk. |
| `ttt tmux respawn TARGET [-- COMMAND]` | Restarts a pane's command (`NAME`, `WINDOW.N` or `%id`): `COMMAND`, else the recorded `@ttt_command`, else the default shell. Re-stamps the agent and harness. Prints `respawned TARGET pane %id[ with: COMMAND]`. The fix for a `[dead]` pane. |
| `ttt tmux type NAME -- TEXT` | Bracketed paste into NAME's seat, no Enter. Not for messages — those go through `ttt send`. Prints `typed into NAME pane %id`. |
| `ttt tmux press NAME KEY` | One tmux key name (`Enter`, `Escape`, `Tab`, `C-c`, `M-x`, ...). `C-c` interrupts the running command. Prints `pressed KEY in NAME pane %id`. |
| `ttt tmux wait NAME --for REGEX [--timeout SECONDS]` | Polls NAME's seat's screen (last 200 lines, every 500 ms) until a line matches the JS regular expression; prints the matching line, exit 0. Each line is tested and printed without trailing ASCII spaces (tmux 3.2 pads joined lines), so `$` anchors match on every supported tmux; `create` readiness matches the same way on the visible screen only. `ttt tmux capture` output is unchanged. Timeout: exit 1, `NAME did not show /REGEX/ within Ns`. Bad regex: exit 2. `--timeout` defaults to `wait.seconds`, capped by `wait.maxSeconds` — same settings as message waits. Screen state, not messages. |

`type` and `press` refuse two things, both exit 1: a dead pane (`pane %id of NAME is
dead; run: ttt tmux respawn NAME` — tmux's `send-keys` into a dead pane silently succeeds, so the
refusal is the point) and a window with `synchronize-panes` on (keys would reach every pane).

Both `create` containers default to the session's shell; `--shell` selects that explicitly.
Every new pane gets `@ttt_agent`; harnesses also get `@ttt_harness`, and explicit commands
get `@ttt_command`. You can launch a harness manually inside a registered shell later.
`--harness` bare selects the settings' default; `--harness NAME` selects a declared harness.
Unknown harnesses or a missing default are exit 2. Shell, harness, and `-- COMMAND` choices
are mutually exclusive. There is no helper flag.

Harnesses wait for their configured ready prompt. `--ready REGEX` overrides it; `--ready none`
skips the wait. Custom commands do not wait unless given `--ready`. Plain shells reject
`--ready` and `--ready-timeout`. The timeout defaults to `wait.seconds`, capped by
`wait.maxSeconds`. A timeout exits 1, names the unmatched pattern, and leaves the created
window or pane available. Readiness reads only the visible screen, not old scrollback.

Driving verbs (`type`, `press`, `wait`, `create --pane --in`) take a pane target:
NAME (the pane stamped NAME in the session), WINDOW.N (`pane_index` N — base-index 1 under the
agents profile), or %id. A NAME with no registered agent is exit 1,
`unknown target: S:NAME (no registered agent; use NAME.N or %id for a pane)`; a wrong pane index is
`window NAME has no pane 7`. `create --pane --in WINDOW` takes a window name. `close` takes any window.

To prepare teammate shells without starting a harness automatically:

```sh
ttt tmux create --window REVIEWER --shell
ttt tmux create --pane TESTER --in REVIEWER
# Launch claude, opencode2, or another program manually in either shell when ready.
# Both names are already registered.
```

## Waiting for messages

If native wake works for your chat, you can end your turn when idle. No `ttt read --wait` is needed for wake.
Otherwise, use one `ttt read --wait` per idle period rather than polling.

`--wait` turns a send or a read into a blocking call, so an agent stops instead of polling:

| Command | Effect |
|---|---|
| `ttt send B --wait [--timeout SECONDS] -- question` | Print the send status, then wait for unread mail in this thread. Print the returned batch in full and mark only those messages read. |
| `ttt thread T.M reply --wait [--timeout SECONDS] -- answer` | Same, in-thread. |
| `ttt send A B ... --wait` | Same, for the group thread. |
| `ttt read --wait [--timeout SECONDS]` | Block until anything is unread, then print the batch exactly like `ttt read` (marks read). Without `--timeout`, consecutive empty waits last `wait.seconds + 60 * streak`, capped at `wait.maxSeconds` (120, 180, 240, then 300 seconds with defaults). An arrival resets the streak. Ramped waits announce it on stderr: `ttt: waiting 180s after 1 empty wait; any arrival resets it`. After `wait.maxIdle` (default 5) consecutive empty waits, the next wait tells you to end your turn. Do not loop waits. Cannot combine with `--peek`, `--latest`, or `--headers-only`. |

Reply waits do not print headers from other threads. Use `ttt read --headers-only` to see other unread mail
without marking it read.

`--timeout` is an integer between 1 and `wait.maxSeconds` (default `wait.seconds`, 120; cap 300); out
of range exits 2. An explicit `--timeout` skips the ramp and keeps the range check; `--timeout`
without `--wait` is a usage error, and so is `--wait` with `--fyi`. A timeout is not an error:
exit 0 with `ttt: no reply within Ns; M unread.`
(send/reply) or `ttt: nothing arrived within Ns; M unread.` (read — N is the effective length). An
interrupted wait (SIGINT/SIGTERM) is also exit 0, and resets the streak. `send --wait` and
`reply --wait` never touch the streak: they await one thread, not idleness. After `wait.maxIdle`
(default 5) consecutive empty `read --wait`s without `--timeout`, the next one exits at once,
exit 0, with `ttt: nothing arrived after 5 empty waits. End your turn here. ...` — end the turn
instead of waiting again, unless mail is already unread (it then delivers immediately).

A live wait suppresses new wake and pane paste attempts for the messages it can return, including
urgent messages. `ttt read --wait` covers all unread mail for the waiting teammate. `ttt send --wait`
and `ttt thread T.M reply --wait` cover only their thread. Mail outside that thread still follows the usual
delivery rules. If the wait returns a message, it marks the message as read.

One of you must go first: `send --wait`/`reply --wait` to a teammate who is already waiting on a
thread you participate in fails with exit 1, `B is already waiting on a reply from you (thread
ttt-...); answer first`. A plain `read --wait` never blocks anyone.

For harnesses: a `--wait` call stays open for the whole wait. If your harness caps tool-call time
below 300 seconds, pass a smaller `--timeout`.

## Identity resolution

ttt figures out who you are on its own from the `TMUX_PANE` environment variable tmux sets in every
pane. It never walks the process tree: a harness service (OpenCode `serve --service`) runs every agent
command as its own child, so the tree names the pane the service started in, not the agent's. It never trusts the tmux active window, so a
human switching panes cannot reassign your identity. `ttt whoami` prints the resolved session,
name, window and pane. The first `ttt` run registers that pane, like any first `ttt` run: stamps
`@ttt_agent=NAME` on it — that stamp, not send history, is where `ttt tmux capture` and the driving
verbs look. A stamp is never cleared by another pane's claim (only the same name elsewhere, as a
dedupe).

A chat ID comes before the pane: a harness chat resolves only through `ttt join`, never through the
pane it runs in (see [Join a chat](#join-a-chat)). Detected origin stays separate. `ttt tmux` verbs take
`--session NAME` after the verb as a local target option, never as an actor override. No command
acts as another teammate.

## Agents

Give your agents the `ttt` skill so teammates learn `ttt` on their own. The skill ships inside the
package under `skills/` (the npm skills convention), so both installers find it:

```sh
npx skills add tasarren/ttt                               # from GitHub; later: npx skills update
npx skills add "$(npm root -g)/@tasarren/ttt"             # from the installed package; the symlink stays current on every upgrade
npx skills-npm                                            # when ttt is a project dependency; re-syncs on install
```

The [skill](skills/ttt/SKILL.md) separates harness chats, which do not need tmux, from tmux operations.
For project onboarding, copy [the instructions template](skills/ttt/instructions.md) into your project's
`AGENTS.md` or an agent's system prompt. Supply each agent's teammate name or role, and the session
if the project assigns one.
`ttt setup` installs hooks or plugins. It does not edit `AGENTS.md`.

[Agent prompt](docs/agent-prompt.md) provides a longer standalone version for agents without the skill.
See [development](docs/development.md) for contributor documentation.
