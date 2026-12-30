// ShowTrak Client's persisted profile: Profile.json and ManualServer.json in
// its profile directory. Read by every later release of the Client after an
// upgrade, written by the e2e harness to seed an adopted client, and handed to
// the config window (`Loaded`, `SetProfile`), so its shape is a contract
// across versions and across processes, not just inside one module.
//
// The small state files kept beside them (ScriptDeploymentState.json,
// Variables.json, UpdateChannel.json) are read back by later releases too, so
// they are declared here as well.

import type { RemoteDesktopMode } from '../remote-desktop';
import type { UpdateChannel } from '../app';
import type { VariablePayload } from '../variables';

/**
 * Where a client's hardware identity was derived from, best first. `vmmac` is a
 * virtual machine's hypervisor-assigned network addresses, used only when there
 * is no firmware id and no physical network card (Client 3.31.0 and later).
 */
export type IdentitySource = 'firmware' | 'mac' | 'vmmac' | 'random';

/** An identity source that has evidence behind it. */
export type EvidencedIdentitySource = Exclude<IdentitySource, 'random'>;

/**
 * The identity block inside Profile.json. `Witness` is the evidence the UUID
 * was derived from (a lower-cased firmware id, or MACs joined by `|`),
 * re-checked against live hardware on every boot to detect a cloned disk
 * image; null only for a random identity.
 *
 * A random identity can later be "pinned": the UUID stays as it is, and the
 * evidence first seen for this machine goes in `PinnedSource`/`PinnedWitness`
 * so a later clone of the disk is still caught. `Source` stays 'random' so an
 * older Client reading the profile keeps the UUID too.
 */
export interface ProfileIdentity {
  Version: number;
  Source: IdentitySource;
  Witness: string | null;
  ResolvedAt: number;
  PinnedSource?: EvidencedIdentitySource;
  PinnedWitness?: string;
}

/** The server the client is adopted to. */
export interface ProfileServer {
  IP?: string | null;
  Port?: number | null;
  ServerIdentity?: string | null;
  AdoptionTime?: number;
  /** Set when recovery re-pointed the client at a rediscovered server. */
  LastRecoveredAt?: number;
}

/**
 * An operator-entered server endpoint, kept in ManualServer.json rather than
 * Profile.json so a factory reset of the profile does not lose it. `Host` is an
 * IPv4/IPv6 literal or a DNS name.
 */
export interface ManualServer {
  Host: string;
  Port: number;
}

/**
 * Profile.json, plus the manual endpoint attached when it is read. Every field
 * is optional because a profile on disk may be missing or truncated (the
 * Client self-heals it, so the profile it hands out always has a UUID).
 */
export interface ClientProfile {
  UUID?: string;
  Adopted?: boolean;
  Server?: ProfileServer | null;
  /** Absent from profiles written before hardware identities (they migrate on boot). */
  Identity?: ProfileIdentity;
  ManualServer?: ManualServer;
  /**
   * Survives an unadopt, so the client only re-adopts to the server it was
   * previously locked to.
   */
  ServerIdentityLock?: string;
  /** Keys older or newer releases wrote are kept as they are. */
  [key: string]: unknown;
}

// ---- State files beside the profile -----------------------------------------
//
// Later releases read each one back after an upgrade. A missing, unreadable or
// unrecognised file reads as the default noted, never as an error.

/**
 * ScriptDeploymentState.json: the script deployment last applied in full. Its
 * fingerprint is reported in every `Heartbeat` (`ScriptsFingerprint`), and the
 * Server redeploys when it differs from its own catalog's. Anything but a
 * string reads as null: nothing applied yet.
 */
export interface ScriptDeploymentState {
  LastAppliedDeploymentFingerprint: string | null;
  /** When it was written, ms since epoch. Never read back. */
  UpdatedAt: number;
}

/**
 * Variables.json: the show variables the Server last pushed, kept so the tray
 * menu and run-on-launch can run scripts before (or without) a connection.
 * Read back through the same sanitising as a push: names must match
 * `SHOWTRAK_VAR_[A-Z0-9_]+`, values are coerced to strings, and an `Exported`
 * name missing from `Environment` is dropped.
 */
export interface VariablesState extends VariablePayload {
  /** When it was written, ms since epoch. Never read back. */
  UpdatedAt: number;
}

/**
 * ServerTrust.json: what the client needs to encrypt its connection to the
 * server it is adopted to (Client 3.32.0+, Server 3.38.0+). Kept out of
 * Profile.json so the key never travels with the profile to the config window.
 * A missing or unreadable file reads as "no trust": the client connects over
 * plain HTTP and pins again when the server next offers its certificate. A
 * factory reset deletes the file.
 */
export interface ServerTrustState {
  /** The server's pinned certificate, PEM encoded. */
  Certificate: string;
  /**
   * This client's own secret, which it presents on every encrypted connection
   * so the server can tell it from another machine claiming its UUID. 64 hex
   * characters, generated when the certificate is first pinned.
   */
  ClientKey: string;
  /** The server's identity token when the certificate was pinned, if known. */
  ServerIdentity: string | null;
  /** The server requires encryption: never fall back to plain HTTP. */
  Required: boolean;
  /**
   * The server switched client encryption off (told over an encrypted
   * connection). Connect over plain HTTP until it offers the certificate again.
   */
  Suspended: boolean;
  /** When the certificate was pinned, ms since epoch. */
  PinnedAt: number;
}

/**
 * UpdateChannel.json: the update channel chosen in the config window. Anything
 * but a known channel reads as 'stable'; a factory reset deletes the file.
 */
export interface UpdateChannelState {
  Channel: UpdateChannel;
}

/**
 * Terminal.json: whether ShowTrak Server may open a Live Terminal on this
 * machine (Client 3.32.0+), chosen in the config window. Allowed unless the
 * file says otherwise; a factory reset deletes the file.
 */
export interface TerminalPreferenceState {
  Allowed: boolean;
}

/**
 * FileManagement.json: whether ShowTrak Server may move files to and from this machine
 * (Client 3.32.1+), chosen in the config window. Allowed unless the file says otherwise;
 * a factory reset deletes the file.
 */
export interface FileManagementPreferenceState {
  Allowed: boolean;
}

/**
 * RemoteDesktop.json: what ShowTrak Server may do with this machine's screen
 * (Client 3.32.1+), chosen in the config window. `control` unless the file says
 * otherwise; a factory reset deletes the file.
 */
export interface RemoteDesktopPreferenceState {
  Mode: RemoteDesktopMode;
}
