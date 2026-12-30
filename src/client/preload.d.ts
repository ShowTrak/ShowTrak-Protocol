// ShowTrak Client's Electron preload contracts: everything its renderer
// windows can reach in the main process, and everything the main process
// hands them.
//
//   - The config window: `window.API` (ClientPreloadAPI), exposed by
//     src/preload.ts, whose INVOKE_CHANNELS and SUBSCRIBE_CHANNELS allowlists
//     name exactly InvokeChannel and PushChannel below.
//   - The identify overlay windows: `window.IdentifyAPI`, plus the machine
//     details in each window's query string.
//   - The launch countdown window: `window.LaunchCountdownAPI`, plus the
//     script name and countdown in its query string.

import type { RemoteDesktopMode } from '../remote-desktop';
import type { AppUpdateStatus, Result, Unsubscribe, UpdateChannel } from '../app';
import type { RunningApplicationsState, RunningApplicationsStatus } from '../telemetry';
import type { ClientProfile } from './profile';

/**
 * How every Client IPC handler answers: `[null, value]`, or `[message, null]`
 * when it threw (a rejected request never throws across the bridge). The one
 * exception is `GetVersion`, which answers with a bare string.
 */
export type IpcResult<T> = Result<T>;

// ---- Pushed status ----------------------------------------------------------

/** Health of the running-applications monitor: the wire's RunningApplicationsState. */
export type ProcessMonitorState = RunningApplicationsState;

/** The running-applications monitor's status, as pushed to the config window. Always names its platform. */
export interface ProcessMonitorStatus extends RunningApplicationsStatus {
  Platform: string;
}

/** Where reconnecting to (or rediscovering) the server has got to. */
export type ServerRecoveryState =
  | 'idle'
  | 'ConnectingPrimary'
  | 'Discovering'
  | 'PrimaryFailed'
  | 'ValidatingIdentity'
  | 'Reconnected'
  | 'RecoveryFailed';

/** Running totals shown in the recovery panel. Timestamps are ms since epoch, 0 for never. */
export interface ServerRecoveryMetrics {
  Attempts: number;
  LastAttemptAt: number;
  LastFailureAt: number;
  LastFailureReason: string | null;
  LastRecoveredAt: number;
  /** Null: recovery retries for as long as the server is away. */
  MaxAttempts: number | null;
  CooldownMs: number;
}

/** Progress of reconnecting to (or rediscovering) the server. */
export interface ServerRecoveryStatus {
  State: ServerRecoveryState;
  Message?: string;
  /** Added to every status the main process pushes; absent from the initial idle status. */
  Metrics?: ServerRecoveryMetrics;
}

/**
 * The connection to the adopted server, as the config window shows it: whether
 * there is one, and whether it is encrypted (Client 3.32.0+).
 */
export interface ServerLinkStatus {
  Connected: boolean;
  /** Meaningful only while connected. */
  Encrypted: boolean;
}

/**
 * Administrator rights on this machine, as the config window shows them
 * (Client 3.32.0+): whether the server can have a script or a Live Terminal run
 * as administrator here, and what installing the helper that allows it takes.
 */
export interface ElevationStatus {
  /**
   * `native`: this app itself runs as administrator, and needs no helper.
   * `helper`: the administrator helper is installed. `none`: neither, so
   * nothing runs as administrator here.
   */
  Mode: 'native' | 'helper' | 'none';
  /** Whether the helper can be installed from the config window. */
  CanInstall: boolean;
  /** Whether the helper is something this app installed and can remove. */
  CanRemove: boolean;
  /** One line on where things stand, or why the helper cannot be installed. */
  Detail: string;
  /**
   * What to run as administrator to install the helper by hand, on a machine
   * where this app has no way to ask for approval itself. Null otherwise.
   */
  ManualCommand: string | null;
  /** True while an install or a removal is waiting on the system's approval. */
  Busy: boolean;
}

/**
 * What ShowTrak Client itself has sent and received since it started, in bytes
 * (Client 3.32.0+). Running totals: a rate is the difference between two of
 * these over the time between them.
 */
export interface NetworkUsage {
  /** When the totals were read: ms on a clock that only runs forwards, not a date. */
  At: number;
  Received: number;
  Sent: number;
}

/** A macOS permission, given by hand in System Settings. */
export type RemoteDesktopPermission = 'screen-recording' | 'accessibility';

/** One thing the guided setup of Remote Desktop asks for at this machine. */
export type RemoteDesktopSetupStep = RemoteDesktopPermission | 'service';

/** What the guided setup is turning on, and all its steps, finished ones included. */
export interface RemoteDesktopSetup {
  Mode: Exclude<RemoteDesktopMode, 'off'>;
  Steps: RemoteDesktopSetupStep[];
}

/**
 * Remote Desktop on this machine, as the config window shows it (Client
 * 3.32.1+): what the server may do, and what is still missing for it.
 */
export interface RemoteDesktopStatus {
  Mode: RemoteDesktopMode;
  /** One line on where things stand on this machine. */
  Detail: string;
  /** False where nothing done at this machine now makes it work (`Detail` says why). */
  Supported: boolean;
  /**
   * What somebody still has to approve at this machine for each choice. It does not
   * work without the macOS permissions; without the Windows service it does, but
   * not everywhere.
   */
  Missing: { control: RemoteDesktopSetupStep[]; view: RemoteDesktopSetupStep[] };
  /** macOS: its version, because System Settings differs in each. Null elsewhere. */
  MacVersion: string | null;
  /** The setup that was under way when this app was restarted for it. */
  Resume: RemoteDesktopSetup | null;
  /**
   * Windows: the service that reaches UAC prompts and the lock screen. Null
   * where there is no such thing.
   */
  Service: {
    State: 'installed' | 'not-installed' | 'update-needed';
    /** True while an install or a removal is waiting on the system's approval. */
    Busy: boolean;
  } | null;
}

/** Everything the config window needs to paint its first frame (`Loaded`). */
export interface LoadedSnapshot {
  Profile: ClientProfile;
  ServerLinkStatus: ServerLinkStatus;
  ProcessMonitorStatus: ProcessMonitorStatus;
  ServerRecoveryStatus: ServerRecoveryStatus;
  /** Null until the updater has reported anything. */
  AppUpdateStatus: AppUpdateStatus | null;
  UpdateChannel: UpdateChannel;
  /** Whether the server may open a Live Terminal on this machine. */
  TerminalAllowed: boolean;
  /** Whether the server may move files to and from this machine. */
  FileManagementAllowed: boolean;
  RemoteDesktop: RemoteDesktopStatus;
  Elevation: ElevationStatus;
}

/** A folder an app on macOS may only look into once somebody said so. */
export type ProtectedFolder = 'Desktop' | 'Documents' | 'Downloads';

// ---- Channels ---------------------------------------------------------------

/**
 * The config window's invoke channels: what each takes from the renderer and
 * answers. The main process (src/main/ipc-handlers.ts) registers these.
 */
export interface InvokeMap {
  Loaded: { Args: []; Result: IpcResult<LoadedSnapshot> };
  /** A bare version string, not a tuple. */
  GetVersion: { Args: []; Result: string };
  Shutdown: { Args: []; Result: IpcResult<true> };
  /** Hides the config window (the Client keeps running in the tray). */
  Minimise: { Args: []; Result: IpcResult<true> };
  /** Resets the profile, update channel, scripts and show variables, then restarts the service. */
  'Profile:FactoryReset': { Args: []; Result: IpcResult<true> };
  'Profile:SetManualServer': { Args: [Host: string, Port: number]; Result: IpcResult<true> };
  'Profile:ClearManualServer': { Args: []; Result: IpcResult<true> };
  'AppUpdate:Check': { Args: []; Result: IpcResult<true> };
  'AppUpdate:Install': { Args: []; Result: IpcResult<true> };
  /** Applies from the next update check. Answers the channel now in force. */
  'AppUpdate:SetChannel': { Args: [Channel: UpdateChannel]; Result: IpcResult<UpdateChannel> };
  /**
   * Allow or refuse Live Terminal sessions from the server. Refusing ends any
   * session that is open. Answers the value now in force.
   */
  'Terminal:SetAllowed': { Args: [Allowed: boolean]; Result: IpcResult<boolean> };
  /**
   * Allow or refuse files moved by the server. Refusing ends the transfers under way.
   * Answers the value now in force.
   */
  'FileManagement:SetAllowed': { Args: [Allowed: boolean]; Result: IpcResult<boolean> };
  /**
   * The folders macOS keeps from this app. Answers once nobody has a question of macOS
   * to answer any more. Empty on other systems, and while File Management is off.
   */
  'FileManagement:BlockedFolders': { Args: []; Result: IpcResult<ProtectedFolder[]> };
  /** Open the page of System Settings where they are given. */
  'FileManagement:OpenFolderPage': { Args: []; Result: IpcResult<true> };
  /**
   * What the server may do with this machine's screen. Applies at once: `view`
   * lets go of control, `off` ends the session. Refused while a permission it
   * takes is missing.
   */
  'RemoteDesktop:SetMode': {
    Args: [Mode: RemoteDesktopMode];
    Result: IpcResult<RemoteDesktopStatus>;
  };
  /**
   * macOS: ask for a permission, and open the page of System Settings where it is
   * given. The setup is remembered for a few minutes, because macOS may restart
   * this app for it.
   */
  'RemoteDesktop:OpenPermission': {
    Args: [Permission: RemoteDesktopPermission, Setup: RemoteDesktopSetup];
    Result: IpcResult<true>;
  };
  /** Look again. The setup asks while it waits for a permission; this only reads. */
  'RemoteDesktop:Check': { Args: []; Result: IpcResult<RemoteDesktopStatus> };
  /** macOS: take one picture and throw it away, to see that it works. */
  'RemoteDesktop:TestPicture': { Args: []; Result: IpcResult<true> };
  /** Restart this app, and go on with the setup afterwards. */
  'RemoteDesktop:RestartForSetup': {
    Args: [Setup: RemoteDesktopSetup];
    Result: IpcResult<true>;
  };
  /** The setup is over, finished or not: there is nothing to go on with. */
  'RemoteDesktop:EndSetup': { Args: []; Result: IpcResult<true> };
  /** Windows: install (or update) the desktop service. Asks for approval here. */
  'RemoteDesktop:InstallService': { Args: []; Result: IpcResult<RemoteDesktopStatus> };
  /** Windows: remove the desktop service. */
  'RemoteDesktop:RemoveService': { Args: []; Result: IpcResult<RemoteDesktopStatus> };
  /**
   * Install the administrator helper. Asks for an administrator's approval at
   * this machine; answers how things stand once that is over.
   */
  'Elevation:Install': { Args: []; Result: IpcResult<ElevationStatus> };
  /**
   * Remove the administrator helper. Nobody is asked: the helper removes
   * itself, with the rights it is about to give up.
   */
  'Elevation:Remove': { Args: []; Result: IpcResult<ElevationStatus> };
  /** What this app has sent and received so far. The config window asks once a second. */
  'Network:Usage': { Args: []; Result: IpcResult<NetworkUsage> };
}

/** The config window's invoke allowlist (INVOKE_CHANNELS in src/preload.ts). */
export type InvokeChannel = keyof InvokeMap;

/** Invoke channels the overlay windows use, each through its own preload. */
export interface OverlayInvokeMap {
  /** The operator dismissed the identify overlay (Escape or a click). */
  'Identify:Close': { Args: []; Result: IpcResult<true> };
  /** The operator aborted the pending run-on-launch script (Cancel, Escape or Shift). */
  'LaunchCountdown:Cancel': { Args: []; Result: IpcResult<true> };
}

export type OverlayInvokeChannel = keyof OverlayInvokeMap;

/** What the main process pushes to the config window, channel by channel (arguments in order). */
export interface PushMap {
  SetProfile: [Profile: ClientProfile];
  'AppUpdate:Status': [Status: AppUpdateStatus];
  ProcessMonitorStatus: [Status: ProcessMonitorStatus];
  ServerRecoveryStatus: [Status: ServerRecoveryStatus];
  ServerLinkStatus: [Status: ServerLinkStatus];
  ElevationStatus: [Status: ElevationStatus];
  RemoteDesktopStatus: [Status: RemoteDesktopStatus];
}

/** The config window's subscribe allowlist (SUBSCRIBE_CHANNELS in src/preload.ts). */
export type PushChannel = keyof PushMap;

// ---- Bridges ----------------------------------------------------------------

/** `window.API` in the config window (src/preload.ts). */
export interface ClientPreloadAPI {
  Loaded(): Promise<IpcResult<LoadedSnapshot>>;
  GetVersion(): Promise<string>;
  Shutdown(): Promise<IpcResult<true>>;
  Minimise(): Promise<IpcResult<true>>;
  ResetClientFactoryDefaults(): Promise<IpcResult<true>>;
  SetManualServer(Host: string, Port: number): Promise<IpcResult<true>>;
  ClearManualServer(): Promise<IpcResult<true>>;
  CheckForAppUpdates(): Promise<IpcResult<true>>;
  /** Choose the update channel; applies from the next check. */
  SetUpdateChannel(Channel: UpdateChannel): Promise<IpcResult<UpdateChannel>>;
  InstallAppUpdate(): Promise<IpcResult<true>>;
  /** Allow or refuse Live Terminal sessions from the server. */
  SetTerminalAllowed(Allowed: boolean): Promise<IpcResult<boolean>>;
  /** Allow or refuse files moved by the server. */
  SetFileManagementAllowed(Allowed: boolean): Promise<IpcResult<boolean>>;
  /** The folders macOS keeps from this app, once every question is answered. */
  GetBlockedFolders(): Promise<IpcResult<ProtectedFolder[]>>;
  /** Open the page of System Settings where they are given (macOS). */
  OpenFolderPage(): Promise<IpcResult<true>>;
  /** What the server may do with this machine's screen. */
  SetRemoteDesktopMode(Mode: RemoteDesktopMode): Promise<IpcResult<RemoteDesktopStatus>>;
  /** Ask for a permission and open its page of System Settings (macOS). */
  OpenRemoteDesktopPermission(
    Permission: RemoteDesktopPermission,
    Setup: RemoteDesktopSetup
  ): Promise<IpcResult<true>>;
  CheckRemoteDesktop(): Promise<IpcResult<RemoteDesktopStatus>>;
  TestRemoteDesktopPicture(): Promise<IpcResult<true>>;
  RestartForRemoteDesktopSetup(Setup: RemoteDesktopSetup): Promise<IpcResult<true>>;
  EndRemoteDesktopSetup(): Promise<IpcResult<true>>;
  /** Install or update the desktop service (Windows; asks for approval here). */
  InstallRemoteDesktopService(): Promise<IpcResult<RemoteDesktopStatus>>;
  RemoveRemoteDesktopService(): Promise<IpcResult<RemoteDesktopStatus>>;
  OnRemoteDesktopStatus(callback: (status: RemoteDesktopStatus) => void): Unsubscribe;
  /** Install the administrator helper (asks for approval at this machine). */
  InstallAdministratorHelper(): Promise<IpcResult<ElevationStatus>>;
  /** Remove the administrator helper (asks for approval at this machine). */
  RemoveAdministratorHelper(): Promise<IpcResult<ElevationStatus>>;
  /** What this app has sent and received since it started. */
  GetNetworkUsage(): Promise<IpcResult<NetworkUsage>>;
  OnElevationStatus(callback: (status: ElevationStatus) => void): Unsubscribe;
  OnAppUpdateStatus(callback: (status: AppUpdateStatus) => void): Unsubscribe;
  OnProcessMonitorStatus(callback: (status: ProcessMonitorStatus) => void): Unsubscribe;
  OnServerRecoveryStatus(callback: (status: ServerRecoveryStatus) => void): Unsubscribe;
  OnServerLinkStatus(callback: (status: ServerLinkStatus) => void): Unsubscribe;
  SetProfile(callback: (profile: ClientProfile) => void): Unsubscribe;
}

/**
 * Which channel each ClientPreloadAPI method uses: what src/preload.ts
 * implements. Invoke methods answer with InvokeMap[channel]['Result']; the
 * callbacks of subscribe methods receive PushMap[channel].
 */
export interface ClientPreloadChannels {
  Loaded: 'Loaded';
  GetVersion: 'GetVersion';
  Shutdown: 'Shutdown';
  Minimise: 'Minimise';
  ResetClientFactoryDefaults: 'Profile:FactoryReset';
  SetManualServer: 'Profile:SetManualServer';
  ClearManualServer: 'Profile:ClearManualServer';
  CheckForAppUpdates: 'AppUpdate:Check';
  SetUpdateChannel: 'AppUpdate:SetChannel';
  InstallAppUpdate: 'AppUpdate:Install';
  SetTerminalAllowed: 'Terminal:SetAllowed';
  SetFileManagementAllowed: 'FileManagement:SetAllowed';
  GetBlockedFolders: 'FileManagement:BlockedFolders';
  OpenFolderPage: 'FileManagement:OpenFolderPage';
  SetRemoteDesktopMode: 'RemoteDesktop:SetMode';
  OpenRemoteDesktopPermission: 'RemoteDesktop:OpenPermission';
  CheckRemoteDesktop: 'RemoteDesktop:Check';
  TestRemoteDesktopPicture: 'RemoteDesktop:TestPicture';
  RestartForRemoteDesktopSetup: 'RemoteDesktop:RestartForSetup';
  EndRemoteDesktopSetup: 'RemoteDesktop:EndSetup';
  InstallRemoteDesktopService: 'RemoteDesktop:InstallService';
  RemoveRemoteDesktopService: 'RemoteDesktop:RemoveService';
  OnRemoteDesktopStatus: 'RemoteDesktopStatus';
  InstallAdministratorHelper: 'Elevation:Install';
  RemoveAdministratorHelper: 'Elevation:Remove';
  GetNetworkUsage: 'Network:Usage';
  OnElevationStatus: 'ElevationStatus';
  OnAppUpdateStatus: 'AppUpdate:Status';
  OnProcessMonitorStatus: 'ProcessMonitorStatus';
  OnServerRecoveryStatus: 'ServerRecoveryStatus';
  OnServerLinkStatus: 'ServerLinkStatus';
  SetProfile: 'SetProfile';
}

/** `window.IdentifyAPI` in the identify overlay windows (src/identify-preload.ts). */
export interface IdentifyPreloadAPI {
  Close(): Promise<IpcResult<true>>;
}

/** `window.LaunchCountdownAPI` in the launch countdown window (src/launch-countdown-preload.ts). */
export interface LaunchCountdownPreloadAPI {
  Cancel(): Promise<IpcResult<true>>;
}

// ---- Overlay query strings --------------------------------------------------
//
// The overlay windows get their data in the URL the main process loads them
// with, not over IPC. Every value arrives as a string, and a page must treat it
// as untrusted (parse defensively, fall back when it is missing).

/** The machine details the identify overlay shows: the JSON in its `data` parameter. */
export interface IdentifyOverlayDetails {
  /** Empty when unknown. */
  Hostname: string;
  /** Empty when the server sent none; the page then shows the hostname. */
  Nickname: string;
  IPs: string[];
}

/** The identify overlay window's query string (one window per display). */
export interface IdentifyOverlayQuery {
  /** JSON of IdentifyOverlayDetails. */
  data: string;
  /** "Screen <n> (<width>x<height>)", in native pixels. */
  resolutionLabel: string;
  /** The display's 1-based position (matches ClientDisplay.ScreenNumber). */
  screenNumber: string;
}

/** The launch countdown window's query string. */
export interface LaunchCountdownQuery {
  /** The run-on-launch script's name. */
  script: string;
  /** Whole seconds before it runs; the main process holds the real timer. */
  seconds: string;
}
