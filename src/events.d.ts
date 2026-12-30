// Socket.IO event maps for the default (ShowTrak client agent) namespace.
// These can be used to strongly type `socket.io` Server/Socket generics on the
// server and the client SDK.

import type {
  ApplicationControlRequest,
  ApplicationControlResult,
  HeartbeatPayload,
  SystemInfoPayload,
  USBDevice,
  ClientDisplay,
  NetworkInterface,
  RunningApplicationsSnapshot,
  ServiceControlRequest,
  ServiceControlResult,
  ServiceDelta,
  ServicesSnapshot,
  NetworkInterfaceDelta,
  DisplayDelta,
  ApplicationDelta,
  ServerCapabilities,
  AudioDevicesSnapshot,
  AudioLevelRequest,
  AudioLevelResult,
  PowerStatusSnapshot,
  StorageSnapshot,
  TemperaturesSnapshot,
  AdoptPayload,
  SecureTransportOffer,
} from './telemetry';
import type { AdoptionHeartbeatPayload, UnadoptPayload, IdentifyPayload } from './adoption';
import type { IntegratedAction, IntegratedState } from './integrated';
import type {
  ExecutionRequestID,
  LaunchConfigPayload,
  LaunchScriptFailedPayload,
  ScriptOutputChunk,
  UpdateSoftwareFromLANPayload,
} from './execution';
import type { VariableEnvironment, VariablePayload } from './variables';
import type { ScriptCatalogWireEntry, ScriptExecutionResult } from './scripts';
import type {
  TerminalAvailability,
  TerminalExitInfo,
  TerminalOpenRequest,
  TerminalOpenResult,
  TerminalSessionID,
} from './terminal';
import type { ElevationAvailability, ExecuteScriptOptions } from './elevation';
import type {
  RemoteDesktopAvailability,
  RemoteDesktopExitInfo,
  RemoteDesktopOpenRequest,
  RemoteDesktopOpenResult,
  RemoteDesktopSessionID,
  RemoteDesktopStillRequest,
  RemoteDesktopStillResult,
} from './remote-desktop';
import type {
  FileJobID,
  FileJobProgress,
  FileJobRequest,
  FileJobStartResult,
  FileReply,
  FileRequest,
} from './file-browser';
import type {
  FileTransferAvailability,
  FileTransferID,
  FileTransferStartRequest,
  FileTransferStartResult,
} from './file-transfer';

/** Events emitted by the client and handled by the server. */
export interface ClientToServerEvents {
  AdoptionHeartbeat: (data: AdoptionHeartbeatPayload) => void;
  /**
   * Fetch the server's script catalog, to deploy (`UpdateScripts`), to run on
   * launch, and to list in the tray. Typed as what ANY supported server sends,
   * because a client is still adopted by servers older than itself: entries
   * from Server 3.0.0 - 3.2.x carry a single `Path` and no `Platforms`, and
   * fields were added release by release (see ScriptCatalogWireEntry). The
   * current server sends ScriptCatalogEntry, which is assignable to it.
   */
  GetScripts: (callback: (scripts: ScriptCatalogWireEntry[]) => void) => void;
  GetLaunchConfig: (callback: (config: LaunchConfigPayload) => void) => void;
  /**
   * Fetch this client's resolved show variables. Requested once per connection,
   * before the run-on-launch sequence hands off, so a launch script sees the
   * same values a server-dispatched one would.
   *
   * A server that predates variables has no handler and never acks, which the
   * client treats as "no variables", the same absence-is-the-answer pattern
   * `GetServerCapabilities` uses.
   */
  GetVariables: (callback: (payload: VariablePayload) => void) => void;
  RegisterActions: (actions: IntegratedAction[]) => void;
  IntegratedEventResponse: (requestId: ExecutionRequestID, error: string | null) => void;
  /**
   * Optional progress line for an in-flight integrated event, shown in the
   * execution UI in place of the row's status text. Ignored once the event has
   * settled. Messages are capped at 255 characters.
   */
  IntegratedEventFeedback: (requestId: ExecutionRequestID, message: string) => void;
  SetIntegratedState: (state: IntegratedState | string, message?: string | null) => void;
  Heartbeat: (data: HeartbeatPayload) => void;
  SystemInfo: (data: SystemInfoPayload) => void;
  USBDeviceList: (devices: USBDevice[]) => void;
  USBDeviceConnected: (device: USBDevice) => void;
  USBDeviceDisconnected: (device: USBDevice) => void;
  DisplayList: (displays: ClientDisplay[]) => void;
  NetworkInterfaces: (interfaces: NetworkInterface[]) => void;
  RunningApplications: (snapshot: RunningApplicationsSnapshot) => void;
  /** Audio endpoints. A full snapshot on every change, plus a keepalive. */
  AudioDevices: (snapshot: AudioDevicesSnapshot) => void;
  /**
   * Battery, mains power and sleep/resume. A full snapshot on every change
   * (including the moment the machine suspends or wakes), plus a keepalive.
   */
  PowerStatus: (snapshot: PowerStatusSnapshot) => void;
  /** Temperature sensors and thermal pressure. A full snapshot on change, plus a keepalive. */
  Temperatures: (snapshot: TemperaturesSnapshot) => void;
  /**
   * Mounted volumes: capacity, free space, read-only and drive health. A full
   * snapshot on change (including free space moving by a meaningful step), plus
   * a keepalive.
   */
  StorageVolumes: (snapshot: StorageSnapshot) => void;
  /**
   * Every background service. Only sent to a server that advertises `Services`:
   * on connect, then on a slow resync.
   */
  Services: (snapshot: ServicesSnapshot) => void;
  /** What changed among the services since the last report, or a keepalive. */
  ServiceDelta: (delta: ServiceDelta) => void;
  /**
   * Ask what the server understands. A server that predates this event never
   * invokes the callback, which is how the client detects an older server and
   * stays on full-list reporting.
   */
  GetServerCapabilities: (callback: (capabilities: ServerCapabilities) => void) => void;
  /**
   * Incremental telemetry. Only emitted once the server has advertised
   * `Deltas`; the full-list events above stay authoritative and continue on
   * connect and on the periodic resync.
   */
  NetworkInterfaceDelta: (delta: NetworkInterfaceDelta) => void;
  DisplayDelta: (delta: DisplayDelta) => void;
  ApplicationDelta: (delta: ApplicationDelta) => void;
  IdentifyStopped: () => void;
  /**
   * How a task the server dispatched ended. `error` is null on success; never
   * an empty string, which the server would read as success. `result` is set
   * only for `ExecuteScript` (see ScriptExecutionResult) and is ignored by the
   * server.
   */
  ScriptExecutionResponse: (
    requestId: ExecutionRequestID,
    error: string | null,
    result?: ScriptExecutionResult
  ) => void;
  ScriptExecutionProgress: (
    requestId: ExecutionRequestID,
    progress: number,
    statusText: string
  ) => void;
  /**
   * The client's run-on-launch script could not be started. Nobody asked for
   * that run from the server, so this is how the operator hears of it: nothing
   * is shown on the client, whose screen may be in front of an audience. A
   * server that predates the event ignores it.
   */
  LaunchScriptFailed: (data: LaunchScriptFailedPayload) => void;
  /**
   * Console output of a running script, batched. Only sent to a server that
   * advertises `ExecutionOutput`; `truncated` is true on the batch after which
   * the client stops sending (its per-run cap was reached).
   */
  ScriptExecutionOutput: (
    requestId: ExecutionRequestID,
    chunks: ScriptOutputChunk[],
    truncated?: boolean
  ) => void;
  /**
   * Sent on a plain connection just before the client closes it to reconnect
   * over TLS, so the server does not report the moment in between as the
   * client going offline. Also sent before going back to plain HTTP when the
   * server switches encryption off. Only sent to a server that offered
   * `Secure`; the server acknowledges it so the client knows it arrived.
   */
  SecureHandoff: (callback?: () => void) => void;
  /**
   * Whether this client can open a Live Terminal, and with which shells. Only
   * sent to a server that advertises `Terminal`: on connect, and again whenever
   * the answer changes. A client that predates the feature never sends it.
   */
  TerminalAvailability: (availability: TerminalAvailability) => void;
  /**
   * Output of a terminal session, batched over a few milliseconds. The client
   * stops reading from the shell when too much is unacknowledged (see
   * `TerminalAck`), so a runaway command cannot crowd out telemetry.
   */
  TerminalOutput: (sessionId: TerminalSessionID, data: string) => void;
  /** A terminal session is over. Sent exactly once per opened session. */
  TerminalExit: (sessionId: TerminalSessionID, info: TerminalExitInfo) => void;
  /**
   * Whether this client can run things as administrator. Only sent to a server
   * that advertises `Elevation`: on connect, and again whenever the answer
   * changes. A client that predates the feature never sends it.
   */
  ElevationAvailability: (availability: ElevationAvailability) => void;
  /**
   * Whether this client's screen can be seen, and controlled. Only sent to a
   * server that advertises `RemoteDesktop`: on connect, and again whenever the
   * answer changes. A client that predates the feature never sends it.
   */
  RemoteDesktopAvailability: (availability: RemoteDesktopAvailability) => void;
  /**
   * A live session is over. Sent exactly once per session that was opened,
   * whatever its own stream connection managed to say.
   */
  RemoteDesktopExit: (sessionId: RemoteDesktopSessionID, info: RemoteDesktopExitInfo) => void;
  /**
   * Which file transfers this client takes part in. Only sent to a server that
   * advertises `FileTransfer`: on connect, and again whenever the answer changes.
   * A client that predates the feature never sends it.
   */
  FileTransferAvailability: (availability: FileTransferAvailability) => void;
  /** How far a job is (see ./file-browser), several times a second at most. */
  FileJobProgress: (progress: FileJobProgress) => void;
}

/** Events emitted by the server and handled by the client. */
export interface ServerToClientEvents {
  /** Older servers send no payload; older clients ignore it. */
  Adopt: (info?: AdoptPayload) => void;
  /**
   * The server's client-encryption setting changed. Carries what the
   * `GetServerCapabilities` reply would now say for this connection (null when
   * nothing is offered).
   */
  SecurePolicy: (offer: SecureTransportOffer | null) => void;
  Unadopt: (info: UnadoptPayload) => void;
  UpdateSoftware: (requestId: ExecutionRequestID) => void;
  UpdateSoftwareFromLAN: (
    requestId: ExecutionRequestID,
    payload: UpdateSoftwareFromLANPayload
  ) => void;
  DeleteScripts: (requestId: ExecutionRequestID) => void;
  UpdateScripts: (requestId: ExecutionRequestID) => void;
  /**
   * `variables` is resolved at dispatch time, not at enqueue time, so a script
   * that waited its turn behind another runs with the values that were current
   * when it actually started. It is optional purely for wire compatibility: an
   * older server omits it and the client falls back to its pushed cache.
   *
   * `options` (Server 3.38.0+) says how to run it: as administrator, or not.
   * Sent with every run. An older client ignores the argument, so a script set
   * to run as administrator is never sent to one: the run fails on the server
   * with the reason instead.
   */
  ExecuteScript: (
    requestId: ExecutionRequestID,
    scriptId: string,
    variables?: VariableEnvironment,
    options?: ExecuteScriptOptions
  ) => void;
  TriggerIntegratedEvent: (requestId: ExecutionRequestID, eventId: string) => void;
  /**
   * Re-push the client's resolved variables after any change to a definition or
   * to this client's overrides. Editing a *default* moves every client that has
   * not overridden it, so definition changes fan out to all connected clients
   * while an override change targets the one room.
   */
  SetVariables: (payload: VariablePayload) => void;
  Identify: (payload: IdentifyPayload) => void;
  /** Clears an active Identify overlay. Emitted by the server's IdentifyManager. */
  StopIdentify: () => void;
  /**
   * Change one audio endpoint's level and/or mute. The client applies it,
   * re-samples, reports the new snapshot, and only then acknowledges, so by the
   * time the server hears "done", the new level is already on its way.
   *
   * A client that predates audio monitoring has no handler and never acks; the
   * server times the request out and says so.
   */
  SetAudioLevel: (request: AudioLevelRequest, callback: (result: AudioLevelResult) => void) => void;
  /**
   * Start, stop or restart a service. Only sent to a client that reported
   * `Services` on this connection, for a service in that list. What needs
   * administrator rights is only asked over an encrypted connection, of a client
   * that says it has them (`ElevationAvailability`); the client checks both
   * again. It acknowledges once the service is there, or with why it is not;
   * the new state arrives as a `ServiceDelta`.
   */
  ControlService: (
    request: ServiceControlRequest,
    callback: (result: ServiceControlResult) => void
  ) => void;
  /**
   * Start, stop, force stop or restart an application. Only sent to a client whose
   * `RunningApplicationsCapabilities.Control` is true. The client uses its
   * administrator rights only where the application needs them, and only for a
   * request over an encrypted connection. It acknowledges once the application is
   * running or gone, or with why it is not: an application gets 10 seconds to
   * close.
   */
  ControlApplication: (
    request: ApplicationControlRequest,
    callback: (result: ApplicationControlResult) => void
  ) => void;
  /**
   * Start a shell. Only sent to a client that reported `TerminalAvailability`
   * with `Available: true`. The client acknowledges with the shell it started,
   * or why it could not.
   */
  TerminalOpen: (
    request: TerminalOpenRequest,
    callback: (result: TerminalOpenResult) => void
  ) => void;
  /** Keystrokes (or pasted text) for a session. */
  TerminalInput: (sessionId: TerminalSessionID, data: string) => void;
  TerminalResize: (sessionId: TerminalSessionID, cols: number, rows: number) => void;
  /**
   * The operator's terminal has drawn `chars` more characters of this
   * session's output. The client reads from the shell again once enough has
   * been acknowledged.
   */
  TerminalAck: (sessionId: TerminalSessionID, chars: number) => void;
  /** End a session. The client kills the shell and answers with `TerminalExit`. */
  TerminalClose: (sessionId: TerminalSessionID) => void;
  /**
   * Start a live session. Only sent to a client that reported
   * `RemoteDesktopAvailability` with `Available: true`. The client answers as soon
   * as it knows whether it will try; its picture source then connects by itself
   * with the token (docs/remote-desktop.md).
   */
  RemoteDesktopOpen: (
    request: RemoteDesktopOpenRequest,
    callback: (result: RemoteDesktopOpenResult) => void
  ) => void;
  /** End a live session. The client answers with `RemoteDesktopExit`. */
  RemoteDesktopClose: (sessionId: RemoteDesktopSessionID) => void;
  /** One small picture of one monitor, for a tile. */
  RemoteDesktopStill: (
    request: RemoteDesktopStillRequest,
    callback: (result: RemoteDesktopStillResult) => void
  ) => void;
  /**
   * Take part in a file transfer, or go on with one whose connection was lost. Only
   * sent to a client that offered its purpose and direction. The client answers, and
   * then connects by itself with the token (docs/file-transfer.md).
   */
  FileTransferStart: (
    request: FileTransferStartRequest,
    callback: (result: FileTransferStartResult) => void
  ) => void;
  /** Stop a transfer, and remove what arrived of it. */
  FileTransferCancel: (transferId: FileTransferID) => void;
  /**
   * Look at the files of the client, or do something small with one (Client 3.32.1+).
   * Only sent to a client that said `Browse` in its `FileTransferAvailability`.
   */
  FileRequest: (request: FileRequest, callback: (reply: FileReply) => void) => void;
  /** Copy, move or delete on the client. `FileJobProgress` follows. */
  FileJobStart: (request: FileJobRequest, callback: (result: FileJobStartResult) => void) => void;
  FileJobCancel: (jobId: FileJobID) => void;
}
