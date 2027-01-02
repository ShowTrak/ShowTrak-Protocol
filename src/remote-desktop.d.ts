// Remote Desktop: seeing, and when asked controlling, one monitor of a client
// from ShowTrak Server (Server 3.38.1+, Client 3.32.1+).
//
// The two sides find each other the way the Live Terminal does (./terminal):
//
//   1. The server says `RemoteDesktop: true` in its `GetServerCapabilities` reply.
//   2. A client that has the feature answers with `RemoteDesktopAvailability`, on
//      connect and whenever the answer changes.
//   3. The server only sends `RemoteDesktopOpen` and `RemoteDesktopStill` to a
//      client that said `Available`.
//
// A live session does not travel on the client's main connection: one large
// frame on a slow link would hold its pings up, and the client would be shown as
// offline. `RemoteDesktopOpen` carries a one-time token, and the client's picture
// source answers by opening a WebSocket of its own to the same port, over TLS,
// held to the same pinned certificate, at REMOTE_DESKTOP_STREAM_PATH. What is said
// on that connection is in docs/remote-desktop.md; its messages are typed below.
//
// A still (for the wall of tiles) is one small JPEG, pulled by the server when it
// wants one. The client keeps no subscription and no timer.

/** Identifies one live session. Chosen by the server; unique per server run. */
export type RemoteDesktopSessionID = string;

/**
 * The client's own preference (RemoteDesktop.json).
 *   - `control`  the server may see the screen and take control
 *   - `view`     the server may only see it
 *   - `off`      neither
 *
 * Until somebody chooses, it is `off` where something has to be approved at the
 * machine first (macOS, Windows), and `control` elsewhere. The server hears of
 * both as `disabled`: never turned on, and turned off, are the same to it.
 */
export type RemoteDesktopMode = 'control' | 'view' | 'off';

/**
 * Why a client that knows the feature cannot show its screen right now.
 *   - `disabled`     off in the client's own preferences, or never turned on there
 *   - `unencrypted`  the connection to the server is not encrypted
 *   - `permission`   macOS: screen recording has not been allowed for the client
 *   - `wayland`      Linux: a Wayland session, which only shows its screen to a
 *                    program somebody at the machine has approved each time
 *   - `unsupported`  a part it needs is missing on this machine
 */
export type RemoteDesktopUnavailableReason =
  'disabled' | 'unencrypted' | 'permission' | 'wayland' | 'unsupported';

/**
 * Why the screen can be seen and not controlled.
 *   - `view-only`    the client's own preference
 *   - `permission`   macOS: Accessibility has not been allowed for the client
 *   - `unsupported`  the native part is missing on this machine
 */
export type RemoteDesktopControlBlock = 'view-only' | 'permission' | 'unsupported';

/**
 * Windows only: whether UAC prompts and the lock screen can be seen and
 * controlled, which takes the desktop service (installed once, with approval).
 */
export type RemoteDesktopSecureDesktop = 'available' | 'not-installed' | 'update-needed';

/** Sent by the client: what it offers on this connection. */
export interface RemoteDesktopAvailability {
  Available: boolean;
  /** Set when `Available` is false. */
  Reason?: RemoteDesktopUnavailableReason | null;
  /** Whether control can be taken. Always false when not available. */
  Control: boolean;
  /** Set when `Available` is true and `Control` is false. */
  ControlReason?: RemoteDesktopControlBlock | null;
  /** Null or absent where there is no such thing (macOS, Linux). */
  SecureDesktop?: RemoteDesktopSecureDesktop | null;
}

/** A ceiling on size, rate and bandwidth. The figures are in docs/remote-desktop.md. */
export type RemoteDesktopPreset = 'sharp' | 'balanced' | 'low' | 'minimal';

/** What the operator picks: a preset, or `auto`, which the server moves between them. */
export type RemoteDesktopQuality = RemoteDesktopPreset | 'auto';

/** Which monitor. */
export interface RemoteDesktopDisplay {
  /** `ClientDisplay.ScreenNumber`: the number Identify paints. */
  ScreenNumber: number;
  /**
   * `ClientDisplay.SessionID` of the same monitor. Looked for first: the numbers
   * move up when a monitor is unplugged between the report and the request.
   */
  SessionID?: string | null;
}

/** What the server asks for when opening a live session. */
export interface RemoteDesktopOpenRequest {
  SessionID: RemoteDesktopSessionID;
  /** Presented once on the stream connection. Good for one connection, briefly. */
  Token: string;
  Display: RemoteDesktopDisplay;
  Preset: RemoteDesktopPreset;
}

/** The client's answer: its picture source is starting, or why not. */
export type RemoteDesktopOpenResult = { Ok: true } | { Ok: false; Error: string };

/** How a session ended, sent by the client with `RemoteDesktopExit`. */
export interface RemoteDesktopExitInfo {
  /**
   * `closed`, `replaced`, `disabled`, `ended-on-client`, `client-disconnected`,
   * `display-changed`, `permission`, or `failed`.
   */
  Reason: string;
  /** What went wrong, for `failed`. One sentence. */
  Error?: string | null;
}

/** The server asks for one picture of one monitor. */
export interface RemoteDesktopStillRequest {
  Display: RemoteDesktopDisplay;
  /** The picture fits in this many pixels, keeping its shape. */
  MaxWidth: number;
  MaxHeight: number;
  /** JPEG quality, 1 to 100. */
  Quality: number;
  /** `Hash` of the picture the server already has, or null. */
  Since?: string | null;
}

export type RemoteDesktopStillResult =
  | {
      Ok: true;
      Hash: string;
      /** JPEG bytes. Null when the picture is still the one named by `Since`. */
      Image: Uint8Array | null;
      Width: number;
      Height: number;
    }
  | { Ok: false; Error: string };

// --- On the stream connection (docs/remote-desktop.md) -----------------------------

/** Pixels of the monitor being shown, and of the picture it is sent as. */
export interface RemoteDesktopStreamConfig {
  type: 'config';
  /** WebCodecs codec string, e.g. `avc1.640028`. The stream is Annex B. */
  codec: string;
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
  /** For the operator's information: what compresses it, e.g. `NVIDIA H.264 Encoder MFT`. */
  encoder?: string | null;
  hardware?: boolean | null;
}

/**
 * Which desktop Windows is showing. `secure` is a UAC prompt, the lock screen or
 * the sign-in screen; `visible` says whether this session can show it.
 */
export interface RemoteDesktopStreamState {
  type: 'state';
  desktop: 'normal' | 'secure';
  visible: boolean;
  /**
   * A program that runs as administrator is in front, and Windows drops all input
   * of a session that does not. Absent means no.
   */
  elevated?: boolean;
}

/** Whether input is being replayed now, sent in answer to `control` and on any change. */
export interface RemoteDesktopStreamControl {
  type: 'control';
  on: boolean;
  /** Why it is off, when it was asked for. */
  reason?: RemoteDesktopControlBlock | null;
}

/** Once a second while frames are being sent. */
export interface RemoteDesktopStreamStats {
  type: 'stats';
  /** Frames sent, and frames left out because the link was behind, since the last. */
  sent: number;
  skipped: number;
  /** Milliseconds of capture and compression per frame, on average. */
  encodeMs: number;
}

/** The session is over; the reason is a `RemoteDesktopExitInfo.Reason`. */
export interface RemoteDesktopStreamBye {
  type: 'bye';
  reason: string;
  error?: string | null;
}

/** JSON (text) messages from the client's picture source to the server. */
export type RemoteDesktopSourceMessage =
  | RemoteDesktopStreamConfig
  | RemoteDesktopStreamState
  | RemoteDesktopStreamControl
  | RemoteDesktopStreamStats
  | RemoteDesktopStreamBye;

/** `b`: 0 left, 1 middle, 2 right, 3 back, 4 forward, as in `MouseEvent.button`. */
export type RemoteDesktopInputEvent =
  /** Move. `x` and `y` are fractions (0 to 1) of the monitor being shown. */
  | { t: 'm'; x: number; y: number }
  /** A button goes down (`d`) or up, at a position. */
  | { t: 'b'; b: number; d: boolean; x: number; y: number }
  /** Wheel, in notches; positive is down and right, as in `WheelEvent`. Fractions allowed. */
  | { t: 'w'; dx: number; dy: number }
  /** A physical key, by `KeyboardEvent.code`. A held key repeats by sending `d: true` again. */
  | { t: 'k'; c: string; d: boolean }
  /** Text typed as text, whatever the keyboard layout (paste). */
  | { t: 'x'; s: string };

/** JSON (text) messages from the server to the client's picture source. */
export type RemoteDesktopSinkMessage =
  /** The operator's window has drawn this frame. */
  | { type: 'ack'; seq: number }
  | { type: 'preset'; preset: RemoteDesktopPreset }
  /** At most this many frames a second for now; null: as many as the preset has. */
  | { type: 'rate'; fps: number | null }
  /** The decoder needs a frame it can start from. */
  | { type: 'keyframe' }
  /** Take or let go of control. Letting go releases every key and button held. */
  | { type: 'control'; on: boolean }
  | { type: 'input'; events: RemoteDesktopInputEvent[] }
  /** Ctrl+Alt+Del. Windows, with the desktop service, while in control. */
  | { type: 'sas' }
  | { type: 'stop' };

// --- What the server's desktop UI sees (Electron preload boundary) ----------------

/** Why the server will not show a client's screen, for the UI to explain. */
export type RemoteDesktopBlockReason =
  /** Switched off in the server's settings. */
  | 'feature-disabled'
  | 'offline'
  /** The client predates the feature (or is not a ShowTrak Client at all). */
  | 'client-too-old'
  | 'client-disabled'
  | 'unencrypted'
  | 'permission'
  | 'wayland'
  | 'unsupported';

/** Per-client state on `ClientView`. */
export interface ClientRemoteDesktopView {
  /** True when a session could be opened right now. */
  Available: boolean;
  /** Set when `Available` is false. */
  Reason: RemoteDesktopBlockReason | null;
  Control: boolean;
  ControlReason: RemoteDesktopControlBlock | null;
  SecureDesktop: RemoteDesktopSecureDesktop | null;
  /** True while a live session is open on this client. */
  Active: boolean;
  /**
   * The server is showing this client in a window of its own. Absent means no. One
   * at most for each client, and it stays when its session ends.
   */
  Popout?: boolean;
}

/**
 * How closely a session is being watched: its window is the one being worked in, it is
 * another one that can be seen, or it cannot be seen at all.
 */
export type RemoteDesktopAttention = 'active' | 'background' | 'hidden';

export interface RemoteDesktopOpenOptions {
  /** `ClientDisplay.ScreenNumber`. The primary monitor when omitted. */
  ScreenNumber?: number | null;
  Quality?: RemoteDesktopQuality | null;
}

/** What opening a session returns to the UI. */
export interface RemoteDesktopSessionView {
  SessionID: RemoteDesktopSessionID;
  UUID: string;
  ScreenNumber: number;
  Quality: RemoteDesktopQuality;
  Control: boolean;
  ControlReason: RemoteDesktopControlBlock | null;
  SecureDesktop: RemoteDesktopSecureDesktop | null;
}

/** A session that was open in one window and goes on in another. */
export interface RemoteDesktopTakenOver extends RemoteDesktopSessionView {
  /** The operator is in control, or has asked for it: a `control` event says which. */
  InControl: boolean;
}

/** Pushed to the UI: one compressed frame, in order. */
export interface RemoteDesktopFramePush {
  SessionID: RemoteDesktopSessionID;
  Seq: number;
  /** Decoding can start here. */
  Key: boolean;
  /** Microseconds, on the client's clock. */
  Timestamp: number;
  Data: Uint8Array;
}

/** Pushed to the UI: anything else the session says while it is open. */
export type RemoteDesktopEventPush = { SessionID: RemoteDesktopSessionID } & (
  | { Type: 'config'; Config: RemoteDesktopStreamConfig }
  | { Type: 'state'; State: RemoteDesktopStreamState }
  | { Type: 'control'; On: boolean; Reason: RemoteDesktopControlBlock | null }
  /** The preset in force: what was picked, or what `auto` has moved to. */
  | { Type: 'preset'; Preset: RemoteDesktopPreset; Quality: RemoteDesktopQuality }
  /** Once a second: what the session is using. */
  | { Type: 'stats'; Fps: number; Kbps: number; LatencyMs: number | null }
);

/** Pushed to the UI when a session is over, for any reason. */
export interface RemoteDesktopExitPush {
  SessionID: RemoteDesktopSessionID;
  /**
   * A `RemoteDesktopExitInfo.Reason`, or `window-closed`, `server-closed`,
   * `feature-disabled`, `client-removed`; or `moved`, when the session goes on in
   * another window and is over for this one only.
   */
  Reason: string;
  Error: string | null;
}

/** What the wall is showing now: replaces what it asked for before. */
export interface RemoteDesktopWallRequest {
  Tiles: { UUID: string; ScreenNumber?: number | null }[];
  /** Milliseconds between two pictures of one client: 100 to 30000. */
  IntervalMs: number;
  /** Pixels a tile is drawn at. */
  MaxWidth: number;
  MaxHeight: number;
}

/** Pushed to the wall: a new picture of a client, or why there is none. */
export type RemoteDesktopStillPush =
  | {
      UUID: string;
      ScreenNumber: number;
      Image: Uint8Array;
      Width: number;
      Height: number;
      At: number;
      Error: null;
    }
  | { UUID: string; ScreenNumber: number | null; Image: null; At: number; Error: string };
