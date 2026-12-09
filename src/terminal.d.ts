// Live Terminal: an interactive shell on a client machine, driven from ShowTrak
// Server (Server 3.38.0+, Client 3.32.0+).
//
// How the two sides find each other, so that neither ever speaks to a version
// that does not understand it:
//
//   1. The server says `Terminal: true` in its `GetServerCapabilities` reply.
//   2. A client that has a terminal answers with `TerminalAvailability`, on
//      connect and whenever what it can offer changes. A client that predates
//      the feature never sends it, and the server treats it as having none.
//   3. The server only sends `TerminalOpen` to a client that said `Available`.
//
// A session is one shell. It is opened by the server, carried on the client's
// existing connection, and ends when the shell exits, the server closes it, or
// that connection drops. Everything typed crosses the wire, passwords included,
// so a client only offers a terminal on an encrypted connection.

/** Identifies one session. Chosen by the server; unique per server run. */
export type TerminalSessionID = string;

/** A shell the client can start. `ID` is what `TerminalOpen` names. */
export interface TerminalShell {
  /** Stable identifier, e.g. `default`, `powershell`, `cmd`, `bash`. */
  ID: string;
  /** What to call it in a picker, e.g. `PowerShell`. */
  Label: string;
  /**
   * True when what this starts has, or asks for, administrator rights: a root
   * shell through `sudo`, or any shell of a client that is itself running as
   * root or elevated. Left out otherwise. The server never opens one of these
   * unless the operator chose it, and records that it did.
   */
  Elevated?: boolean;
}

/**
 * Why a client that knows about the terminal cannot offer one right now.
 *   - `disabled`       switched off in the client's own preferences
 *   - `unencrypted`    the connection to the server is not encrypted
 *   - `unsupported`    the terminal component did not load on this machine
 */
export type TerminalUnavailableReason = 'disabled' | 'unencrypted' | 'unsupported';

/** Sent by the client: whether it can open a terminal, and with which shells. */
export interface TerminalAvailability {
  Available: boolean;
  /** Set when `Available` is false. */
  Reason?: TerminalUnavailableReason | null;
  /** The first is the default. Empty when not available. */
  Shells: TerminalShell[];
}

/** What the server asks for when opening a session. */
export interface TerminalOpenRequest {
  SessionID: TerminalSessionID;
  /** A `TerminalShell.ID` the client offered; its default when omitted. */
  Shell?: string | null;
  Cols: number;
  Rows: number;
}

/** The client's answer to `TerminalOpen`. */
export type TerminalOpenResult = { Ok: true; Shell: TerminalShell } | { Ok: false; Error: string };

/** How a session ended, sent by the client with `TerminalExit`. */
export interface TerminalExitInfo {
  /** The shell's exit code, or null when it did not exit by itself. */
  ExitCode: number | null;
  /** The signal that ended it (POSIX), or null. */
  Signal: number | null;
  /** Set when the client ended the session itself (e.g. `disabled`). */
  Reason?: string | null;
}

// --- What the server's desktop UI sees (Electron preload boundary) ----------------

/** Why the server will not open a terminal on a client, for the UI to explain. */
export type TerminalBlockReason =
  /** Switched off in the server's settings. */
  | 'feature-disabled'
  | 'offline'
  /** The client predates the feature (or is not a ShowTrak Client at all). */
  | 'client-too-old'
  | 'client-disabled'
  | 'unencrypted'
  | 'unsupported';

/** Per-client terminal state on `ClientView`. */
export interface ClientTerminalView {
  /** True when a session could be opened right now. */
  Available: boolean;
  /** Set when `Available` is false. */
  Reason: TerminalBlockReason | null;
  Shells: TerminalShell[];
  /** True while a session is open on this client. */
  Active: boolean;
}

/** What opening a session returns to the UI. */
export interface TerminalSessionView {
  SessionID: TerminalSessionID;
  UUID: string;
  Shell: TerminalShell;
}

/** Pushed to the UI: output of a session, in order. */
export interface TerminalOutputPush {
  SessionID: TerminalSessionID;
  Data: string;
}

/** Pushed to the UI when a session is over, for any reason. */
export interface TerminalExitPush {
  SessionID: TerminalSessionID;
  ExitCode: number | null;
  Signal: number | null;
  /**
   * Set when it did not end by the shell exiting: `closed` (by the operator),
   * `window-closed`, `server-closed`, `client-disconnected`, `feature-disabled`,
   * `replaced`, or what the client gave as its reason.
   */
  Reason: string | null;
}
