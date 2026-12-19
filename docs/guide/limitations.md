---
title: Limitations
description: Harness and scenario compatibility matrix, delivery qualifications, global limits, and known implementation ceilings for ttt.
---

# TTT limitations

This reference describes the v0.2.4-rc.2 candidate. Harness behavior can change between harness versions.

## Harness and scenario matrix

`Works` means the path exists under the conditions below, not that every version or configuration was tested. `Limited` gives a condition or gap. `Not supported` means no such integration exists. `Unknown` means the available evidence does not establish the result. Shell means a joined shell using `TTT_CHAT`; pane means an unjoined plain tmux pane. All chat columns require a joined chat unless stated otherwise. Native hooks require setup and an enabled harness hook/plugin. A shared local TTT store is required for mail.

| Scenario | Claude Code | Codex | OpenCode service | OpenCode `--standalone` | agy | Shell / `TTT_CHAT` | Plain tmux pane |
|---|---|---|---|---|---|---|---|
| Join | Works | Works | Works | Works; no wake route | Works | Works; export generated ID | Limited: pane identity needs no join; join creates a separate shell chat |
| Auto-rejoin after resume | Limited: newest offline chat at `SessionStart` | Limited: newest offline chat at `SessionStart` | Limited: newest offline chat when TUI shows it | Limited: same TUI path | Limited: first main-chat `PreInvocation` | Not supported: no harness event | Not applicable: pane identity |
| Leave | Works | Works | Works | Works | Works | Works | Limited: ends teammate bindings; no harness chat to end |
| Notice at prompt | Works: hook | Works: hook | Limited: urgent unread only | Limited: urgent unread only | Limited: urgent unread only | Limited: pane paste if eligible; otherwise read manually | Limited: pane paste if eligible; otherwise read manually |
| Notice mid-turn | Limited: wake hook, not steering | Limited: next prompt hook | Limited: urgent plugin notice or steer; normal native wake queues | Limited: urgent plugin notice, no native wake | Limited: urgent at next model call; normal reply-needed mail at `Stop` | Limited: pane paste, not a harness event | Limited: pane paste, not a harness event |
| Idle native wake | Limited: watcher and trusted hooks | Limited: shared app-server socket | Limited: registered service | Not supported: no registered route | Limited: route and idle mark required | Not supported: no native route | Not supported: no native route |
| Wake closed/unloaded chat | Limited: Claude end removes binding | Limited: resumes `notLoaded`; failed calls fall back to queue | Limited: service must still serve chat | Not supported: no route | Limited: presence sweep ends binding after exit | Not supported: no native route | Not supported: no native route |
| Urgent steer | Not supported: TTT does not request steering | Works: urgent turn request; failure queues | Works: `steer` | Not supported: no route | Works: at next model call | Limited: urgent pane paste, not native steer | Limited: urgent pane paste, not native steer |
| Busy chat / queue | Limited: same wake hook for normal and urgent | Limited: normal queues; accepted queue cannot be withdrawn | Limited: normal queues; accepted queue cannot be withdrawn | Limited: prompt plugin only | Limited: normal wake skipped; hooks show notices | Limited: paste can interrupt input | Limited: paste can interrupt input |
| Pane border label | Limited: join and session hooks; rename at next start | Limited: join and start; rename at next start | Limited: join and TUI plugin | Limited: join and TUI plugin | Limited: join-time label | Not supported: no chat label writer | Limited: pane number and fallback, not a chat label |
| Chat title rewrite | Limited: next prompt hook | Limited: shared app-server must respond | Limited: serving registration required | Limited: no serving registration found | Limited: agent shell route and undocumented RPC | Not supported: no harness title | Not supported: no harness title |
| Setup / remove | Works; removal also deletes wake folder | Limited: trust folder and review `/hooks` | Limited: rerun setup to refresh copied plugin | Limited: same plugin setup | Limited: project folder must be trusted | Not supported: no shell hook installation | Not supported: no pane hook installation |
| Doctor | Limited: `ttt tmux doctor` checks tmux session/profile, not harness wake end-to-end | Same | Same | Same | Same | Same | Same |
| `ttt tmux create` | Limited: configured harness and tmux required | Same | Same | Limited: lab uses separate standalone target; check configured launch command | Same | Limited: can create shell | Works: creates registered pane unless `--standalone` |
| Subagents / child sessions | Unknown: no general inheritance guarantee | Unknown | Unknown | Unknown | Limited: own chat ID; empty `lastUserInput` never auto-rejoins | Limited: inherited `TTT_CHAT` selects same chat identity | Limited: inherited pane identity is not a separate teammate |
| Multiple chats in one pane | Limited: one visible label; each chat joins separately | Same | Limited: TUI switches update label | Same | Limited: join-time label | Limited: one environment selects identity | Limited: one pane binding; multiple panes per window supported |
| Reboot | Limited: boot-ID binding can be taken; old bindings without boot ID cannot | Same | Same | Same | Same | Same | Limited: tmux server and panes must exist again |
| Daemon down | Limited: commands can start daemon; hook exits silently on failure/deadline | Same | Same | Same | Same | Same | Same |
| `tmux.enabled=false` | Limited: chat mail and hooks remain; no pane operations or labels | Same | Same | Same | Same | Limited: joined chat mail remains | Not supported: pane context refused |
| No tmux | Limited: joined chat mail and native route do not require tmux | Same | Same | Limited: joined chat mail and plugin, no native wake | Limited: joined chat mail and native route do not require tmux | Limited: joined chat mail, no native wake | Not supported: no pane |
| Cross-session mail | Works: explicit `SESSION:NAME` | Same | Same | Same | Same | Same | Same |

<!-- Matrix sources: README.md:14-21, 219-232, 234-310, 312-346, 358-394, 418-434, 472-481, 504-509, 555-567, 672, 709-711; packages/cli/src/commands/join.ts:33-95,103-137; packages/cli/src/commands/chat-session.ts:19-57; packages/cli/src/commands/hook.ts:18-44,93-110,143-171; packages/cli/src/commands/setup.ts:37-47,50-91,167-183; packages/cli/src/daemon/wake.ts:20-49,94-126,158-172; packages/cli/src/settings.ts:81-82,295-309; docker/scripts/cases.ts:26-31,63-67,102-105,130-149; docs/guide/harnesses/antigravity.md:64-74; packages/tmux/src/profile.ts:31. -->

### Delivery and identity qualifications

- Native wakes carry mail bodies when they fit (up to 100 messages per daemon claim); larger bodies can appear as a pointer to `ttt thread ID --full`. Pane pastes and prompt notices carry counts or IDs, not bodies. A fallback paste clears the input line first and can erase typing.
- Normal FYI mail alone does not wake an idle chat; `--urgent` can still wake it. It can ride along with a wake for other mail, or wait for a read. Normal wake batches wait for 10 seconds after the newest reply-needed message, capped at 60 seconds from the first reply-needed message; urgent mail bypasses the window. Old `notify*` settings are ignored.
- Queue acceptance can mark mail read before the chat runs another turn. If that turn never runs, the message remains in thread history but may never be shown. A daemon crash between wake acceptance and the read commit can cause a duplicate wake. Claude reads mail in its wake hook before reporting acceptance. <!-- packages/cli/src/daemon/delivery.ts, packages/cli/src/commands/hook.ts, packages/board/src/operations/notices.ts -->
- OpenCode route discovery scans `service*.json` under the OpenCode state directory and probes each registration for the chat. Unreadable registrations and dead services are skipped. `--standalone` and `--server` do not supply a route through this discovery. The shared server plugin has no per-pane identity; the TUI plugin reports the displayed session. <!-- packages/cli/src/commands/join.ts:115-137; README.md:344-346, 370, 422-423; opencode-plugin/tui.mjs:1 -->
- Codex does not install `SessionEnd`: it fires about a minute after quit while the thread stays wakeable. If a Codex turn call fails, fallback queue acceptance can leave a notice waiting until the thread opens; acceptance does not prove a turn ran. <!-- packages/cli/src/commands/setup.ts:41-47; packages/cli/src/daemon/wake.ts:94-119,158-172 -->
- agy emits no `SessionStart` on resume. An agy subagent hook does not auto-rejoin or show sender warnings; its chat ID is distinct from the parent. Its notice hash can miss a replacement when counts and first IDs stay unchanged. `agentapi` can answer OK for an unknown chat ID. <!-- packages/cli/src/commands/hook.ts:143-171; packages/cli/src/daemon/wake.ts:122-126; docs/guide/harnesses/antigravity.md:64-74 -->
- Prompt hooks do not call tmux when a chat ID is present. Pane labels depend on session events, join, or the OpenCode TUI. A label disappears when the foreground command changes; a different program with the same command name can retain a stale label. A pane that cannot set pane-scoped border format retains the user's border. Claude receives `session_title` from the hook; generated title availability is not guaranteed by this interface. <!-- packages/cli/src/commands/hook.ts:99-110,191-201; README.md:303-310; packages/tmux/src/profile.ts:31; packages/tmux/src/panes.ts:128 -->
- A chat ID selects the caller before a pane does. Nested harness environments can contain multiple IDs: join requires `--harness` when ambiguous; normal resolution uses the first joined ID in environment order, except agy takes priority. IDs are trusted identity evidence, not authentication. <!-- packages/cli/src/commands/join.ts:103-112; packages/cli/src/context.ts:105; packages/cli/src/settings.ts:81-82,295-302; README.md:312-320 -->
- Only the newest offline chat can rejoin automatically. `ttt leave` prevents auto-rejoin; a replaced chat receives no notices until it joins again. Claude `/clear` and forks use a new ID. <!-- README.md:282-291; packages/cli/src/commands/chat-session.ts:41-57 -->
- GUI clients, Cursor, Grok and Claude Code background sessions have no supported native wake. Antigravity App integration is untested. <!-- README.md:382-383; docs/guide/harnesses/antigravity.md:68-69 -->

## Global limits

| Area | Limit | Source |
|---|---|---|
| Runtime and tmux | Node.js `>=26.12.1`; tmux `>=3.2` only for tmux integration. CI Docker matrix uses tmux 3.2, 3.4 and 3.8. | `package.json:7-8`, `README.md:27-30,138-142` |
| Package management | Repository development uses Corepack/pnpm. Release workflow installs pnpm 12.15.0; this is not evidence that every other pnpm version fails. | `AGENTS.md:21`, `.github/workflows/release.yml:22` |
| Platform | Owner desktop notification uses Linux `notify-send`; agy exit detection uses Linux `flock`, and missing `flock` releases nothing. Boot-ID detection reads Linux `/proc`; failure records no boot ID. General macOS support is not established by these sources. | `packages/cli/src/commands/owner.ts:16`, `packages/cli/src/daemon/sweep.ts:22`, `packages/cli/src/commands/join.ts:69-70` |
| Schema and protocol | Store schema is 10; newer schema or minimum reader is refused. Control and application protocol versions are 1. Legacy JSON requires offline migration. | `packages/board/src/database.ts:13,104-109`, `packages/cli/src/protocol.ts:4,50-51`, `README.md:71-72,512-516` |
| Frames and bodies | `CONTROL_LIMIT` is 65,536 bytes including the effective configuration response. Message bodies max 1,048,576 bytes; request max 6,356,992 bytes; result max 8,388,608 bytes. Raw input capture can reject a valid body followed by excessive input. | `packages/cli/src/protocol.ts:4-5`, `packages/cli/src/settings.ts:320-324`, `packages/board/src/operations/boundary.ts:31-33`, `packages/cli/src/args.ts:101-110` |
| Notice | Prompt notices max 8,000 bytes, query at most 50 threads and truncate long session/teammate labels to 200 characters. Remaining threads are counted. | `packages/cli/src/commands/hook.ts:22-25,128,221-239` |
| Configuration | `readMax` is 1–1,000; `wake.warnSeconds` 10–86,400. Second-valued timers bounded by 2,147,483; tmux delays by 2,147,483,647 ms; coupled pacing must fit a safe integer. Unknown keys fail. Explicit harness configuration needs exactly one default. | `packages/cli/src/settings.ts:369-401,405-447`, `packages/cli/src/harnesses.ts:42-45,92-95` |
| Time windows | Prompt hook deadline 15 s; end hook 2.5 s; each wake route 10 s. Normal pane paste waits for 2 s quiet up to 15 s. Pane and agy presence sweeps run every 30 s. Timing is not a delivery guarantee. | `packages/cli/src/commands/hook.ts:18-21,38-44`, `packages/cli/src/daemon/wake.ts:20-21`, `README.md:393-394,431-434,560-563` |
| Markers | Outside-chat markers are empty files and never pruned. Join and chat start remove the applicable marker. `open:` hashes are per teammate and not pruned. | `packages/cli/src/settings.ts:116-119`, `packages/cli/src/commands/hook.ts:93-105,179-183` |
| Runtime settings | Changes apply after daemon restart. Old and new clients may reject each other’s config snapshots; restart after installing. A malformed higher-priority `config.jsonc` does not fall back to `config.json`. | `README.md:591-602` |

## Other implementation ceilings

| Ceiling | Source |
|---|---|
| A lost reply can lose the handoff line; the handoff file remains. | `packages/board/src/operations/mailbox.ts:104` |
| Notice dispatch samples socket liveness; a socket closing before that read can suppress a notice once. | `packages/board/src/operations/notices.ts:77` |
| Pane claim has no absence-proof retry; a later claim or `session create --tmux` settles it. A pane created and bound during another claim can be released. | `packages/board/src/operations/identities.ts:375`, `packages/cli/src/context.ts:147` |
| Capture strips control characters by code point. | `packages/cli/src/commands/capture.ts:68` |
| Inbox thread list covers caller session only; use `ttt threads --session` for another session. Status lookup is per message, so large threads cost more queries. | `packages/cli/src/commands/inbox.ts:140,272` |
| Session creation has no teammate name and creates no teammate. Rename updates a shared window name only when it carries the old teammate name. | `packages/cli/src/commands/session.ts:65`, `packages/cli/src/commands/teammate.ts:101` |
| Missing or newer title database schema leaves the label without a title. Failed title rewrite is not retried until a later join with a new name. agy title RPC is undocumented and can change. | `packages/cli/src/commands/chat-session.ts:64-77`, `packages/cli/src/chat-title.ts:48,86`, `docs/guide/harnesses/antigravity.md:56-62` |
| A timed-out hook exits even with a query in flight. Claude wake acceptance waits only until the route deadline; a later `.fired` does not count. | `packages/cli/src/commands/hook.ts:38-44`, `packages/cli/src/daemon/claude-wake.ts:16` |
| When delivery has no pane, that delivery work is dropped; unread mail remains for hook notice. Each output frame must flush within 5 seconds, including an 8 MiB frame. | `packages/cli/src/daemon/delivery.ts:269`, `packages/cli/src/daemon/dispatch.ts:428` |
| Guardian does not kill a process after a grant may have reached its owner. Codex private-socket WebSocket handshake does not check the accept key. | `packages/cli/src/daemon/guardian.ts:53`, `packages/cli/src/daemon/wake.ts:180-186` |
| A non-git subfolder names its own default session. The settings validator is a small hand-written validator, not a schema library. | `packages/cli/src/session-name.ts:15`, `packages/cli/src/settings.ts:405` |
| Source-mode starter tests have a 5-second start budget that a loaded CI host can exceed. | `packages/cli/tests/restore.test.ts:55` |
| Idle thread closure runs during mail operations, not on a timer, and handles at most 100 threads per call. | `packages/board/src/operations/threads.ts` |
