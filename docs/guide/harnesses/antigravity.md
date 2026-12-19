---
title: Antigravity CLI (agy)
description: How ttt delivers mail, manages routes, writes chat titles, and tracks presence for Antigravity CLI chats.
---

# Antigravity CLI (`agy`)

How `ttt` delivers mail to an Antigravity CLI chat. The host lab tested this flow. The Docker lab did not
test it. Setup and join commands are in the [Core concepts](../concepts.md#join-a-chat).

## Hook events

`ttt setup antigravity` writes one `ttt` hook group to `~/.gemini/config/hooks.json` (`--project`:
`.agents/hooks.json`). Both handlers run `ttt hook antigravity`. The command reads `hookEventName` from stdin.

| Event | Used | Why |
|---|---|---|
| `PreInvocation` | yes | Fires before every model call, also mid-turn (`invocationNum` above 0). It injects a new notice as a system message and removes the idle mark. |
| `Stop` | yes | Fires when a turn ends. An unseen notice continues the turn once (`decision: continue`). With no unseen notice, it writes the idle mark for the daemon. |
| `SessionStart` | no | It fires only for a new chat, and subagents fire it too. The owner names teammates, so `ttt` does not join chats automatically. |
| `PostInvocation` | no | `PreInvocation` already reaches the model at the next call. |
| `PreToolUse`, `PostToolUse` | no | They cannot inject text. |

A setup from an earlier version installed `PreInvocation` only. Run `ttt setup antigravity` again (same
scope) to replace that group with the two-handler group.

## Delivery

```mermaid
flowchart TD
  M[New unread mail] --> U{--urgent?}
  U -- yes --> W[daemon: agentapi send-message CHAT NOTICE]
  W --> S[steers a busy chat at its next model call, or starts a turn in an idle one]
  U -- no --> I{antigravity-CHAT.idle exists?}
  I -- yes --> W
  I -- no --> B[busy chat: daemon skips, no call — not accepted]
  B --> P[PreInvocation: notice once as a system message, mid-turn too]
  B --> T[Stop: unseen notice continues the turn once]
  T -- nothing unseen --> D[write antigravity-CHAT.idle]
  P --> R[agent runs ttt read]
  X[agy process exits] --> L{presence/CHAT.lock free? checked every 30 s}
  L -- yes --> E[daemon ends the chat binding; teammate and mail stay]
```

The hook compares a hash of the notice text with `<TTT_HOME>/wake/antigravity-CHAT.last`. It sends a
notice only when the text changed, and removes `.last` when no eligible mail remains (read or wait-covered)
so unread mail becomes visible again once a temporary wait ends. A successful wake removes the idle mark.

## Route file and secrets

- `ttt join` and every later `ttt` command run in the chat write `<TTT_HOME>/wake/antigravity-CHAT.route`
  (mode 0600). The file holds the agy server address and CSRF token from `ANTIGRAVITY_LS_ADDRESS` and
  `ANTIGRAVITY_CSRF_TOKEN`. `ttt` rewrites the file only when a value changes. A resumed chat runs in a
  new agy process, so its first `ttt` command updates the file.
- The SQLite store keeps only the file path and the `agentapi` path, never the token.
- The daemon reads the file for each wake and passes both values to `agentapi` in its environment, not
  on its command line.
- `ANTIGRAVITY_CONVERSATION_ID` takes priority over other chat variables. agy keeps the variables of the
  harness that started it.

## Chat title

`ttt join` in the agent shell titles the chat `NAME-DDMMYY_HHMM-OLD`. It reads `OLD` from
`~/.gemini/antigravity-cli/conversation_summaries.db` (read-only) and sets the title with the language
server RPC `UpdateConversationAnnotations` (`mergeAnnotations: true`, CSRF token from the shell). This RPC
is undocumented (agy 1.5.20). If it changes, the title stays and join still succeeds. A join from outside
the chat has no server address, so it sets no title.

## Known limits

- Subagents: they run hooks with their own chat ID and an empty `lastUserInput`. They never rejoin.
  Their notices are not mail for the parent chat.
- GUI: the Antigravity App is not tested. Hook events, environment variables, `agentapi` and exit
  detection there are unknown.
- Notice dedup: the hash covers the notice text, which names counts and the first IDs per thread.
  If one message is read and another arrives with the same counts, the hook does not show the new notice.
  The next change in counts shows it.
- No hook fires on exit. The daemon releases the binding when nothing holds the presence lock, within
  about 30 s. This needs Linux `flock`; without `flock`, nothing is released.
