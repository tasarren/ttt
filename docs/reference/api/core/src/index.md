---
title: "core/src"
description: "Generated TypeDoc API reference for core/src."
---
[**ttt Public API**](../../index.md)

***

[ttt Public API](../../index.md) / core/src

# core/src

## Classes

| Class | Description |
| ------ | ------ |
| [CliError](classes/CliError.md) | An error whose message is meant for the operator; exit code 2 means "bad usage or config". |
| [ModuleRegistry](classes/ModuleRegistry.md) | Lightweight registry holding active `TttModule` instances and their capability hooks. Never imports `@ttt/tmux` or `@ttt/harnesses`. |
| [OperationError](classes/OperationError.md) | - |
| [SavedRecordError](classes/SavedRecordError.md) | - |

## Interfaces

| Interface | Description |
| ------ | ------ |
| [BindingProvider](interfaces/BindingProvider.md) | Unified binding capability implemented by `@ttt/harnesses` (priority 1) and `@ttt/tmux` (priority 2). |
| [BindingRef](interfaces/BindingRef.md) | Domain-pure summary of a binding replaced during join or released during leave. |
| [CallerEnv](interfaces/CallerEnv.md) | Caller-local process environment; never read from disk and never returned by daemon control. |
| [ClientTransport](interfaces/ClientTransport.md) | Low-level framed transport shared by local Unix socket and remote WebSocket clients. |
| [CommandContext](interfaces/CommandContext.md) | Shared execution context passed to module-owned CLI commands. |
| [DaemonClient](interfaces/DaemonClient.md) | High-level daemon client contract implemented by `@ttt/daemon-client`. |
| [DaemonSubscriberContext](interfaces/DaemonSubscriberContext.md) | - |
| [DeliveryHandlerContext](interfaces/DeliveryHandlerContext.md) | Callbacks supplied by the daemon scheduler to a module's delivery handler. |
| [HarnessSettings](interfaces/HarnessSettings.md) | - |
| [ModuleHost](interfaces/ModuleHost.md) | Registration host passed into `TttModule.register` by the daemon or CLI composition root. |
| [RecordsClient](interfaces/RecordsClient.md) | Saved-records client exposed on `CommandContext` so modules never import daemon or board directly. |
| [RemoteSettings](interfaces/RemoteSettings.md) | Optional remote WebSocket transport configuration (disabled by default). |
| [RemoteTlsSettings](interfaces/RemoteTlsSettings.md) | - |
| [ResolvedCaller](interfaces/ResolvedCaller.md) | Identity resolved by a module's `callerResolver` hook (e.g. tmux pane or native chat). |
| [ResolvedHarness](interfaces/ResolvedHarness.md) | - |
| [RuntimeSettings](interfaces/RuntimeSettings.md) | Daemon-owned runtime settings loaded once at startup from `config.jsonc` or `config.json`. |
| [SavedContent](interfaces/SavedContent.md) | - |
| [SavedLayout](interfaces/SavedLayout.md) | - |
| [SavedLayoutInput](interfaces/SavedLayoutInput.md) | - |
| [SavedSessionRecord](interfaces/SavedSessionRecord.md) | - |
| [SeatDescriptor](interfaces/SeatDescriptor.md) | Raw stored seat descriptor passed to module seat probes; each module parses its own format. |
| [SerializedHarness](interfaces/SerializedHarness.md) | - |
| [SerializedPattern](interfaces/SerializedPattern.md) | - |
| [SessionBindingRef](interfaces/SessionBindingRef.md) | Domain-pure summary of a binding associated with a session (e.g. during session rename). |
| [SessionRecord](interfaces/SessionRecord.md) | What `ttt session create --tmux` or `ttt tmux restore` wrote for a session; read back by `doctor` and as `save` defaults. |
| [SetupPaths](interfaces/SetupPaths.md) | Installer targets for `ttt setup`. Passed into setup handlers so they never read `process.env`. |
| [SkillInstall](interfaces/SkillInstall.md) | - |
| [SnapshotRef](interfaces/SnapshotRef.md) | Daemon instance and config revision snapshot pinned for one CLI invocation. |
| [SubscribeFilter](interfaces/SubscribeFilter.md) | - |
| [TmuxBindingEvidence](interfaces/TmuxBindingEvidence.md) | Exact evidence for one verified tmux seat; shared so tmux/daemon/harnesses never cross-import. |
| [TmuxConfig](interfaces/TmuxConfig.md) | Raw `tmux` section in `config.jsonc` / `config.json` before `"auto"` is resolved against `PATH`. |
| [TmuxTimingOptions](interfaces/TmuxTimingOptions.md) | - |
| [TttModule](interfaces/TttModule.md) | Pluggable feature module contract (`@ttt/board`, `@ttt/engine`, `@ttt/tmux`, `@ttt/harnesses`, `@ttt/daemon`). Combines EventBus pub/sub registration with the simplified capability hooks: `bindingProviders`, `callerResolvers`, `configParsers` (plus `commands` on `CliModule` in `@ttt/cli-kit`). |

## Type Aliases

| Type Alias | Description |
| ------ | ------ |
| [ActorRef](type-aliases/ActorRef.md) | - |
| [ApplicationState](type-aliases/ApplicationState.md) | - |
| [AuditV1](type-aliases/AuditV1.md) | - |
| [BindingNotice](type-aliases/BindingNotice.md) | - |
| [BodyReferenceV1](type-aliases/BodyReferenceV1.md) | - |
| [BodySink](type-aliases/BodySink.md) | Receives each validated body slice of a streamed result, in order. |
| [BodyV1](type-aliases/BodyV1.md) | - |
| [BroadcastAudience](type-aliases/BroadcastAudience.md) | - |
| [BulkCursorV1](type-aliases/BulkCursorV1.md) | - |
| [CallerMode](type-aliases/CallerMode.md) | - |
| [CallerResolver](type-aliases/CallerResolver.md) | - |
| [CancelSelectionKind](type-aliases/CancelSelectionKind.md) | - |
| [ChatKind](type-aliases/ChatKind.md) | - |
| [CliEvent](type-aliases/CliEvent.md) | - |
| [CliEventEnvelope](type-aliases/CliEventEnvelope.md) | - |
| [CliEventMap](type-aliases/CliEventMap.md) | Events emitted on the CLI's in-process bus and awaited on `flush()` before process exit. Every payload is domain-pure (zero `paneId`, `panes`, `windowName`, `tmux`, or harness fields). |
| [CliEventName](type-aliases/CliEventName.md) | - |
| [ConfigResponse](type-aliases/ConfigResponse.md) | - |
| [ConfigSectionParser](type-aliases/ConfigSectionParser.md) | Parses one top-level settings section (e.g. `"tmux"`, `"harnesses"`). MUST return strictly JSON-serializable data so `op: "config"` can serialize it without loss. |
| [ControlCode](type-aliases/ControlCode.md) | - |
| [ControlOp](type-aliases/ControlOp.md) | - |
| [ControlRequest](type-aliases/ControlRequest.md) | - |
| [ControlResponse](type-aliases/ControlResponse.md) | - |
| [DaemonEvent](type-aliases/DaemonEvent.md) | - |
| [DaemonEventEnvelope](type-aliases/DaemonEventEnvelope.md) | - |
| [DaemonEventMap](type-aliases/DaemonEventMap.md) | Events emitted on the daemon's in-process bus and published over the daemon `subscribe` stream. Every payload is domain-pure and strictly JSON-serializable (no secrets, routes, or tmux/pane leaks). |
| [DaemonEventName](type-aliases/DaemonEventName.md) | - |
| [DaemonState](type-aliases/DaemonState.md) | - |
| [DeliveryAttempt](type-aliases/DeliveryAttempt.md) | - |
| [DeliveryChannel](type-aliases/DeliveryChannel.md) | - |
| [DeliveryJob](type-aliases/DeliveryJob.md) | - |
| [DeliveryMode](type-aliases/DeliveryMode.md) | - |
| [DeliveryResult](type-aliases/DeliveryResult.md) | - |
| [DeliveryWake](type-aliases/DeliveryWake.md) | - |
| [DirectoryBindingV1](type-aliases/DirectoryBindingV1.md) | - |
| [DirectoryDataV1](type-aliases/DirectoryDataV1.md) | - |
| [DirectorySessionV1](type-aliases/DirectorySessionV1.md) | - |
| [DirectoryTeammateV1](type-aliases/DirectoryTeammateV1.md) | - |
| [HarnessName](type-aliases/HarnessName.md) | - |
| [IdentityViewV1](type-aliases/IdentityViewV1.md) | - |
| [MessageHeaderV1](type-aliases/MessageHeaderV1.md) | - |
| [MessageKind](type-aliases/MessageKind.md) | - |
| [MessageOptionsV1](type-aliases/MessageOptionsV1.md) | - |
| [MessagePriority](type-aliases/MessagePriority.md) | - |
| [MessageViewV1](type-aliases/MessageViewV1.md) | - |
| [NoticesData](type-aliases/NoticesData.md) | - |
| [NoticesInput](type-aliases/NoticesInput.md) | - |
| [ObservedDataV1](type-aliases/ObservedDataV1.md) | - |
| [ObservedResultV1](type-aliases/ObservedResultV1.md) | - |
| [OperationCode](type-aliases/OperationCode.md) | - |
| [OperationReply](type-aliases/OperationReply.md) | - |
| [PageKeyV1](type-aliases/PageKeyV1.md) | - |
| [PeekItemV1](type-aliases/PeekItemV1.md) | - |
| [QueryInputV1](type-aliases/QueryInputV1.md) | - |
| [QueryOp](type-aliases/QueryOp.md) | - |
| [QueryV1](type-aliases/QueryV1.md) | - |
| [QuietWindow](type-aliases/QuietWindow.md) | - |
| [ReceiptState](type-aliases/ReceiptState.md) | - |
| [ReceiptViewV1](type-aliases/ReceiptViewV1.md) | - |
| [RecheckedAttempt](type-aliases/RecheckedAttempt.md) | - |
| [RecordsOp](type-aliases/RecordsOp.md) | - |
| [RecordsRequestV1](type-aliases/RecordsRequestV1.md) | - |
| [RegistrationClaimV1](type-aliases/RegistrationClaimV1.md) | A first-call registration intent: requested names plus the exact evidence that selected this seat. |
| [RegistrationV1](type-aliases/RegistrationV1.md) | Optional registration intent on a normal request; input actor/targets then carry placeholders. |
| [ReplyAudience](type-aliases/ReplyAudience.md) | - |
| [RequestInputV1](type-aliases/RequestInputV1.md) | - |
| [RequestOp](type-aliases/RequestOp.md) | - |
| [RequestV1](type-aliases/RequestV1.md) | - |
| [ResolvedRefsV1](type-aliases/ResolvedRefsV1.md) | The concrete identities a claim resolved to; the client uses them to validate the result. |
| [ResultDataV1](type-aliases/ResultDataV1.md) | - |
| [ResultLookup](type-aliases/ResultLookup.md) | - |
| [RetainedResultV1](type-aliases/RetainedResultV1.md) | - |
| [RuntimeBindingKind](type-aliases/RuntimeBindingKind.md) | Runtime binding: one immutable row per verified live seat, beside the durable teammate. A tmux descriptor is canonical seat JSON; a native harness descriptor is that harness's plain session ID. |
| [SavedRecordErrorCode](type-aliases/SavedRecordErrorCode.md) | A saved-record write or read failure. It names the record and the reason, never a partial result. |
| [SeatKind](type-aliases/SeatKind.md) | - |
| [SendWaitV1](type-aliases/SendWaitV1.md) | Send-with-wait intent: the thread wait opens in the send transaction. |
| [SerializedRuntimeSettings](type-aliases/SerializedRuntimeSettings.md) | - |
| [SessionViewV1](type-aliases/SessionViewV1.md) | - |
| [Settings](type-aliases/Settings.md) | - |
| [SkillState](type-aliases/SkillState.md) | - |
| [StatusItemV1](type-aliases/StatusItemV1.md) | - |
| [StatusResponse](type-aliases/StatusResponse.md) | - |
| [ThreadAction](type-aliases/ThreadAction.md) | - |
| [ThreadChoiceV1](type-aliases/ThreadChoiceV1.md) | - |
| [ThreadFilterState](type-aliases/ThreadFilterState.md) | Thread list filters; `stale` means an open thread whose latest message is older than the setting. |
| [ThreadListItemV1](type-aliases/ThreadListItemV1.md) | - |
| [ThreadNotice](type-aliases/ThreadNotice.md) | - |
| [ThreadsDataV1](type-aliases/ThreadsDataV1.md) | - |
| [ThreadState](type-aliases/ThreadState.md) | - |
| [ThreadSummaryV1](type-aliases/ThreadSummaryV1.md) | - |
| [TmuxEnabledMode](type-aliases/TmuxEnabledMode.md) | Config mode for the optional `@ttt/tmux` module (`"auto"` when absent). |
| [TmuxEvidenceV1](type-aliases/TmuxEvidenceV1.md) | - |
| [TmuxPaneEvidenceV1](type-aliases/TmuxPaneEvidenceV1.md) | - |
| [TmuxServerEvidenceV1](type-aliases/TmuxServerEvidenceV1.md) | Exact tmux evidence for one verified seat. Server generation scopes the session and pane. |
| [TmuxSessionEvidenceV1](type-aliases/TmuxSessionEvidenceV1.md) | - |
| [TransportCode](type-aliases/TransportCode.md) | - |
| [TransportKind](type-aliases/TransportKind.md) | - |
| [TttEventMap](type-aliases/TttEventMap.md) | - |
| [UnavailableCode](type-aliases/UnavailableCode.md) | - |
| [WaitDeadlineV1](type-aliases/WaitDeadlineV1.md) | A wait deadline: same-boot uptime decides; after a reboot the wall deadline decides. |
| [WaitOutcome](type-aliases/WaitOutcome.md) | - |
| [WaitPolicyV1](type-aliases/WaitPolicyV1.md) | Read-wait idle policy, resolved by the caller's config and frozen in the opening request. |
| [WaitViewV1](type-aliases/WaitViewV1.md) | - |
| [WorkerRole](type-aliases/WorkerRole.md) | - |

## Variables

| Variable | Description |
| ------ | ------ |
| [BODY\_LIMIT](variables/BODY_LIMIT.md) | - |
| [BroadcastAudience](variables/BroadcastAudience.md) | - |
| [BULK\_LIMIT](variables/BULK_LIMIT.md) | - |
| [CallerMode](variables/CallerMode.md) | - |
| [CancelSelectionKind](variables/CancelSelectionKind.md) | - |
| [CHAT\_ENV](variables/CHAT_ENV.md) | The tool environment each native harness gives the commands its agent runs. |
| [CHAT\_KINDS](variables/CHAT_KINDS.md) | Every chat binding kind: the harness chats plus a plain shell's `TTT_CHAT` (DEC-146). |
| [CHUNK\_LIMIT](variables/CHUNK_LIMIT.md) | - |
| [CliEvent](variables/CliEvent.md) | - |
| [CONFIG\_FILES](variables/CONFIG_FILES.md) | Highest priority first. Old `settings.json(c)` is migration input only, never read at runtime. |
| [ControlCode](variables/ControlCode.md) | - |
| [ControlOp](variables/ControlOp.md) | - |
| [DaemonEvent](variables/DaemonEvent.md) | - |
| [DaemonState](variables/DaemonState.md) | - |
| [DELIVERY\_RECIPIENT\_LIMIT](variables/DELIVERY_RECIPIENT_LIMIT.md) | - |
| [DeliveryChannel](variables/DeliveryChannel.md) | - |
| [DeliveryMode](variables/DeliveryMode.md) | - |
| [FRAME\_UUID](variables/FRAME_UUID.md) | - |
| [HarnessName](variables/HarnessName.md) | - |
| [MessageKind](variables/MessageKind.md) | - |
| [MessagePriority](variables/MessagePriority.md) | - |
| [NAME\_RE](variables/NAME_RE.md) | Window, agent, and session names double as directory names, so keep them to a safe charset. |
| [NATIVE\_HARNESSES](variables/NATIVE_HARNESSES.md) | Harnesses whose own chat session ID can bind a teammate outside tmux. |
| [OperationCode](variables/OperationCode.md) | - |
| [OWNER](variables/OWNER.md) | `ttt send owner` notifies the human; no session or teammate may take the name (any case). |
| [QueryOp](variables/QueryOp.md) | - |
| [ReceiptState](variables/ReceiptState.md) | - |
| [RecordsOp](variables/RecordsOp.md) | - |
| [ReplyAudience](variables/ReplyAudience.md) | - |
| [REQUEST\_LIMIT](variables/REQUEST_LIMIT.md) | - |
| [RequestOp](variables/RequestOp.md) | - |
| [RESULT\_LIMIT](variables/RESULT_LIMIT.md) | - |
| [RuntimeBindingKind](variables/RuntimeBindingKind.md) | Runtime binding: one immutable row per verified live seat, beside the durable teammate. A tmux descriptor is canonical seat JSON; a native harness descriptor is that harness's plain session ID. |
| [SavedRecordErrorCode](variables/SavedRecordErrorCode.md) | A saved-record write or read failure. It names the record and the reason, never a partial result. |
| [SeatKind](variables/SeatKind.md) | - |
| [SHORT\_ID\_RE](variables/SHORT_ID_RE.md) | A short thread (`T20261217-4`) or message (`T20261217-4.3`) ID. |
| [SkillState](variables/SkillState.md) | - |
| [ThreadAction](variables/ThreadAction.md) | - |
| [ThreadFilterState](variables/ThreadFilterState.md) | Thread list filters; `stale` means an open thread whose latest message is older than the setting. |
| [ThreadState](variables/ThreadState.md) | - |
| [TransportCode](variables/TransportCode.md) | - |
| [TransportKind](variables/TransportKind.md) | - |
| [TTT\_VERSION](variables/TTT_VERSION.md) | - |
| [UnavailableCode](variables/UnavailableCode.md) | - |
| [UUID\_RE](variables/UUID_RE.md) | A canonical lowercase UUID (any version): store incarnations and request IDs. |
| [WAIT\_RAMP\_STEP\_S](variables/WAIT_RAMP_STEP_S.md) | How many seconds longer each consecutive empty `read --wait` lasts, up to `wait.maxSeconds`. |
| [WaitOutcome](variables/WaitOutcome.md) | - |
| [WorkerRole](variables/WorkerRole.md) | - |

## Functions

| Function | Description |
| ------ | ------ |
| [apiSocketPath](functions/apiSocketPath.md) | Application API Unix socket path inside a TTT home. |
| [assertName](functions/assertName.md) | - |
| [assertNewName](functions/assertNewName.md) | A name a join, rename or session create gives: `assertName` plus the reserved `owner`. Existing rows keep theirs. |
| [canonicalJson](functions/canonicalJson.md) | Encode validated JSON values without invoking user-defined toJSON or changing array order. |
| [checkName](functions/checkName.md) | Runs a board name check: a refusal becomes a usage error, or a config error naming FILE (exit 2 both). |
| [controlSocketPath](functions/controlSocketPath.md) | Control Unix socket path inside a TTT home. |
| [defaultHome](functions/defaultHome.md) | Default TTT home directory when `TTT_HOME` is unset. |
| [errorMessage](functions/errorMessage.md) | The text of any thrown value. |
| [findBinary](functions/findBinary.md) | The first word of `bin` resolved like a shell would: absolute/path as is, else each PATH entry (no subprocess). |
| [isErrno](functions/isErrno.md) | - |
| [makeMessageId](functions/makeMessageId.md) | `ttt-YYYYMMDD-HHMMSS-hex8`: sortable, and the day shard is recoverable from the id itself. |
| [outsideMarker](functions/outsideMarker.md) | Empty file: this chat is outside ttt; its hooks stay silent with no daemon call until a join or a chat start. |
| [ownerLockPath](functions/ownerLockPath.md) | Separate SQLite lifetime ownership lock database inside a TTT home. |
| [parseSessionRecordText](functions/parseSessionRecordText.md) | - |
| [pickSession](functions/pickSession.md) | R1 session order: the argument, else the `TMUX_PANE` session, else the joined chat's, else the project. A chat joined in one session whose pane sits in another is refused without the argument. |
| [projectSession](functions/projectSession.md) | The project session for a folder: the main checkout's folder name (worktrees share it), else the folder's own. Characters outside `[A-Za-z0-9_-]` become `-`; `/`, `$HOME` or a name with no letter or digit gives `dir-` and 8 hex of the path's sha256, so every folder has a stable name. ponytail: a subfolder outside git names its own session; walk up to a marker file if that splits teams. |
| [recoveryDir](functions/recoveryDir.md) | Recovery directory inside a TTT home. |
| [serializeSessionRecord](functions/serializeSessionRecord.md) | - |
| [sessionRecordData](functions/sessionRecordData.md) | - |
| [skillInstalls](functions/skillInstalls.md) | Read-only: where a `ttt` skill is installed and which version it carries. Never writes. |
| [storePath](functions/storePath.md) | SQLite store file inside a TTT home. |
| [usageError](functions/usageError.md) | - |
| [wakePath](functions/wakePath.md) | A file in the home's `wake` folder (the folder itself with no name): triggers, route, idle and title markers. |
