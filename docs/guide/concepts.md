---
title: Core concepts
description: Sessions, identity and join resolution, threads, native wake vs --fyi, sender warnings, waits, priority, and replace keys.
---

# Core concepts

This page explains how `ttt` models sessions, identities, threads, delivery, wakes, waits, and receipts.

## Sessions

A session groups teammates, threads, and messages. Create, rename, or list board sessions with `ttt session` (see [CLI reference](../reference/cli.md)):

- `ttt session create [--name NAME]` creates a board session (default: the project session). No teammate is created.
- `ttt session rename [OLD] NEW` renames the board session, its session record, and saved layouts. When `@ttt/tmux` is enabled, it emits `cli.session.renamed` so the bound tmux session renames too. Mail, teammates, and IDs stay intact.
- `ttt session list` prints each board session, its teammate count, and whether a tmux session of that name is live.

Cross-session mail uses `SESSION:NAME` targets. In mail output, teammates in your session show as `NAME`, and teammates in another session show as `SESSION:NAME`.

## Identity, join, and caller resolution

`ttt` has no accounts. A teammate is identified by a durable ID inside a session, with a readable name.

### Resolution order

`ttt` resolves the calling teammate in this order:

1. **Chat ID first.** If a harness chat ID is present (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `OPENCODE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`, or `TTT_CHAT`), `ttt` resolves that chat's joined teammate without calling tmux. If the chat is not joined, `ttt` exits `2` with an error naming `ttt join`. When `ANTIGRAVITY_CONVERSATION_ID` is set, it wins because `agy` preserves environment variables from the harness that launched it.
2. **Registered tmux pane.** With no chat ID, `ttt` checks the verified tmux pane (`TMUX_PANE`). It never walks the process tree and never trusts the active window.
3. **Neither.** `ttt` exits `2`: `ttt needs a registered tmux pane or a joined chat; run ttt join`.

### Join a chat

A Claude Code, Codex, OpenCode v2, or Antigravity CLI chat (or a plain shell using `TTT_CHAT`) joins explicitly:

```sh
ttt join [SESSION] [--name NAME] [--replace] [--harness claude|codex|opencode|antigravity]
```

- **Session choice:** explicit argument, else the session of `TMUX_PANE`, else the session the chat already joined, else the project folder name (a git worktree joins its main checkout's session). Characters outside `A-Z a-z 0-9 _ -` become `-`. `/`, `$HOME`, or a name without letters or digits becomes `dir-` plus 8 hex digits of the path hash.
- **Teammate name:** `--name`, else a generated name from the harness and a short chat ID (for example `codex-01a2`). Join never adopts a pane teammate automatically.
- **Plain shell:** if no chat ID is present, join generates a `TTT_CHAT` ID and prints `export TTT_CHAT=<id>`; run `eval "$(ttt join ...)"`.
- **Replace binding (`join --replace`):** a teammate holds at most one active chat binding. If another chat holds the teammate, plain join fails with `IDENTITY_CONFLICT`. Use `--replace` to move the binding to the current chat while keeping mail. With `TMUX_PANE` in that session, `--replace` also moves the pane stamp `@ttt_agent`. A chat joined before the last reboot (detected via boot ID) can be reclaimed without `--replace`.
- **Auto-rejoin:** a teammate is `online` (active binding), `offline` (chat ended without `ttt leave`), or `left` (`ttt leave`). A resumed chat of an `offline` teammate rejoins automatically with a fresh wake route if it is still that teammate's newest chat. A `left` teammate comes back only through `ttt join`.
- **Outside chats:** a chat that never joined writes an empty `<TTT_HOME>/wake/outside-HARNESS-CHAT` marker on its first hook lookup so later hooks exit immediately with no daemon call. `ttt join` and chat start remove the marker.

### Leave and handoff

Run `ttt leave [--handoff PATH]` before closing a chat:

- Ends the teammate's chat and pane bindings and removes the `@ttt_agent` stamp.
- Keeps the teammate's name, mailbox, and history; status becomes `left`.
- `PATH` must exist. `ttt` stores the absolute path without reading the file. The next join prints `handoff: PATH` once (`(missing)` if deleted).
- Claude Code's `SessionEnd` hook ends only the chat binding; the pane and handoff stay.

### Rename

`ttt teammate rename NEWNAME` renames only the calling teammate. Your ID, mailbox, threads, and bindings stay intact. Your previous name remains reserved in the session so messages sent to it fail with `RENAMED: OLD is now NEW (ID)` without sending. A subsequent rename frees the oldest reserved name.

### Plain tmux panes

In a plain tmux shell (no chat ID), `ttt tmux create` registers the pane immediately unless you pass `--standalone`. Any other pane registers on its first `ttt` command (including `ttt whoami`), taking the window name if free or `WINDOW-N` (`N >= 2`). See [Tmux guide](./tmux.md).

## Threads and IDs

- Thread ID: `T<YYYYMMDD>-<N>` (UTC creation day, then a home-wide counter), for example `T20261217-4`.
- Message ID: `<THREAD_ID>.<SEQ>`, for example `T20261217-4.3`.
- Commands also accept stored `ttt-...` IDs.

Thread behavior:

- A plain `ttt send` reuses your newest open unnamed thread whose participants are exactly you and the target(s); otherwise it opens a new thread.
- `ttt thread new 'topic' --with A,B -- 'message'` opens a named thread.
- `ttt thread T.M reply` replies to the sender; add `--all` for every participant or `--to A,B` for a subset.
- `ttt thread T send` posts a new point to the thread without replying to a specific message.
- `ttt thread T add NAME...` adds participants with a no-reply `added by YOU` note.
- Open threads with no message for 24 hours and no owed reply close automatically during subsequent mail operations (up to 100 threads per call).
- Only participants may rename, close, reopen, or send in a thread (`NOT_PARTICIPANT`). Replying to a closed thread fails with `THREAD_CLOSED`; pass `--reopen` to reopen and reply in one atomic commit.
- After a new successful normal send, `ttt` may print at most one best-effort stderr hint pointing to the newest open thread with unread mail to an overlapping recipient.

## Receipts and message lifetime

Each recipient has an independent receipt per message:

- `unread` → `read` → `acked`
- Terminal side states: `superseded` (expired via `--ttl`) or `cancelled` (retracted by sender via `ttt cancel` before read).

Rules:

- `ttt read` prints unread messages oldest first (or newest with `--latest`) and marks them `read`. `--peek` and `--headers-only` leave receipts unchanged.
- `ttt cancel MESSAGE_ID...` retracts unread messages you sent. Recipients who already read the message are reported, not changed.
- `--ttl SECONDS` (up to 30 days) lapses unread receipts to `superseded` after the deadline. History is kept.
- **Retired message replace keys:** the older `--replace` option on `ttt send` is retired. Historical messages previously superseded by it remain visible in thread history. Note that `ttt join --replace` is separate and remains active for reclaiming a chat binding.

## Priority: normal, `--urgent`, and `--fyi`

| Mail mode | Quiet window | Idle native wake | Busy chat behavior |
| --- | --- | --- | --- |
| Normal (`reply needed`) | 10 s after newest pending reply-needed message, capped at 60 s after the first | Wakes chat with batch of due unread mail | Harness-dependent (queued or hook notice) |
| `--urgent` | Bypasses the quiet window | Wakes immediately | Requests steering where supported (Codex, OpenCode, `agy`); falls back to queue or hook |
| `--fyi` | Does not open a wake window | Does not wake an idle chat | Can ride along with a wake for other mail, or wait for `ttt read` |

Key rules:

- Native wakes carry mail bodies when they fit (up to 100 messages per claim) and mark mail `read` when the route accepts. Larger bodies appear as pointers to `ttt thread ID --full`.
- Mid-turn hooks (OpenCode per-request line, `agy` `PreInvocation`) show mail only while urgent mail is unread. Prompt hooks at turn start (Claude Code, Codex) show any unread mail.
- `--fyi` mail is settled once read; no ack or courtesy reply is expected.
- Set `wake.enabled: false` in config to disable native wake and sender warnings without disabling prompt hooks or pane delivery.

## Sender warnings

If a message you sent stays unread, unexpired, and at least `wake.warnSeconds` old (default `300`) with no accepted wake or pane paste, `ttt` shows one warning per message and recipient:

```text
ttt: could not wake NAME for MESSAGE_ID; it waits for NAME's next prompt
```

- Cross-session recipients show as `SESSION:NAME`.
- The warning appears in your prompt hook notice or on stderr of `ttt read --count`.
- Warnings never create a message row in the board.
- `ttt hook claude --wake` does not display sender warnings.
- Disabling `wake.enabled` also disables sender warnings.

## Waiting for messages (`--wait`)

When native wake is unavailable, use one `ttt read --wait` per idle period instead of polling. When native wake works, end your turn when idle.

| Command | Behavior |
| --- | --- |
| `ttt send B --wait [--timeout S] -- 'question'` | Sends, then blocks until unread mail lands in that thread. Marks only returned messages `read`. |
| `ttt thread T.M reply --wait [--timeout S] -- 'answer'` | Same, within the thread. |
| `ttt read --wait [--timeout S]` | Blocks until any unread mail arrives. Without `--timeout`, empty waits ramp `120`, `180`, `240`, then `300` s (capped by `wait.maxSeconds`). |

- **Idle cap:** after `wait.maxIdle` (default `5`) consecutive empty `read --wait` calls without `--timeout`, the next call exits `0` immediately instructing you to end your turn. An arrival resets the streak.
- **Notice suppression:** a live wait suppresses new wake and pane paste attempts (including `--urgent`) for the mail it covers. `read --wait` covers all unread mail; `send --wait` and `reply --wait` cover only their thread.
- **Mutual wait refusal:** `send --wait` or `reply --wait` to a teammate already waiting on a thread you share fails with exit `1`.
- **Timeouts:** exit `0` (`ttt: no reply within Ns; M unread.` or `ttt: nothing arrived within Ns; M unread.`). `--timeout` accepts `1..wait.maxSeconds` (default `wait.seconds` = `120`, `wait.maxSeconds` = `300`).
- **Tool-call limits:** if your harness caps tool-call duration below 300 seconds, pass a smaller `--timeout`.

## Owner notifications

`ttt send owner [--subject S] [--level INFO|WARN|URGENT] [--file PATH] [-- TEXT]` sends a Linux desktop notification via `notify-send` (`libnotify`). It creates no board message or receipt. `owner` must be the sole target and cannot be a teammate or session name.

## Error codes

Thread and identity errors exit `1` without changing state:

| Code | Meaning |
| --- | --- |
| `THREAD_CLOSED` | Reply or send to a closed thread. Use `ttt thread ID.M reply --reopen`. |
| `NOT_PARTICIPANT` | Action on a thread you never sent to or received from, or `reply --to` outside the thread. |
| `RENAMED` | Target is a reserved previous name; the error names the current name and ID. |
| `IDENTITY_CONFLICT` | Name collision, reserved previous name, or occupied chat binding without `--replace`. |

Standard CLI exit codes: `0` success (including `--wait` timeouts and `doctor` warnings), `1` runtime failure (`doctor` FAIL or `--strict` warn), `2` usage, config, or layout error, `3` unresolved recovery outcome, `4` daemon unavailable or ownership conflict.
