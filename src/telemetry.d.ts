// Client -> Server telemetry payloads.

import type { MacAddressMap, ScriptsFingerprint } from './common';
import type { Vitals } from './vitals';

/** Payload of the 1s `Heartbeat` event. */
export interface HeartbeatPayload {
  Version: string;
  Vitals: Vitals;
  ScriptsFingerprint: ScriptsFingerprint;
}

/** Payload of the 20s `SystemInfo` event. */
export interface SystemInfoPayload {
  Hostname: string;
  OperatingSystem: string;
  MacAddresses: MacAddressMap;
}

/**
 * A USB device's Windows Plug and Play state (Device Manager's yellow bang).
 * `ErrorCode` is the Configuration Manager problem code: 0 when the device is
 * working, e.g. 10 "cannot start", 28 "drivers not installed", 43 "stopped".
 */
export interface USBDeviceState {
  ErrorCode: number;
  /** Operator-facing description of a non-zero code; null when working. */
  Message: string | null;
}

/**
 * A USB device as formatted by the client's USB monitor.
 * Fields may be `undefined` when WebUSB cannot read a descriptor.
 *
 * `Location`, `FirmwareVersion` and `DeviceState` arrived with ShowTrak Client
 * 3.21.0. A key that is ABSENT means the client cannot report it at all (an
 * older client, or `DeviceState` off Windows); null means it can, but could not
 * for this device this time. Neither is ever a fault.
 */
export interface USBDevice {
  VendorID?: number;
  ProductID?: number;
  ManufacturerName?: string | null;
  ProductName?: string | null;
  SerialNumber?: string | null;
  /**
   * Where it is plugged in: "BUS-PORT[.PORT...]", the path through any hubs, e.g.
   * "1-2.4". BUS is a number on macOS and Linux. On Windows it is the USB
   * controller's PCI address, "PCI0:14.0-3.1" (one "/"-separated hop per bridge),
   * or the raw location path when it has another shape; it never contains "-" or
   * ",". Windows clients before the switch to usb 3.x sent a libusb bus number
   * there instead, so a port guarded under one reads as moved once after it.
   */
  Location?: string | null;
  /** The device's release number (bcdDevice), e.g. "1.23". */
  FirmwareVersion?: string | null;
  /** Windows only. */
  DeviceState?: USBDeviceState | null;
}

/** Source tier used to derive a reboot-stable display identity. */
export type DisplayIdentitySource = 'edid' | 'port' | 'attributes' | 'session';

export interface DisplayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A display as reported by the client's `DisplayList` event. */
export interface ClientDisplay {
  /** Electron runtime handle (NOT reboot-stable). */
  SessionID: string;
  /** 1-based position in Electron's enumeration (matches Identify overlay). */
  ScreenNumber: number;
  /** Reboot-stable identity where possible; falls back to `session:<id>`. */
  DisplayID: string;
  HardwareID: string | null;
  IsStableIdentity: boolean;
  IdentitySource: DisplayIdentitySource;
  Label: string | null;
  Width: number;
  Height: number;
  ScaleFactor: number;
  RefreshRate: number | null;
  Rotation: number;
  Internal: boolean;
  Primary: boolean;
  Bounds: DisplayBounds;
}

/**
 * A single address bound to a network interface. Field names are lower-case
 * because the client passes Node's `os.networkInterfaces()` entries through
 * almost verbatim.
 */
export interface NetworkInterfaceAddress {
  /** `'IPv4'`/`'IPv6'` on Node < 18; may be the number 4/6 on Node >= 18. */
  family: string | number;
  address: string;
  /** Null when the OS did not report one (NetworkMonitor normalizes it away). */
  netmask: string | null;
  cidr: string | null;
  /** Upper-cased by the client; null when the OS did not report one. */
  mac: string | null;
  internal: boolean;
  scopeid: number | null;
  /**
   * Server-side annotation, not sent by the client: whether the address is
   * currently live. Consumers fall back to inspecting `address` when absent.
   */
  active?: boolean;
}

/**
 * A network interface reported by the client's `NetworkInterfaces` event.
 *
 * NOTE: this previously declared PascalCase `Name`/`Address`/`MAC`/`Family`
 * fields plus an index signature. Nothing ever emitted or read those; the
 * client sends `{ name, addresses[] }` and the server's client-info modal reads
 * `iface.name` / `iface.addresses[].address`. The index signature hid the
 * mismatch; the shape below is what actually goes over the wire.
 */
export interface NetworkInterface {
  name: string;
  addresses: NetworkInterfaceAddress[];
  /**
   * The IPv4 default gateway (router) reached through this interface, or null
   * when it has none. ABSENT when the client cannot tell (an older client, or
   * one whose routing table has never been readable), which the server reads
   * as "unknown", never as "no router".
   */
  gateway?: string | null;
}

export interface RunningApplicationItem {
  Name: string;
  Count: number;
  /**
   * Whether the application's windows are answering the operating system.
   * false means hung ("Not Responding"): the process is alive but frozen.
   *
   * ABSENT when the client cannot tell on this platform at all (see
   * `RunningApplicationsCapabilities.Responding`); null when it can, but could
   * not read this application this time. Neither is ever a fault. With several
   * instances, false means at least one of them is hung.
   */
  Responding?: boolean | null;
  /**
   * True when an instance runs with administrator rights the client's own account
   * does not have, so that closing it takes them. Absent otherwise, and on
   * clients that do not control applications.
   */
  Administrator?: boolean;
}

/**
 * What the client's application collector can report on this machine. Sent
 * with every snapshot and delta so the server can say "not available on this
 * operating system" from the client's own word.
 *
 * Absent on clients before 3.27.0, which report neither.
 */
export interface RunningApplicationsCapabilities {
  /** Hung-application detection (Windows: the window manager's verdict). */
  Responding: boolean;
  /** Which application owns the focused window. */
  Foreground: boolean;
  /**
   * The client answers `ControlApplication`. Absent on clients before 3.32.1,
   * which have no handler for it.
   */
  Control?: boolean;
}

/**
 * `stop` asks the application to close, as its own close button or Quit does, and
 * never forces it. `force-stop` ends it at once, and what is unsaved in it is
 * lost. `restart` is a `stop` and, once it has closed, a `start`.
 */
export type ApplicationAction = 'start' | 'stop' | 'force-stop' | 'restart';

/** Server -> client request to start or stop one application, all its instances. */
export interface ApplicationControlRequest {
  /**
   * As the client reported it. Never a path or a command: what is started is what
   * the client itself saw running under that name, without its arguments.
   */
  Name: string;
  Action: ApplicationAction;
}

export interface ApplicationControlResult {
  Success: boolean;
  /** Set when `Success` is false, in words for the operator. */
  Error: string | null;
  /**
   * True when it was asked to close (`stop`, `restart`) and had not after the time
   * it was given: it is still open, and may be asking about unsaved work.
   */
  StillRunning?: boolean;
}

/**
 * Health of the client's running-applications collector.
 *
 * NOTE: previously declared `'unsupported' | 'permission'`, neither of which the
 * client ever emits; the real states are the four below, set by
 * ProcessMonitor's `setStatus`/`classifyCollectionError`. The union was widened
 * with `| string`, which stopped the mismatch from being visible.
 */
export type RunningApplicationsState = 'unknown' | 'ok' | 'error' | 'permission_denied';

export interface RunningApplicationsStatus {
  State: RunningApplicationsState;
  Message: string | null;
  Platform?: string;
}

/** Payload of the 20s `RunningApplications` event. */
export interface RunningApplicationsSnapshot {
  SampledAt: number;
  TotalCount: number;
  Truncated: boolean;
  Items: RunningApplicationItem[];
  Status: RunningApplicationsStatus;
  /** Present and `true` when the app set is unchanged (Items omitted). */
  NoChanges?: boolean;
  /**
   * Name of the application that owns the focused window, matching an `Items`
   * entry's `Name` where it is listed. ABSENT when the client cannot report it
   * (see `Capabilities.Foreground`); null when nothing is focused or the owner
   * could not be read.
   */
  Foreground?: string | null;
  Capabilities?: RunningApplicationsCapabilities;
}

// --- Audio devices -----------------------------------------------------------
//
// Reported as a full snapshot on every change and on a short keepalive. An audio
// rig has a handful of endpoints, so a whole snapshot is a few hundred bytes and
// a delta protocol would buy nothing but a second code path.

/** Which way audio flows through an endpoint. */
export type AudioDirection = 'input' | 'output';

/** How a device is attached, as far as the operating system will say. */
export type AudioTransport =
  | 'builtin'
  | 'usb'
  | 'bluetooth'
  | 'hdmi'
  | 'displayport'
  | 'thunderbolt'
  | 'firewire'
  | 'pci'
  | 'network'
  | 'virtual'
  | 'aggregate'
  | 'airplay'
  | 'unknown';

/** The OS facility the client read audio devices through. */
export type AudioBackend = 'coreaudio' | 'wasapi' | 'pulseaudio' | 'alsa';

/**
 * One audio endpoint: a single direction of a single device.
 *
 * A duplex interface (one with both inputs and outputs) is reported as TWO
 * endpoints. That is how Windows and PulseAudio model audio natively, and it
 * keeps "the default input" and "the default output" independent; on macOS the
 * client splits each device itself to match.
 */
export interface AudioEndpoint {
  /**
   * Stable across reboots where the platform allows: the MMDevice id on
   * Windows, the sink/source name on PulseAudio. macOS exposes no device UID to
   * the client, so there it is derived from the direction, manufacturer and name
   * (plus an ordinal when two devices share all three).
   */
  EndpointID: string;
  Direction: AudioDirection;
  Name: string;
  Manufacturer: string | null;
  /** Null when the platform does not report it (see AudioCapabilities). */
  Transport: AudioTransport | null;
  /** Channel count in this endpoint's direction. */
  Channels: number | null;
  /** Nominal sample rate in Hz. */
  SampleRate: number | null;
  /** Whether this is the operating system's default for its direction. */
  IsDefault: boolean;
  /** Level, 0-100 (PulseAudio can report boost above 100). Null when unreadable. */
  Volume: number | null;
  Muted: boolean | null;
}

/**
 * How far a level or mute reading reaches on a platform: every endpoint, only
 * the current default endpoint for that direction, or nothing at all.
 *
 * A level that can be read can also be set remotely; the scope is the same.
 */
export type AudioControlScope = 'device' | 'default' | 'none';

/**
 * What the client's platform can actually report. Sent with every snapshot so
 * the server can say "not available on this operating system" from the
 * client's own word, rather than from a table that drifts from the client.
 */
export interface AudioCapabilities {
  DefaultDevice: boolean;
  Channels: boolean;
  SampleRate: boolean;
  Transport: boolean;
  InputVolume: AudioControlScope;
  OutputVolume: AudioControlScope;
  InputMute: AudioControlScope;
  OutputMute: AudioControlScope;
}

/**
 * Health of the client's audio collector. `unsupported` means no backend works
 * on this machine at all (no audio stack the client knows how to read).
 */
export type AudioMonitorState = 'unknown' | 'ok' | 'error' | 'unsupported';

export interface AudioMonitorStatus {
  State: AudioMonitorState;
  Message: string | null;
  /** Node's `process.platform` on the client. */
  Platform: string;
  /** Null until a backend has answered (and while none can). */
  Backend: AudioBackend | null;
}

/** Payload of the `AudioDevices` event. */
export interface AudioDevicesSnapshot {
  SampledAt: number;
  Endpoints: AudioEndpoint[];
  Status: AudioMonitorStatus;
  Capabilities: AudioCapabilities;
}

/** Server -> client request to change one endpoint's level and/or mute. */
export interface AudioLevelRequest {
  EndpointID: string;
  /** 0-100. Omitted to leave the level alone. */
  Volume?: number;
  /** Omitted to leave the mute state alone. */
  Muted?: boolean;
}

export interface AudioLevelResult {
  Success: boolean;
  Error: string | null;
}

// --- Incremental telemetry (deltas) ----------------------------------------
//
// The full-list events above remain the authority: they are sent on connect and
// on a slow resync, and a server applies one by REPLACING its stored state. The
// delta events below carry only what changed between two samples, so a change
// can be reported the moment it is observed without resending an entire list.
//
// A delta is only ever emitted to a server that advertised `Deltas` in its
// ServerCapabilities. Against an older server the client keeps sending a full
// list on every change instead, so the feature degrades to the previous
// behaviour rather than going silent.
//
// Deltas are never sent with `volatile`: a dropped delta would leave the server
// silently wrong until the next resync, which is exactly what the full-list
// authority is there to bound.

/** Delta for the `NetworkInterfaceDelta` event. Interfaces are keyed by `name`. */
export interface NetworkInterfaceDelta {
  Added: NetworkInterface[];
  /** Names of interfaces that disappeared. */
  Removed: string[];
  /** Interfaces still present whose address set changed. */
  Changed: NetworkInterface[];
}

/** Delta for the `DisplayDelta` event. Displays are keyed by `DisplayID`. */
export interface DisplayDelta {
  Added: ClientDisplay[];
  /** DisplayIDs of displays that disappeared. */
  Removed: string[];
  /** Displays still present whose reported configuration changed. */
  Changed: ClientDisplay[];
}

/**
 * Delta for the `ApplicationDelta` event. Applications are keyed by their
 * case-insensitive name.
 *
 * The counters travel with the delta because the server's view reports them
 * directly, and recomputing them from a partial list would be wrong.
 */
export interface ApplicationDelta {
  Started: RunningApplicationItem[];
  /** Names of applications that are no longer running. */
  Stopped: string[];
  /** Applications still running whose process count changed. */
  Changed: RunningApplicationItem[];
  SampledAt: number;
  TotalCount: number;
  Truncated: boolean;
  Status: RunningApplicationsStatus;
  /**
   * The focused application, carried on every delta (it changes far more often
   * than the application set). Same meaning as the snapshot's field; absent
   * when the client cannot report it.
   */
  Foreground?: string | null;
  Capabilities?: RunningApplicationsCapabilities;
}

// --- Power and temperatures --------------------------------------------------
//
// Both are small full snapshots, sent on connect, on every change and on a slow
// keepalive. Absent on clients before 3.27.0: the server reads "no report" as
// "cannot tell", never as a fault.

/**
 * Health of one of the client's optional collectors. `unsupported` means this
 * machine cannot report the domain at all (no battery API, no readable sensor),
 * which the UI shows as "not available" rather than as a fault.
 */
export type CollectorState = 'unknown' | 'ok' | 'error' | 'unsupported';

export interface CollectorStatus {
  State: CollectorState;
  Message: string | null;
  /** Node's `process.platform` on the client. */
  Platform: string;
  /** The facility that answered, e.g. "wmi", "pmset", "sysfs". Null until one has. */
  Backend: string | null;
}

/** The machine's internal battery. */
export interface BatteryStatus {
  /** Charge, 0-100. Null when unreadable. */
  Percent: number | null;
  /** Charging from mains. Null when the platform does not say. */
  Charging: boolean | null;
  /** Estimated minutes of runtime left while discharging; null otherwise. */
  TimeRemainingMinutes: number | null;
}

/** Payload of the `PowerStatus` event. */
export interface PowerStatusSnapshot {
  SampledAt: number;
  Status: CollectorStatus;
  /** Null when the machine has no battery (a desktop) or it cannot be read. */
  Battery: BatteryStatus | null;
  /** Running from battery rather than mains. Null when unknown. */
  OnBattery: boolean | null;
  /**
   * When the operating system last went to sleep and last woke, as observed by
   * the client process (ms since epoch). Null until it has happened once while
   * the client was running. A suspend is reported best-effort before the
   * machine sleeps; the resume is always reported once the client reconnects.
   */
  LastSuspendAt: number | null;
  LastResumeAt: number | null;
}

/** What a temperature sensor measures. */
export type TemperatureSensorKind = 'cpu' | 'gpu' | 'system' | 'storage' | 'battery' | 'other';

export interface TemperatureSensor {
  /** Stable within a machine, e.g. "CPU Package", "GPU 0", "acpitz". */
  Name: string;
  Kind: TemperatureSensorKind;
  Celsius: number;
}

/**
 * The operating system's own verdict on thermal pressure. macOS reports this
 * (and no temperatures without administrator tools); elsewhere it is null.
 * `serious` and `critical` mean the machine is throttling to cool down.
 */
export type ThermalState = 'nominal' | 'fair' | 'serious' | 'critical';

/** Payload of the `Temperatures` event. */
export interface TemperaturesSnapshot {
  SampledAt: number;
  Status: CollectorStatus;
  /** Empty when no sensor is readable; `Status` then says why. */
  Sensors: TemperatureSensor[];
  ThermalState: ThermalState | null;
}

// --- Storage -----------------------------------------------------------------
//
// A full snapshot of the mounted volumes, sent on connect, whenever a volume
// appears, disappears or changes state, when free space moves by a meaningful
// step, and on a slow keepalive. Absent on clients before 3.28.0: the server
// reads "no report" as "cannot tell", never as a fault.

/** How a volume is attached to the machine. */
export type StorageVolumeKind = 'internal' | 'external' | 'network' | 'unknown';

/**
 * The drive's own verdict on itself: SMART status on macOS, the volume's
 * HealthStatus on Windows. `warning` means the operating system wants the
 * volume scanned or repaired; `failing` means the drive reports itself failing.
 */
export type StorageHealth = 'ok' | 'warning' | 'failing';

export interface StorageVolume {
  /**
   * Where the volume is mounted ("/", "/Volumes/Media", "/mnt/media") or its
   * drive ("D:") on Windows. Stable while the volume stays mounted where it is,
   * which is why it is the volume's identity.
   */
  MountPoint: string;
  /** The volume's label ("Macintosh HD", "MEDIA"). Null when it has none. */
  Name: string | null;
  /** "apfs", "NTFS", "ext4", "smbfs", etc. Null when unknown. */
  FileSystem: string | null;
  Kind: StorageVolumeKind;
  /** Capacity in bytes. */
  TotalBytes: number;
  /**
   * Bytes free for the client's user to write (what `df` calls Available).
   * On APFS this is the free space of the whole container, as Finder shows it.
   */
  FreeBytes: number;
  /** Mounted read-only. Null when the platform cannot say. */
  ReadOnly: boolean | null;
  /** Null when the drive does not report a verdict (or the platform cannot read it). */
  Health: StorageHealth | null;
}

/** Payload of the `StorageVolumes` event. */
export interface StorageSnapshot {
  SampledAt: number;
  Status: CollectorStatus;
  Volumes: StorageVolume[];
}

// --- Services ----------------------------------------------------------------
//
// The machine's background services: Windows services, systemd units, launchd
// daemons and agents. Reported in full on connect and on a slow resync, and as a
// `ServiceDelta` in between. Only sent to a server that says `Services` in its
// `GetServerCapabilities` reply, which also accepts the delta.

/**
 * What a service is doing. `running` includes a systemd unit that did its work
 * and stays active ("active (exited)"). `failed` is systemd's failed, and a
 * launchd job or Windows service that is stopped after ending in an error.
 * `unknown` is a service whose state could not be read; it is never a fault.
 */
export type ServiceState =
  'running' | 'stopped' | 'starting' | 'stopping' | 'paused' | 'failed' | 'unknown';

/** When the system starts a service by itself. */
export type ServiceStartup = 'automatic' | 'delayed' | 'manual' | 'disabled';

/**
 * Whose service it is: the machine's (Windows services, systemd system units,
 * LaunchDaemons) or the signed-in account's (systemd user units, LaunchAgents).
 */
export type ServiceScope = 'system' | 'user';

export interface ClientService {
  /**
   * The system's own name: "Spooler", "cron.service", "com.example.agent". A
   * service is identified by its scope and its case-insensitive name.
   */
  Name: string;
  Scope: ServiceScope;
  /** What the system calls it on screen ("Print Spooler"); null when it has nothing but its name. */
  DisplayName: string | null;
  State: ServiceState;
  /** Null when it could not be read. */
  Startup: ServiceStartup | null;
  /** Main process, null when it has none or it is not known. Not a change by itself. */
  Pid: number | null;
  /** How it last ended, where the system says. Null otherwise. */
  ExitCode: number | null;
  /** Comes with the operating system (Apple's launchd jobs). Lets a list leave out hundreds of them. */
  BuiltIn?: boolean;
  /**
   * The system hides (part of) this service from an ordinary account, and it
   * was not read with administrator rights. `State` is then 'unknown' unless
   * that much could be read.
   */
  NeedsAdministrator?: boolean;
}

/**
 * How the client got at services an ordinary account may not read.
 *   - `not-needed`     nothing on this machine is hidden from it
 *   - `used`           read with administrator rights (the helper, or the client
 *                      itself runs as administrator)
 *   - `not-installed`  some need them, and the administrator helper is not installed
 *   - `start-failed`   some need them, and the helper is installed but would not start
 *   - `unsupported`    some need them, and this machine has no way to get them
 *
 * Unlike a script run as administrator this does not depend on the connection
 * being encrypted: the client decides what is read, not the server.
 */
export type ServiceAdministratorAccess =
  'not-needed' | 'used' | 'not-installed' | 'start-failed' | 'unsupported';

/** Payload of the `Services` event: every service, replacing what was known. */
export interface ServicesSnapshot {
  SampledAt: number;
  /** `Backend`: "windows", "systemd" or "launchd". `unsupported` where there is none of them. */
  Status: CollectorStatus;
  Administrator: ServiceAdministratorAccess;
  /** Empty when `Status.State` is not 'ok', which never reads as "no services". */
  Items: ClientService[];
  /** The list was cut off at the client's limit. */
  Truncated: boolean;
}

/** Payload of the `ServiceDelta` event. Also the keepalive, with both lists empty. */
export interface ServiceDelta {
  SampledAt: number;
  Status: CollectorStatus;
  Administrator: ServiceAdministratorAccess;
  /** Services that are new or differ, whole. */
  Changed: ClientService[];
  /** Services that no longer exist. */
  Removed: Pick<ClientService, 'Name' | 'Scope'>[];
}

export type ServiceAction = 'start' | 'stop' | 'restart';

/** Server -> client request to start, stop or restart one service. */
export interface ServiceControlRequest {
  /** As the client reported it: the name of a service in its own list, nothing else. */
  Name: string;
  Scope: ServiceScope;
  Action: ServiceAction;
}

export interface ServiceControlResult {
  Success: boolean;
  /** Set when `Success` is false, in words for the operator. */
  Error: string | null;
}

/**
 * What a server tells a client it understands, in reply to
 * `GetServerCapabilities`.
 *
 * A server that predates this event never invokes the acknowledgement at all,
 * which is the signal the client uses to stay on full lists, so the absence of
 * a reply is meaningful and must not be given a default.
 */
export interface ServerCapabilities {
  /** Whether the server accepts the `*Delta` events. */
  Deltas: boolean;
  /**
   * Whether the server accepts `ScriptExecutionOutput` (a running script's
   * console). Absent on older servers, which the client must not send it to.
   */
  ExecutionOutput?: boolean;
  /**
   * The encrypted transport this server offers (Server 3.38.0+). Absent on
   * older servers and on a plain connection to a server with client encryption
   * switched off; the client then stays on the connection it has.
   */
  Secure?: SecureTransportOffer | null;
  /**
   * Whether the server understands the Live Terminal events (Server 3.38.0+).
   * A client reports `TerminalAvailability` only to a server that says so.
   */
  Terminal?: boolean;
  /**
   * Whether the server understands administrator rights on a client (Server
   * 3.38.0+): `ElevationAvailability`, and a script run as administrator. A
   * client reports `ElevationAvailability` only to a server that says so.
   */
  Elevation?: boolean;
  /**
   * Whether the server understands the Remote Desktop events (Server 3.38.1+).
   * A client reports `RemoteDesktopAvailability` only to a server that says so.
   */
  RemoteDesktop?: boolean;
  /**
   * Whether the server understands the file transfer events (Server 3.38.1+). A
   * client reports `FileTransferAvailability` only to a server that says so.
   */
  FileTransfer?: boolean;
  /**
   * Whether the server accepts `Services` and `ServiceDelta`. A client looks at
   * its services only for a server that says so.
   */
  Services?: boolean;
}

/**
 * How a client may encrypt its connection to this server.
 *
 * The server answers TLS on the same port as plain HTTP, with a self-signed
 * certificate it generated for itself. A client pins that exact certificate
 * (the first time it is offered, or at adoption) and from then on connects over
 * TLS and accepts nothing else. Sent in the `GetServerCapabilities` reply, with
 * `Adopt`, and as `SecurePolicy` when the operator changes the setting.
 */
export interface SecureTransportOffer {
  /** The server's certificate, PEM encoded. */
  Certificate: string;
  /**
   * The server refuses adopted clients that do not encrypt. A client that has
   * seen this over a verified connection never falls back to plain HTTP.
   */
  Required: boolean;
  /**
   * Client encryption is switched off on the server. Only ever sent over an
   * encrypted connection, to tell a client that pinned earlier to go back to
   * plain HTTP; a plain connection is simply offered nothing.
   */
  Disabled?: boolean;
}

/** Payload of the `Adopt` event (Server 3.38.0+; older servers send none). */
export interface AdoptPayload {
  Secure?: SecureTransportOffer | null;
}
