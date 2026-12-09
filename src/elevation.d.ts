// Administrator rights on a client (Server 3.38.0+, Client 3.32.0+): running a
// script, or a Live Terminal, as root (macOS, Linux) or elevated (Windows)
// without anybody at the machine being asked.
//
// A client can do that in one of two ways:
//   - `native`  the client itself already runs as root or elevated;
//   - `helper`  its administrator helper is installed: a second copy of
//               ShowTrak Client that the system starts with administrator
//               rights when the client asks for it (a scheduled task on
//               Windows, a sudo rule on macOS and Linux). Installing it takes
//               an administrator's approval at the machine, once.
//
// How the two sides find each other, the same way the Live Terminal does:
//
//   1. The server says `Elevation: true` in its `GetServerCapabilities` reply.
//   2. A client that knows about administrator rights answers with
//      `ElevationAvailability`, on connect and whenever the answer changes. A
//      client that predates the feature never sends it.
//   3. The server only asks a client that said `Available` to run a script as
//      administrator (`ExecuteScriptOptions.Elevated`); for any other client
//      the run fails on the server with the reason, and nothing is sent.
//
// Like the Live Terminal, administrator rights are only offered over an
// encrypted connection: what runs with them is whatever the server names.

/**
 * Why a client that knows about administrator rights cannot use them now.
 *   - `not-installed`  the administrator helper is not installed on the machine
 *   - `unencrypted`    the connection to the server is not encrypted
 *   - `unsupported`    this machine has no way to do it (no sudo; a Windows
 *                      account that is not an administrator)
 *   - `start-failed`   the helper is installed and the system would not start
 *                      it; the client keeps trying on its own
 */
export type ElevationUnavailableReason =
  'not-installed' | 'unencrypted' | 'unsupported' | 'start-failed';

/** How a client gets administrator rights. */
export type ElevationMode = 'native' | 'helper';

/** Sent by the client: whether it can run things as administrator. */
export interface ElevationAvailability {
  Available: boolean;
  /** Set when `Available` is false. */
  Reason?: ElevationUnavailableReason | null;
  /** Set when `Available` is true. */
  Mode?: ElevationMode | null;
}

/** What the server adds to `ExecuteScript` (Server 3.38.0+). */
export interface ExecuteScriptOptions {
  /**
   * Whether to run the script as administrator. Said with every run, true or
   * false: the server's word at the moment of the run is what counts, because
   * the catalog a client holds may be older than the script's settings. Only
   * a server that predates the setting leaves it out, and the client then goes
   * by its catalog.
   */
  Elevated?: boolean;
}

// --- What the server's UI sees ------------------------------------------------

/** Why the server will not run a script as administrator on a client. */
export type ElevationBlockReason =
  | 'offline'
  /** The client predates the feature (or is not a ShowTrak Client at all). */
  | 'client-too-old'
  | ElevationUnavailableReason;

/** Per-client administrator state on `ClientView`. */
export interface ClientElevationView {
  /** True when a script could be run as administrator right now. */
  Available: boolean;
  /** Set when `Available` is false. */
  Reason: ElevationBlockReason | null;
  /** Set when `Available` is true. */
  Mode: ElevationMode | null;
}
