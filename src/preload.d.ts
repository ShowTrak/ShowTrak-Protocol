// Typed contract for the Electron preload bridge (`window.API`).
//
// This is the single source of truth for the renderer <-> main IPC surface.
// It is implemented by `src/bridge_main.ts` (the sandboxed preload) and consumed
// by the desktop renderer (`src/UI`) via the `Window.API` global augmentation.
//
// The set of channels here MUST stay in lock-step with:
//   - src/Modules/IPCRegistry/channels.ts (INVOKE + SUBSCRIBE arrays)
//   - the inlined allowlist Sets in src/bridge_main.ts
// (test/ipc-channel-registry.test.js guards that drift.)
//
// Return types are concrete where the shape is well-established and `unknown`
// where the payload is opaque/dynamic; the latter are tightened as the renderer
// files are migrated and their real usage is known.

import type {
  AppMode,
  AppUpdateStatus,
  ResultTuple,
  ServerIdentityExportResult,
  ServerIdentityFileInfo,
  ServerIdentityImportResult,
  ServerIdentityState,
  ShowFileOpenOutcome,
  ShowFileUpgrade,
  Unsubscribe,
} from './app';
import type { ExecutionOutputView } from './execution';
import type { ScriptCatalogEntry, ScriptWhitelistScope } from './scripts';
import type { PendingAdoptionView } from './sdk';
import type {
  ApplicationControlRequest,
  ApplicationControlResult,
  AudioLevelRequest,
  ServiceControlRequest,
  ServiceScope,
  USBDevice,
} from './telemetry';
import type {
  TerminalExitPush,
  TerminalOutputPush,
  TerminalSessionID,
  TerminalSessionView,
} from './terminal';
import type {
  RemoteDesktopAttention,
  RemoteDesktopEventPush,
  RemoteDesktopExitPush,
  RemoteDesktopFramePush,
  RemoteDesktopInputEvent,
  RemoteDesktopOpenOptions,
  RemoteDesktopQuality,
  RemoteDesktopSessionID,
  RemoteDesktopSessionView,
  RemoteDesktopStillPush,
  RemoteDesktopTakenOver,
  RemoteDesktopWallRequest,
} from './remote-desktop';
import type {
  FileConflicts,
  FileJobID,
  FileJobView,
  FileCarryWish,
  FileJobWish,
  FileReply,
  FileRequest,
} from './file-browser';
import type {
  FileTransferID,
  FileTransferPurpose,
  FileTransferView,
  FileTransferWhenDone,
} from './file-transfer';
import type { ClientVariableView, VariableView } from './variables';
import type {
  AlertActionType,
  AlertRuleView,
  AlertTriggerType,
  AlertTriggeredEvent,
  AppConfig,
  AudioAssetData,
  AudioAssetInspection,
  AudioAssetView,
  AuditLogEntry,
  AuditLogPage,
  AuditLogQuery,
  ClientApplicationHistorySeries,
  ClientAudioHistorySeries,
  ClientPatch,
  ClientNetworkHistorySeries,
  ClientServiceHistorySeries,
  ClientServiceView,
  ClientStorageHistorySeries,
  ClientDisplayHistorySeries,
  ClientUSBHistorySeries,
  ClientView,
  ClientSystemCheckKey,
  ClientVitalsHistory,
  ClientSystemCheckHistorySeries,
  DebugTrafficEntry,
  LogConsoleEntry,
  LogConsoleSnapshot,
  MonitorLiveLevelsSnapshot,
  MonitorTileLevelsSnapshot,
  MonitorLiveLevelChange,
  MonitorLiveLevelResult,
  DummyClientDefaults,
  DummyClientView,
  FogHostView,
  FogStatusView,
  FogTaskTypeView,
  FogTaskView,
  FreeKioskCameraInfo,
  FreeKioskCaptureResult,
  FreeKioskCommandDef,
  FreeKioskCommandSummary,
  FreeKioskMetricCatalog,
  FreeKioskMetricSeries,
  FreeKioskTerminalDefaults,
  FreeKioskTerminalEditorView,
  FreeKioskTerminalView,
  GroupView,
  HistorySample,
  MonitoringActionFavouriteView,
  MonitoringActionSummary,
  MonitoringCheckDebug,
  MonitoringMethodView,
  MonitoringTargetView,
  NetworkScanEvent,
  OSCBulkActionType,
  OSCRoute,
  ScriptEditable,
  ScriptExecutionView,
  ScriptManagerEntry,
  SettingGroupView,
  SettingView,
  ShowTrakAlert,
  StatusHistoryOverview,
  TagDisplayMode,
  TagScope,
  TagView,
  UpdateDeployResult,
  UpdateDownloadProgress,
  UpdateDownloadResult,
  UpdateManagerStatus,
  UpdateReleaseOption,
  WebUIAddresses,
  RemoteDeviceView,
  RemotePairingCode,
} from './views';

/** Payload of `MarkClientAudioDeviceCritical`. Omitted options keep their current value. */
export interface CriticalAudioDevicePayload {
  EndpointID: string;
  RequireDefault?: boolean;
  RequireUnmuted?: boolean;
  /** 0-100, or null to leave that bound open. */
  MinVolume?: number | null;
  MaxVolume?: number | null;
  /** Guard the channel count / sample rate the endpoint has right now. */
  CheckChannels?: boolean;
  CheckSampleRate?: boolean;
}

/**
 * The conditions a USB mark request may set. Omitted options keep their current
 * value (or, on a first mark, the default: connected, plus no device error where
 * the client reports it). A `Check*` option guards the value the device has when
 * it is first ticked; false stops guarding it.
 */
export interface CriticalUSBConditionOptions {
  RequirePresent?: boolean;
  CheckLocation?: boolean;
  CheckFirmware?: boolean;
  RequireNoError?: boolean;
}

/** Payload of `MarkClientUSBDeviceCritical`. */
export interface CriticalUSBDevicePayload extends CriticalUSBConditionOptions {
  SerialNumber: string;
  ManufacturerName?: string;
  ProductName?: string;
}

/** Payload of `MarkClientUSBNameCritical` (and `RemoveClientUSBNameCritical`, which reads only the names). */
export interface CriticalUSBNamePayload extends CriticalUSBConditionOptions {
  ManufacturerName?: string;
  ProductName?: string;
}

/**
 * Payload of `MarkClientDisplayCritical`. Omitted options keep their current
 * value (or, on a first mark, the default: connected, resolution and refresh
 * rate). A `Check*` option guards the value the display has when it is first
 * ticked; false stops guarding it.
 */
export interface CriticalDisplayPayload {
  DisplayID: string;
  RequirePresent?: boolean;
  RequirePrimary?: boolean;
  CheckResolution?: boolean;
  CheckRefreshRate?: boolean;
  CheckScale?: boolean;
  CheckRotation?: boolean;
  CheckPosition?: boolean;
}

/**
 * Payload of `MarkClientSystemCheck`. Monitoring a check that is not yet
 * monitored with nothing but its `Key` ticks its usual conditions at their
 * default limits. Otherwise omitted fields keep their current value, and null
 * stops guarding that condition.
 */
export interface ClientSystemCheckPayload {
  Key: ClientSystemCheckKey;
  MaxPercent?: number | null;
  SustainSeconds?: number;
  MaxDays?: number | null;
  RequireMains?: boolean;
  MinBatteryPercent?: number | null;
  ChargingBelowPercent?: number | null;
  MaxCelsius?: number | null;
  MaxThermalState?: 'nominal' | 'fair' | 'serious' | null;
}

/**
 * Payload of `MarkClientNetworkInterfaceCritical`. Omitted options keep their
 * current value; null stops guarding that property.
 */
export interface CriticalNetworkInterfacePayload {
  Name: string;
  /** The family it is marked under; a first mark captures that family's address. */
  Family?: 'IPv4' | 'IPv6';
  RequirePresent?: boolean;
  Address?: string | null;
  /** Sent together: both set, or both null. */
  RangeStart?: string | null;
  RangeEnd?: string | null;
  Netmask?: string | null;
  Gateway?: string | null;
}

/**
 * Payload of `MarkClientStorageVolumeCritical`. Omitted options keep their
 * current value; null (or false) stops guarding that condition.
 */
export interface CriticalStorageVolumePayload {
  MountPoint: string;
  MinFreePercent?: number | null;
  MinFreeGB?: number | null;
  RequireWritable?: boolean;
  RequireHealthy?: boolean;
}

/** Payload of `MarkClientServiceCritical`. An omitted `Expected` keeps its value ('running' at first). */
export interface CriticalServicePayload {
  Name: string;
  Scope: ServiceScope;
  Expected?: 'running' | 'stopped';
}

/**
 * The preload API exposed on `window.API`.
 *
 * Grouped to mirror `src/bridge_main.ts`. `invoke`-backed methods return
 * `Promise<T>`; `subscribe`-backed methods register a callback and return an
 * {@link Unsubscribe} handle.
 */
export interface ShowTrakAPI {
  // ---- External links / meta --------------------------------------------
  OpenDiscordInviteLinkInBrowser(): Promise<unknown>;
  OpenShowTrakWebsiteInBrowser(): Promise<unknown>;
  OpenShowTrakGithubInBrowser(): Promise<unknown>;
  OpenNpmPackageInBrowser(PackageName: string): Promise<unknown>;
  /** Open an http(s) URL in the default browser. Non-http(s) URLs are ignored. */
  OpenExternalUrl(URL: string): Promise<unknown>;
  GetProjectDependencies(): Promise<ResultTuple<{ dependencies?: unknown[] }>>;
  GetLicense(): Promise<ResultTuple<{ license?: string }>>;
  GetConfig(): Promise<AppConfig>;
  GetWebUIAddresses(): Promise<WebUIAddresses>;
  OnNetworkInterfacesChanged(callback: (payload: unknown) => void): Unsubscribe;
  GetSettings(): Promise<SettingView[]>;

  // ---- ShowTrak Remote (desktop only) -----------------------------------
  // Absent from the web and remote channel allowlists on purpose: a phone must
  // not be able to enumerate (let alone revoke) the other phones paired to a
  // workspace. Revocation is a decision made at the desk.
  GetRemoteDevices(): Promise<ResultTuple<RemoteDeviceView[]>>;
  RevokeRemoteDevice(DeviceID: string): Promise<ResultTuple<string>>;
  RevokeAllRemoteDevices(): Promise<ResultTuple<boolean>>;
  IssueRemotePairingCode(): Promise<ResultTuple<RemotePairingCode>>;
  ClearRemotePairingCode(): Promise<ResultTuple<boolean>>;

  // ---- Adoption / updates -----------------------------------------------
  AdoptDevice(UUID: string): Promise<unknown>;
  CheckForUpdatesOnClient(UUID: string): Promise<unknown>;
  GetUpdateManagerStatus(): Promise<ResultTuple<UpdateManagerStatus>>;
  GetUpdateManagerReleases(): Promise<ResultTuple<UpdateReleaseOption[]>>;
  DownloadUpdateManagerRelease(Tag: string): Promise<ResultTuple<UpdateDownloadResult>>;
  // ConfirmPrerelease: the operator confirmed deploying a pre-release build;
  // without it the server refuses one.
  DeployUpdateManagerRelease(
    Tag: string,
    Targets: string[],
    ConfirmPrerelease?: boolean
  ): Promise<ResultTuple<UpdateDeployResult>>;
  OnUpdateManagerDownloadProgress(callback: (payload: UpdateDownloadProgress) => void): Unsubscribe;

  // ---- Lifecycle --------------------------------------------------------
  Loaded(): Promise<unknown>;
  Shutdown(Confirmed?: boolean): Promise<unknown>;

  // ---- Clients ----------------------------------------------------------
  // Returns the client object directly (or null); NOT a Result tuple.
  GetClient(UUID: string): Promise<ClientView | null>;
  GetClientHistory(UUID: string): Promise<HistorySample[]>;
  // Every row's overall-status history for the list view, in one read; plus
  // the monitored-item series of the clients and terminals named (expanded in
  // the list).
  GetStatusHistoryOverview(Expanded?: {
    Clients?: string[];
    Kiosks?: string[];
  }): Promise<StatusHistoryOverview>;
  GetClientApplicationHistory(UUID: string): Promise<ClientApplicationHistorySeries[]>;
  GetClientUSBHistory(UUID: string): Promise<ClientUSBHistorySeries[]>;
  GetClientDisplayHistory(UUID: string): Promise<ClientDisplayHistorySeries[]>;
  GetClientAudioHistory(UUID: string): Promise<ClientAudioHistorySeries[]>;
  GetClientNetworkHistory(UUID: string): Promise<ClientNetworkHistorySeries[]>;
  GetClientStorageHistory(UUID: string): Promise<ClientStorageHistorySeries[]>;
  GetClientServiceHistory(UUID: string): Promise<ClientServiceHistorySeries[]>;
  /** Every service of a client, monitored or not (see ServiceStatusView). Null when none were reported. */
  GetClientServices(UUID: string): Promise<ClientServiceView[] | null>;
  UpdateClient(UUID: string, Data: Record<string, unknown>): Promise<ResultTuple<unknown>>;
  MarkClientUSBDeviceCritical(
    UUID: string,
    Device: CriticalUSBDevicePayload
  ): Promise<ResultTuple<unknown>>;
  RemoveClientUSBDeviceCritical(UUID: string, SerialNumber: string): Promise<ResultTuple<unknown>>;
  MarkClientUSBNameCritical(
    UUID: string,
    Device: CriticalUSBNamePayload
  ): Promise<ResultTuple<unknown>>;
  RemoveClientUSBNameCritical(UUID: string, Device: unknown): Promise<ResultTuple<unknown>>;
  MarkClientApplicationCritical(UUID: string, Application: unknown): Promise<ResultTuple<unknown>>;
  RemoveClientApplicationCritical(
    UUID: string,
    ApplicationName: string
  ): Promise<ResultTuple<unknown>>;
  MarkClientDisplayCritical(
    UUID: string,
    Display: CriticalDisplayPayload
  ): Promise<ResultTuple<unknown>>;
  RemoveClientDisplayCritical(UUID: string, DisplayID: string): Promise<ResultTuple<unknown>>;
  /**
   * Mark an audio endpoint critical, or update the conditions it is guarded by.
   * Channels and sample rate are captured from the live endpoint when their
   * checks are on; an endpoint that is currently missing keeps its old baseline.
   */
  MarkClientAudioDeviceCritical(
    UUID: string,
    Device: CriticalAudioDevicePayload
  ): Promise<ResultTuple<unknown>>;
  RemoveClientAudioDeviceCritical(UUID: string, EndpointID: string): Promise<ResultTuple<unknown>>;
  /**
   * Mark a network interface critical, or update the conditions it is guarded
   * by. A first mark captures the interface's current address, mask and router.
   */
  MarkClientNetworkInterfaceCritical(
    UUID: string,
    Interface: CriticalNetworkInterfacePayload
  ): Promise<ResultTuple<unknown>>;
  RemoveClientNetworkInterfaceCritical(UUID: string, Name: string): Promise<ResultTuple<unknown>>;
  /**
   * Monitor a storage volume, or change its conditions. A first mark guards
   * 10% free space, and writability and drive health where the volume reports them.
   */
  MarkClientStorageVolumeCritical(
    UUID: string,
    Volume: CriticalStorageVolumePayload
  ): Promise<ResultTuple<unknown>>;
  RemoveClientStorageVolumeCritical(
    UUID: string,
    MountPoint: string
  ): Promise<ResultTuple<unknown>>;
  /** Monitor a service, or change what it is expected to be doing. */
  MarkClientServiceCritical(
    UUID: string,
    Service: CriticalServicePayload
  ): Promise<ResultTuple<unknown>>;
  /** `Key`: CriticalService.Key */
  RemoveClientServiceCritical(UUID: string, Key: string): Promise<ResultTuple<unknown>>;
  /** Monitor a system check (CPU, memory, uptime, power, thermal), or change its conditions. */
  MarkClientSystemCheck(
    UUID: string,
    Check: ClientSystemCheckPayload
  ): Promise<ResultTuple<unknown>>;
  RemoveClientSystemCheck(UUID: string, Key: ClientSystemCheckKey): Promise<ResultTuple<unknown>>;
  /** CPU and memory usage over the history window, for the view modal's charts. */
  GetClientVitalsHistory(UUID: string): Promise<ClientVitalsHistory>;
  /** Healthy/failing history of each monitored system check, for the Status tab. */
  GetClientSystemCheckHistory(UUID: string): Promise<ClientSystemCheckHistorySeries[]>;
  /** Change an endpoint's level and/or mute on the client machine. */
  SetClientAudioLevel(UUID: string, Request: AudioLevelRequest): Promise<ResultTuple<boolean>>;
  /** Start, stop or restart a service on the client machine. Resolves once it is done. */
  ControlClientService(UUID: string, Request: ServiceControlRequest): Promise<ResultTuple<boolean>>;
  /**
   * Start, stop, force stop or restart an application on the client machine.
   * Resolves Ok with how it ended, also when it did not work; an error is a
   * request that was never sent.
   */
  ControlClientApplication(
    UUID: string,
    Request: ApplicationControlRequest
  ): Promise<ResultTuple<ApplicationControlResult>>;
  /** Manually record an extra MAC address against a client. Resolves Ok(true)
   *  when a new address was stored, Ok(false) when it was already on file. */
  AddClientMacAddress(UUID: string, MacAddress: string): Promise<ResultTuple<boolean>>;
  /** Forget a MAC address. A reported address the client still has returns on
   *  its next NIC report. */
  RemoveClientMacAddress(UUID: string, MacAddress: string): Promise<ResultTuple<boolean>>;
  IdentifyClient(UUID: string): Promise<unknown>;
  StopIdentifyingClient(UUID: string): Promise<unknown>;
  /**
   * Forget the key a client proves itself with on encrypted connections, so the
   * next one it presents is taken on trust. For a client that was reset or
   * reinstalled while the server requires encryption.
   */
  ResetClientEncryptionKey(UUID: string): Promise<ResultTuple<boolean>>;
  UnadoptClient(UUID: string): Promise<unknown>;
  ReplaceClient(CurrentUUID: string, ReplacementUUID: string): Promise<ResultTuple<unknown>>;
  CreateUnassignedClients(Payload: { Name: string; Count: number }): Promise<ResultTuple<number>>;
  WakeOnLan(Targets: string[]): Promise<unknown>;

  // ---- Groups -----------------------------------------------------------
  GetAllGroups(): Promise<GroupView[]>;
  CreateGroup(Title: string): Promise<unknown>;
  RenameGroup(GroupID: number, Title: string): Promise<ResultTuple<unknown>>;
  DeleteGroup(GroupID: number): Promise<unknown>;
  SetGroupListOrder(OrderedGroupIDs: number[]): Promise<ResultTuple<unknown>>;
  SetGroupFullWidth(GroupID: number, FullWidth: boolean): Promise<ResultTuple<unknown>>;
  SetGroupColumnSpan(GroupID: number, ColumnSpan: number): Promise<ResultTuple<unknown>>;
  SetGroupColour(GroupID: number, Colour: number | null): Promise<ResultTuple<unknown>>;
  SetGroupKeyBind(GroupID: number, KeyBind: string | null): Promise<ResultTuple<unknown>>;
  SetGroupSlug(GroupID: number, Slug: string): Promise<ResultTuple<unknown>>;
  SetGroupOrder(GroupID: number, OrderedUUIDs: string[]): Promise<unknown>;

  // ---- Show file --------------------------------------------------------
  NewShow(): Promise<ResultTuple<unknown>>;
  SaveShow(): Promise<ResultTuple<unknown>>;
  SaveShowAs(): Promise<ResultTuple<unknown>>;
  OpenShow(): Promise<ResultTuple<ShowFileOpenOutcome>>;
  GetCurrentShowFile(): Promise<unknown>;
  HasUnsavedShowData(): Promise<unknown>;
  EnsureShowFileExists(): Promise<ResultTuple<{ Missing?: boolean; FilePath?: string }>>;
  /** The show file left open last session, when an older version last saved it. */
  CheckShowFileUpgrade(): Promise<ResultTuple<ShowFileUpgrade>>;
  /** Answer the pending upgrade: true backs the file up and upgrades it. */
  ResolveShowFileUpgrade(Accept: boolean): Promise<ResultTuple<unknown>>;
  OnShowFileUpdated(callback: (payload: unknown) => void): Unsubscribe;
  /**
   * Open the show file the operating system asked for (double-clicked, or Open
   * With), asking before it replaces the open show. [null, null] when none is
   * waiting or it is already open.
   */
  OpenRequestedShow(): Promise<ResultTuple<ShowFileOpenOutcome>>;
  /** A show file was opened from the operating system: call OpenRequestedShow. */
  OnShowOpenRequested(callback: () => void): Unsubscribe;

  // ---- Server identity (desktop only) -----------------------------------
  GetServerIdentityState(): Promise<ServerIdentityState>;
  /** Asks where to save, then writes the identity file. */
  ExportServerIdentity(): Promise<ResultTuple<ServerIdentityExportResult>>;
  /** Asks for an identity file and reports what it says about itself. */
  PickServerIdentityImport(): Promise<ResultTuple<ServerIdentityFileInfo>>;
  /**
   * The identity file the operating system asked the app to open
   * (double-clicked, or Open With), chosen as PickServerIdentityImport would.
   * [null, null] when none is waiting.
   */
  TakeRequestedServerIdentityImport(): Promise<ResultTuple<ServerIdentityFileInfo>>;
  /** An identity file was opened from the operating system: call TakeRequestedServerIdentityImport. */
  OnServerIdentityImportRequested(callback: () => void): Unsubscribe;
  /** Imports the chosen file; its identity takes effect at the next start. */
  ImportServerIdentity(): Promise<ResultTuple<ServerIdentityImportResult>>;
  /** Drops an import that is still waiting for a restart. */
  CancelServerIdentityImport(): Promise<ResultTuple<boolean>>;
  /** Closes the app and starts it again. */
  RestartForServerIdentity(): Promise<unknown>;

  // ---- Folders ----------------------------------------------------------
  OpenLogsFolder(): Promise<unknown>;
  OpenScriptsFolder(): Promise<unknown>;
  OpenBackupsFolder(): Promise<unknown>;

  // ---- Menu / window ----------------------------------------------------
  OnAppMenuAction(callback: (action: unknown) => void): Unsubscribe;
  OnWindowFullscreenChanged(callback: (isFullscreen: boolean) => void): Unsubscribe;

  // ---- Mode -------------------------------------------------------------
  GetMode(): Promise<AppMode>;
  SetMode(Mode: AppMode): Promise<AppMode>;
  OnModeUpdated(callback: (mode: AppMode) => void): Unsubscribe;

  // ---- Settings ---------------------------------------------------------
  SetSetting(Key: string, Value: unknown): Promise<ResultTuple<unknown>>;
  UpdateSettings(
    callback: (Settings: SettingView[], SettingsGroups: SettingGroupView[]) => void
  ): Unsubscribe;

  // ---- OSC / traffic / toasts -------------------------------------------
  OSCBulkAction(
    callback: (Type: OSCBulkActionType, Targets: string[], Args: string | null) => void
  ): Unsubscribe;
  PlaySound(callback: (SoundName: string) => void): Unsubscribe;
  Notify(callback: (Message: string, Type: string, Duration: number) => void): Unsubscribe;
  DebugTrafficEntry(callback: (entry: DebugTrafficEntry) => void): Unsubscribe;
  SetOSCList(callback: (list: OSCRoute[]) => void): Unsubscribe;

  // ---- Client list / telemetry subscriptions ----------------------------
  SetDevicesPendingAdoption(callback: (devices: PendingAdoptionView[]) => void): Unsubscribe;
  SetFullClientList(callback: (Clients: ClientView[], Groups: GroupView[]) => void): Unsubscribe;
  SetScriptList(callback: (scripts: ScriptCatalogEntry[]) => void): Unsubscribe;
  ClientUpdated(callback: (client: ClientView) => void): Unsubscribe;
  /** Batched client changes, at most one patch per client per flush (see ClientPatch). */
  ClientPatches(callback: (patches: ClientPatch[]) => void): Unsubscribe;
  UpdateScriptExecutions(callback: (executions: ScriptExecutionView[]) => void): Unsubscribe;
  ShutdownRequested(callback: () => void): Unsubscribe;
  USBDeviceAdded(callback: (Client: ClientView, Device: USBDevice) => void): Unsubscribe;
  USBDeviceRemoved(callback: (Client: ClientView, Device: USBDevice) => void): Unsubscribe;

  // ---- Scripts (execution + management) ---------------------------------
  ExecuteScript(Script: unknown, Targets: string[], ResetList?: unknown): Promise<unknown>;
  TriggerIntegratedEvent(EventID: string, Targets: string[]): Promise<unknown>;
  // Drop finished (Completed/Failed) execution rows, leaving anything still
  // queued or running untouched. Called by the renderer once the execution
  // panel auto-dismisses so the next run starts from an empty list.
  ClearSettledScriptExecutions(): Promise<unknown>;
  // Re-run the retryable failures among these executions (scripts and
  // integrated-device events), replacing their rows in the panel.
  RetryScriptExecutions(RequestIDs: string[]): Promise<unknown>;
  // An execution's console history after AfterSeq (0 = from the start).
  GetScriptExecutionOutput(
    RequestID: string,
    AfterSeq: number
  ): Promise<ResultTuple<ExecutionOutputView>>;
  DeleteScripts(List: unknown): Promise<unknown>;
  UpdateScripts(List: unknown): Promise<unknown>;
  GetScriptManagerList(): Promise<ScriptManagerEntry[]>;
  GetScriptConfig(ID: string): Promise<ResultTuple<ScriptEditable>>;
  SaveScriptConfig(
    ID: string,
    Fields: unknown
  ): Promise<ResultTuple<{ id?: string; errors?: string[] }>>;
  GetScriptWhitelist(ID: string): Promise<ResultTuple<ScriptWhitelistScope | null>>;
  SetScriptWhitelist(ID: string, Scope: ScriptWhitelistScope): Promise<ResultTuple<boolean>>;
  SetScriptOrder(OrderedIDs: string[]): Promise<ResultTuple<unknown>>;
  DeleteScript(ID: string): Promise<ResultTuple<unknown>>;
  CreateScript(): Promise<ResultTuple<{ id: string }>>;
  GetSampleScripts(): Promise<ResultTuple<unknown[]>>;
  RefreshSampleScripts(): Promise<ResultTuple<unknown[]>>;
  CreateScriptFromTemplate(
    SampleID: string,
    DesiredID: string
  ): Promise<ResultTuple<{ id?: string; conflict?: boolean; ok?: boolean; errors?: string[] }>>;
  OpenScriptFolder(ID: string): Promise<unknown>;
  OpenScriptFile(ID: string, RelativeFilePath: string): Promise<ResultTuple<unknown>>;
  RunScriptFileLocal(ID: string, RelativeFilePath: string): Promise<ResultTuple<unknown>>;

  // ---- App update -------------------------------------------------------
  CheckForAppUpdates(): Promise<unknown>;
  /** Download the update that is awaiting confirmation; refused while a criterion is unmet. */
  DownloadAppUpdate(): Promise<unknown>;
  InstallAppUpdate(): Promise<unknown>;
  OnAppUpdateStatus(callback: (status: AppUpdateStatus) => void): Unsubscribe;

  // ---- Monitoring targets -----------------------------------------------
  GetMonitoringMethods(): Promise<MonitoringMethodView[]>;
  GetAllMonitoringTargets(): Promise<MonitoringTargetView[]>;
  GetMonitoringTarget(TargetID: string): Promise<MonitoringTargetView | null>;
  GetMonitoringCheckHistory(CheckID: number): Promise<HistorySample[]>;
  GetMonitoringCheckDebug(CheckID: number): Promise<MonitoringCheckDebug | null>;
  RunMonitoringCheckNow(CheckID: number): Promise<MonitoringCheckDebug | null>;
  RunAllMonitoringChecksNow(TargetID: string): Promise<unknown>;
  CreateMonitoringTarget(Payload: unknown): Promise<ResultTuple<MonitoringTargetView>>;
  UpdateMonitoringTarget(
    TargetID: number,
    Payload: unknown
  ): Promise<ResultTuple<MonitoringTargetView>>;
  DeleteMonitoringTarget(TargetID: number): Promise<ResultTuple<unknown>>;
  MoveMonitoringCheck(
    CheckID: number,
    ToTargetID: number
  ): Promise<ResultTuple<MonitoringTargetView>>;
  SetFullMonitoringTargetList(callback: (targets: MonitoringTargetView[]) => void): Unsubscribe;
  MonitoringTargetUpdated(callback: (target: MonitoringTargetView) => void): Unsubscribe;

  // ---- Monitoring check actions ------------------------------------------
  /**
   * Fan one action out across every selected target that has a check of that
   * method. `CheckIDs`, when given, narrows it to just those checks (the list
   * view's check rows); omitted, every check of the method on each target runs.
   */
  RunMonitoringAction(
    TargetIDs: number[],
    Method: string,
    ActionID: string,
    Params?: Record<string, unknown>,
    CheckIDs?: number[] | null
  ): Promise<ResultTuple<MonitoringActionSummary>>;
  GetMonitoringActionFavourites(): Promise<MonitoringActionFavouriteView[]>;
  /** Star or unstar one action+parameter combination. Starring twice is a no-op. */
  SetMonitoringActionFavourite(
    Method: string,
    ActionID: string,
    Params: Record<string, unknown> | null,
    Favourite: boolean
  ): Promise<ResultTuple<MonitoringActionFavouriteView[]>>;
  SetFullMonitoringActionFavouriteList(
    callback: (favourites: MonitoringActionFavouriteView[]) => void
  ): Unsubscribe;

  // ---- Dummy clients ----------------------------------------------------
  GetAllDummyClients(): Promise<DummyClientView[]>;
  GetDummyClient(UUID: string): Promise<DummyClientView | null>;
  GetDummyClientHistory(UUID: string): Promise<HistorySample[]>;
  GenerateDummyClientDefaults(): Promise<DummyClientDefaults>;
  CreateDummyClient(Payload: unknown): Promise<ResultTuple<DummyClientView>>;
  UpdateDummyClient(UUID: string, Payload: unknown): Promise<ResultTuple<DummyClientView>>;
  DeleteDummyClient(UUID: string): Promise<ResultTuple<unknown>>;
  ResetDummyClientToIdle(UUID: string): Promise<unknown>;
  SetFullDummyClientList(callback: (dummies: DummyClientView[]) => void): Unsubscribe;
  DummyClientUpdated(callback: (dummy: DummyClientView) => void): Unsubscribe;

  // ---- FreeKiosk terminals ----------------------------------------------
  GetFreeKioskMetrics(): Promise<FreeKioskMetricCatalog>;
  GetFreeKioskCommands(): Promise<FreeKioskCommandDef[]>;
  GetAllFreeKioskTerminals(): Promise<FreeKioskTerminalView[]>;
  /** The editor's read: carries the stored API key, unlike the broadcast view. */
  GetFreeKioskTerminal(UUID: string): Promise<FreeKioskTerminalEditorView | null>;
  GetFreeKioskHistory(UUID: string, MetricKeys?: string[]): Promise<FreeKioskMetricSeries[]>;
  GenerateFreeKioskTerminalDefaults(): Promise<FreeKioskTerminalDefaults>;
  CreateFreeKioskTerminal(Payload: unknown): Promise<ResultTuple<FreeKioskTerminalView>>;
  UpdateFreeKioskTerminal(
    UUID: string,
    Payload: unknown
  ): Promise<ResultTuple<FreeKioskTerminalView>>;
  DeleteFreeKioskTerminal(UUID: string): Promise<ResultTuple<unknown>>;
  RunFreeKioskTerminalsNow(UUIDs: string[]): Promise<ResultTuple<FreeKioskCommandSummary>>;
  SendFreeKioskCommand(
    UUIDs: string[],
    Command: string,
    Params?: unknown
  ): Promise<ResultTuple<FreeKioskCommandSummary>>;
  CaptureFreeKioskScreenshot(UUID: string): Promise<ResultTuple<FreeKioskCaptureResult>>;
  CaptureFreeKioskCamera(
    UUID: string,
    Options: unknown
  ): Promise<ResultTuple<FreeKioskCaptureResult>>;
  GetFreeKioskCameraList(UUID: string): Promise<FreeKioskCameraInfo[]>;
  SetFullFreeKioskTerminalList(callback: (terminals: FreeKioskTerminalView[]) => void): Unsubscribe;
  FreeKioskTerminalUpdated(callback: (terminal: FreeKioskTerminalView) => void): Unsubscribe;

  // ---- Network discovery ------------------------------------------------
  StartNetworkDeviceScan(Options: unknown): Promise<ResultTuple<{ ScanID: string }>>;
  StopNetworkDeviceScan(ScanID: string): Promise<unknown>;
  OnNetworkDeviceScanEvent(callback: (event: NetworkScanEvent) => void): Unsubscribe;

  // ---- Alert rules ------------------------------------------------------
  GetAlertTriggers(): Promise<AlertTriggerType[]>;
  GetAlertActionTypes(): Promise<AlertActionType[]>;
  GetAllAlertRules(): Promise<AlertRuleView[]>;
  GetAlertRule(RuleID: string): Promise<AlertRuleView | null>;
  CreateAlertRule(Payload: unknown): Promise<ResultTuple<AlertRuleView>>;
  UpdateAlertRule(RuleID: string, Payload: unknown): Promise<ResultTuple<AlertRuleView>>;
  DeleteAlertRule(RuleID: string): Promise<ResultTuple<unknown>>;
  SetAlertRuleEnabled(RuleID: string, Enabled: boolean): Promise<unknown>;
  GetAlertActionsEnabled(): Promise<boolean>;
  SetAlertActionsEnabled(Enabled: boolean): Promise<boolean>;
  OnAlertActionsUpdated(callback: (enabled: boolean) => void): Unsubscribe;
  SetFullAlertRuleList(callback: (rules: AlertRuleView[]) => void): Unsubscribe;
  AlertTriggered(callback: (alert: AlertTriggeredEvent) => void): Unsubscribe;
  CreateShowTrakAlert(callback: (alert: ShowTrakAlert) => void): Unsubscribe;

  // ---- Tags -------------------------------------------------------------
  GetAllTags(): Promise<TagView[]>;
  CreateTag(Label?: string): Promise<ResultTuple<TagView>>;
  SetTagSlug(TagID: number, Slug: string): Promise<ResultTuple<boolean>>;
  SetTagColour(TagID: number, Colour: number): Promise<ResultTuple<boolean>>;
  SetTagIcon(TagID: number, Icon: string): Promise<ResultTuple<boolean>>;
  SetTagDisplay(TagID: number, Display: TagDisplayMode): Promise<ResultTuple<boolean>>;
  SetTagScope(TagID: number, Scope: TagScope): Promise<ResultTuple<boolean>>;
  SetTagOrder(OrderedTagIDs: number[]): Promise<ResultTuple<boolean>>;
  DeleteTag(TagID: number): Promise<ResultTuple<unknown>>;
  OnSetTagList(callback: (tags: TagView[]) => void): Unsubscribe;

  // ---- Show Variables ---------------------------------------------------
  GetAllVariables(): Promise<VariableView[]>;
  CreateVariable(Key?: string): Promise<ResultTuple<VariableView>>;
  SetVariableKey(VariableID: number, Key: string): Promise<ResultTuple<boolean>>;
  SetVariableDescription(VariableID: number, Description: string): Promise<ResultTuple<boolean>>;
  SetVariableDefault(VariableID: number, DefaultValue: string): Promise<ResultTuple<boolean>>;
  SetVariableExport(VariableID: number, ExportToSystem: boolean): Promise<ResultTuple<boolean>>;
  DeleteVariable(VariableID: number): Promise<ResultTuple<unknown>>;
  /** Definitions joined with one client's overrides, for the client editor. */
  GetClientVariables(UUID: string): Promise<ClientVariableView[]>;
  OnSetVariableList(callback: (variables: VariableView[]) => void): Unsubscribe;

  // ---- FOG Project integration ------------------------------------------
  GetFogStatus(): Promise<FogStatusView>;
  TestFogConnection(): Promise<FogStatusView>;
  /** Never rejects when FOG is down; returns the last known list instead. */
  GetFogHosts(): Promise<ResultTuple<FogHostView[]>>;
  GetFogHostLink(
    UUID: string
  ): Promise<ResultTuple<{ FogHostID: number; FogHostName: string | null } | null>>;
  /** Pass null (or 0) as FogHostID to unlink the client. */
  SetFogHostLink(UUID: string, FogHostID: number | null): Promise<ResultTuple<boolean>>;
  GetFogTaskTypes(): Promise<FogTaskTypeView[]>;
  GetFogTasks(): Promise<ResultTuple<FogTaskView[]>>;
  ScheduleFogTask(
    UUID: string,
    TaskTypeID: number,
    SnapinID?: number | null
  ): Promise<ResultTuple<boolean>>;
  /** Cancel a running FOG task by its ShowTrak record ID. */
  CancelFogTask(FogTaskRecordID: number): Promise<ResultTuple<boolean>>;
  /** Clear finished tasks from the local history. Open tasks are left untouched. */
  ClearFinishedFogTasks(): Promise<ResultTuple<boolean>>;
  OnFogStatusUpdated(callback: (status: FogStatusView) => void): Unsubscribe;
  OnSetFogTaskList(callback: (tasks: FogTaskView[]) => void): Unsubscribe;

  // ---- Custom audio assets ----------------------------------------------
  GetAudioAssets(): Promise<AudioAssetView[]>;
  GetAudioAssetData(ID: string): Promise<ResultTuple<AudioAssetData>>;
  SelectAudioAssetFiles(): Promise<ResultTuple<AudioAssetInspection[]>>;
  ImportAudioAsset(Payload: unknown): Promise<ResultTuple<unknown>>;
  UpdateAudioAsset(ID: string, Payload: unknown): Promise<ResultTuple<AudioAssetView>>;
  DeleteAudioAsset(ID: string): Promise<ResultTuple<unknown>>;
  OpenAudioAssetsFolder(): Promise<unknown>;
  PlayCustomAudio(callback: (payload: AudioAssetData) => void): Unsubscribe;
  OnAudioAssetsUpdated(callback: (assets?: unknown) => void): Unsubscribe;

  // ---- Log console --------------------------------------------------------
  // Lines are streamed only between Open and Close, at or above the given
  // level. Opening again with another level re-levels and returns a fresh
  // backlog. Null when the surface cannot stream (no sender to target).
  OpenLogConsole(Level: string): Promise<LogConsoleSnapshot | null>;
  CloseLogConsole(): Promise<unknown>;
  OnLogConsoleEntries(callback: (entries: LogConsoleEntry[]) => void): Unsubscribe;

  // ---- Live Terminal -------------------------------------------------------
  // An interactive shell on a client (Server 3.38.0+, Client 3.32.0+). Desktop
  // only: the Web UI and ShowTrak Remote are refused. One session per client;
  // opening another ends the first. Output and the exit arrive only in the
  // window that opened the session.
  OpenTerminal(
    UUID: string,
    Options: { Shell?: string | null; Cols: number; Rows: number }
  ): Promise<ResultTuple<TerminalSessionView>>;
  /** Keystrokes (or a paste) for the shell. */
  WriteTerminal(SessionID: TerminalSessionID, Data: string): Promise<unknown>;
  ResizeTerminal(SessionID: TerminalSessionID, Cols: number, Rows: number): Promise<unknown>;
  /**
   * Report how much output has been drawn, so the client can hold a shell that
   * prints faster than the screen keeps up with.
   */
  AckTerminal(SessionID: TerminalSessionID, Chars: number): Promise<unknown>;
  CloseTerminal(SessionID: TerminalSessionID): Promise<unknown>;
  OnTerminalOutput(callback: (output: TerminalOutputPush) => void): Unsubscribe;
  OnTerminalExit(callback: (exit: TerminalExitPush) => void): Unsubscribe;

  // ---- Remote Desktop ------------------------------------------------------
  // One monitor of a client, live (Server 3.38.1+, Client 3.32.1+). Desktop
  // only: the Web UI and ShowTrak Remote are refused. One session per client;
  // opening another ends the first, which is also how the monitor is changed.
  // Frames, events and the exit arrive only in the window that opened the
  // session. A session opens showing the screen, never in control.
  OpenRemoteDesktop(
    UUID: string,
    Options?: RemoteDesktopOpenOptions
  ): Promise<ResultTuple<RemoteDesktopSessionView>>;
  CloseRemoteDesktop(SessionID: RemoteDesktopSessionID): Promise<unknown>;
  /**
   * Show a client in a window of its own, or bring the one it has to the front. A
   * session that is open goes on there. `ScreenNumber` is for when none is.
   */
  PopOutRemoteDesktop(UUID: string, ScreenNumber?: number | null): Promise<ResultTuple<boolean>>;
  /**
   * Go on in the calling window with the session that is open on a client, which
   * the client does not notice. The window that had it is told `moved`, and a window
   * of the client's own closes. Null when no session is open: open one.
   */
  TakeOverRemoteDesktop(UUID: string): Promise<ResultTuple<RemoteDesktopTakenOver>>;
  /** Take or let go of control. The answer arrives as a `control` event. */
  SetRemoteDesktopControl(SessionID: RemoteDesktopSessionID, On: boolean): Promise<unknown>;
  SetRemoteDesktopQuality(
    SessionID: RemoteDesktopSessionID,
    Quality: RemoteDesktopQuality
  ): Promise<unknown>;
  /** How closely it is being watched: a client sends fewer pictures to a window that is not. */
  SetRemoteDesktopAttention(
    SessionID: RemoteDesktopSessionID,
    Attention: RemoteDesktopAttention
  ): void;
  /** Mouse and keyboard, in order. Dropped unless the session is in control. */
  SendRemoteDesktopInput(
    SessionID: RemoteDesktopSessionID,
    Events: RemoteDesktopInputEvent[]
  ): void;
  /** Ctrl+Alt+Del. */
  SendRemoteDesktopSecureAttention(SessionID: RemoteDesktopSessionID): Promise<unknown>;
  /**
   * Every frame up to this one has been drawn or thrown away, `Dropped` of those since the
   * last call: the client may send more.
   */
  AckRemoteDesktopFrame(SessionID: RemoteDesktopSessionID, Seq: number, Dropped?: number): void;
  /** The decoder lost its place and needs a frame it can start from. */
  RequestRemoteDesktopKeyframe(SessionID: RemoteDesktopSessionID): void;
  OnRemoteDesktopFrame(callback: (frame: RemoteDesktopFramePush) => void): Unsubscribe;
  OnRemoteDesktopEvent(callback: (event: RemoteDesktopEventPush) => void): Unsubscribe;
  OnRemoteDesktopExit(callback: (exit: RemoteDesktopExitPush) => void): Unsubscribe;
  /** Open the wall of client screens in its own window, or bring it to the front. */
  OpenRemoteDesktopWall(): Promise<ResultTuple<boolean>>;
  /**
   * What the calling window's wall is showing now. Pictures arrive as stills
   * until it is set again, set to null, or the window closes.
   */
  SetRemoteDesktopWall(Request: RemoteDesktopWallRequest | null): Promise<ResultTuple<boolean>>;
  OnRemoteDesktopStill(callback: (still: RemoteDesktopStillPush) => void): Unsubscribe;
  /** Where something that was dropped on the window is. Empty when it is not on a disk. */
  PathOfDroppedFile(File: unknown): string;
  /**
   * Look at what is to be sent to a client. Answers at once, with a transfer that is
   * `counting`; its views follow. Nothing is sent before `StartFileTransfer`.
   */
  PrepareFileTransfer(
    UUID: string,
    Purpose: FileTransferPurpose,
    Paths: string[]
  ): Promise<ResultTuple<FileTransferView>>;
  /** Send what was prepared (`ready`). */
  StartFileTransfer(
    TransferID: FileTransferID,
    WhenDone: FileTransferWhenDone
  ): Promise<ResultTuple<FileTransferView>>;
  /** Stop a transfer at any point, or forget one that was only prepared. */
  CancelFileTransfer(TransferID: FileTransferID): Promise<unknown>;
  /** The transfers that are going on, or ended a moment ago. From then on this window is told. */
  GetFileTransfers(): Promise<FileTransferView[]>;
  OnFileTransferChanged(callback: (transfer: FileTransferView) => void): Unsubscribe;

  // ---- Files of a client ------------------------------------------------------
  // The Files tab (./file-browser). Desktop only. What comes and goes are transfers,
  // shown with the same views as any other.
  /** Ask a client one thing. A long listing arrives whole. */
  RequestFiles(UUID: string, Request: FileRequest): Promise<FileReply>;
  /** Send files of this machine to a folder there. Starts at once. */
  UploadFiles(
    UUID: string,
    Paths: string[],
    Folder: string,
    Conflicts: FileConflicts
  ): Promise<ResultTuple<FileTransferView>>;
  /**
   * Fetch files and folders from there. To the downloads folder of this machine, or to
   * one that is asked for with `Choose`: then the answer is null when nobody chose.
   */
  DownloadFiles(
    UUID: string,
    Paths: string[],
    Choose: boolean
  ): Promise<ResultTuple<FileTransferView | null>>;
  /** From another client straight into a folder of this one. Starts at once. */
  CarryFiles(UUID: string, Wish: FileCarryWish): Promise<ResultTuple<FileTransferView>>;
  /** Show what a transfer brought in this machine's file browser. */
  ShowDownload(TransferID: FileTransferID): Promise<unknown>;
  /** Copy, move or delete there. */
  StartFileJob(UUID: string, Wish: FileJobWish): Promise<ResultTuple<FileJobView>>;
  CancelFileJob(JobID: FileJobID): Promise<unknown>;
  /** The jobs that are going on, or ended a moment ago. From then on this window is told. */
  GetFileJobs(): Promise<FileJobView[]>;
  OnFileJobChanged(callback: (job: FileJobView) => void): Unsubscribe;
  /** Paste into what has the focus, as the shortcut would. */
  PasteHere(): Promise<unknown>;

  // ---- Live levels ----------------------------------------------------------
  // Audio meters for the checks on one monitor that have live levels turned on,
  // streamed only between Open and Close (a stream can hold a device's only
  // control connection). Opening another monitor replaces the first. Null when
  // the surface cannot stream.
  OpenMonitorLiveLevels(TargetID: number): Promise<MonitorLiveLevelsSnapshot | null>;
  CloseMonitorLiveLevels(): Promise<unknown>;
  // Move one channel's fader or mute (a channel marked Control). Final marks the
  // end of a fader drag, which is what the audit log records.
  SetMonitorLiveLevel(
    TargetID: number,
    CheckID: number,
    ChannelID: string,
    Change: MonitorLiveLevelChange,
    Final: boolean
  ): Promise<MonitorLiveLevelResult | null>;
  OnMonitorLiveLevels(callback: (snapshot: MonitorLiveLevelsSnapshot) => void): Unsubscribe;
  // The meters for every dashboard tile with a 'levels' widget, streamed only
  // between Open and Close: while a dashboard is showing.
  OpenMonitorTileLevels(): Promise<MonitorTileLevelsSnapshot | null>;
  CloseMonitorTileLevels(): Promise<unknown>;
  OnMonitorTileLevels(callback: (snapshot: MonitorTileLevelsSnapshot) => void): Unsubscribe;

  // ---- Audit log --------------------------------------------------------------
  // The last 24 hours of status changes, edits and actions, kept outside the
  // show file. Appended entries are pushed as they are written.
  GetAuditLog(Query?: AuditLogQuery): Promise<AuditLogPage>;
  AuditLogAppended(callback: (entries: AuditLogEntry[]) => void): Unsubscribe;

  // ---- Rainbow Mode ---------------------------------------------------------
  // One in-memory flag shared by every surface; never persisted, off at boot.
  GetRainbowMode(): Promise<boolean>;
  SetRainbowMode(Enabled: boolean): Promise<boolean>;
  OnRainbowModeUpdated(callback: (Enabled: boolean) => void): Unsubscribe;
}

/**
 * `window.API` in the splash (preloader) window, exposed by its own preload
 * (src/bridge_preloader.ts): the main window's GetConfig on the same channel
 * ('Config:Get'), and nothing else.
 */
export type PreloaderAPI = Pick<ShowTrakAPI, 'GetConfig'>;
