// File transfer: files and folders streamed between ShowTrak Server and a client, in
// either direction (Server 3.38.1+, Client 3.32.1+).
//
// It belongs to no feature. Whatever wants files moved names a purpose, and a client
// says which purposes it takes, and in which directions. There are two: files dropped on a
// client's screen in Remote Desktop, and the Files tab (./file-browser).
//
//   1. The server says `FileTransfer: true` in its `GetServerCapabilities` reply.
//   2. A client that has the feature answers with `FileTransferAvailability`, on
//      connect and whenever the answer changes.
//   3. The server sends `FileTransferStart`, with a one-time token. The client opens a
//      connection of its own to the same port, over TLS, held to the same pinned
//      certificate, at FILE_TRANSFER_STREAM_PATH, and the files travel on that.
//   4. When that connection is lost, the server sends `FileTransferStart` again for the
//      same transfer with a new token, and it goes on from where it was.
//
// What is said on that connection is in docs/file-transfer.md; its messages are typed
// below. Both ends run the same code (src/runtime/file-transfer), so either can send.

import type { FileConflicts } from './file-browser';

/** Identifies one transfer. Chosen by the server; it stays the same over reconnections. */
export type FileTransferID = string;

/** Which way the files go. */
export type FileTransferDirection = 'to-client' | 'to-server';

/** What a transfer is for: what the client goes by when it decides whether to take part. */
export type FileTransferPurpose = 'remote-desktop' | 'files';

/**
 * What the receiving machine does with what arrived.
 *   - `reveal`   show it in the system's file browser
 *   - `open`     open it with the program the system has for it. Only for a single file:
 *                anything else is revealed
 *   - `nothing`  leave it where it is
 */
export type FileTransferWhenDone = 'reveal' | 'open' | 'nothing';

/** Sent by the client: what it takes part in, on this connection. */
export interface FileTransferAvailability {
  /** File Management is switched off on the client: nothing is offered. */
  Disabled?: true;
  Offers: { Purpose: FileTransferPurpose; Directions: FileTransferDirection[] }[];
  /** Its files can be looked through as well (./file-browser). */
  Browse?: true;
}

/** Start a transfer, or go on with one whose connection was lost. */
export interface FileTransferStartRequest {
  TransferID: FileTransferID;
  /** Presented once on the stream connection. Good for one connection, briefly. */
  Token: string;
  Purpose: FileTransferPurpose;
  Direction: FileTransferDirection;
  /** `to-client`: what to do once everything is there. */
  WhenDone?: FileTransferWhenDone;
  /** `to-client`: the folder it goes in. Without one, a temporary folder of its own. */
  Folder?: string;
  /** With `Folder`: what to do about something of the same name. */
  Conflicts?: FileConflicts;
  /** `to-server`: what to send, as absolute paths on the client. */
  Sources?: string[];
  /** The transfer was under way: a client that does not know it any more refuses. */
  Resume?: boolean;
}

/**
 * The client's answer: it is connecting, or why not. `Final` is a refusal that asking
 * again will not change.
 */
export type FileTransferStartResult = { Ok: true } | { Ok: false; Error: string; Final?: boolean };

/** One file or folder that could not be transferred. The rest goes on without it. */
export interface FileTransferProblem {
  /** Below what was sent, with forward slashes. */
  Path: string;
  /** One sentence. */
  Error: string;
}

/** What came of a transfer, as its receiver counted it. */
export interface FileTransferResult {
  Files: number;
  Folders: number;
  Bytes: number;
  /** How many could not be transferred, and the first few of them. */
  Failed: number;
  Problems: FileTransferProblem[];
}

/**
 * Why a transfer ended without completing.
 *   - `space`      not enough free space on the receiving machine
 *   - `cancelled`  somebody stopped it
 *   - `lost`       the connection did not come back
 *   - `refused`    the other side would not
 *   - `failed`     anything else
 */
export type FileTransferFailure = 'space' | 'cancelled' | 'lost' | 'refused' | 'failed';

// --- In ShowTrak Server ----------------------------------------------------------------

/**
 * Where a transfer is.
 *   - `counting`    finding out what is in the files and folders that were picked
 *   - `ready`       counted, and waiting to be confirmed
 *   - `waiting`     another transfer with the same client comes first
 *   - `connecting`  the client is making its connection
 *   - `running`     files are being sent
 *   - `resuming`    the connection was lost, and is being made again
 *   - `done`        everything is there, except what `Failed` counts
 *   - `failed`      it ended without completing: see `Code` and `Error`
 */
export type FileTransferState =
  'counting' | 'ready' | 'waiting' | 'connecting' | 'running' | 'resuming' | 'done' | 'failed';

/** One of the two clients of a transfer between them. */
export interface FileTransferParty {
  UUID: string;
  Name: string;
}

/** A transfer, as the windows of the server are told of it. */
export interface FileTransferView {
  TransferID: FileTransferID;
  /** The client. */
  UUID: string;
  Purpose: FileTransferPurpose;
  Direction: FileTransferDirection;
  /**
   * From one client to another, by way of the server. `UUID` is the one that receives.
   * With `Move`, what was sent goes to the bin of the other once all of it arrived.
   */
  Between?: { From: FileTransferParty; To: FileTransferParty; Move: boolean };
  State: FileTransferState;
  /** What it is, when it is one file or folder. */
  Name: string | null;
  /** All there is to send. */
  Total: FileTransferTotals;
  /** What is on the receiver's disk by now. Once it is `done`: what arrived. */
  DoneBytes: number;
  DoneFiles: number;
  /** Over the last few seconds. Zero until that is known. */
  BytesPerSecond: number;
  /** How many could not be transferred, and the first few of them. */
  Failed: number;
  Problems: FileTransferProblem[];
  /** Set for `failed`. */
  Code: FileTransferFailure | null;
  Error: string | null;
}

// --- On the stream connection (docs/file-transfer.md) -------------------------------

/** What is in a transfer, before any of it is sent. */
export interface FileTransferTotals {
  Files: number;
  Folders: number;
  Bytes: number;
}

/** One thing in a transfer. They are numbered in the order they are listed. */
export interface FileTransferEntry {
  /** Relative, with forward slashes. A folder is listed before what is in it. */
  p: string;
  /** `f` a file, `d` a folder, `l` a symbolic link to something in the same transfer. */
  k: 'f' | 'd' | 'l';
  /** A file's size in bytes. */
  s?: number;
  /** A file's modification time, in ms. */
  m?: number;
  /** Set for a file that can be run (macOS, Linux). */
  x?: 1;
  /** Where a link points, relative to the folder it is in. */
  t?: string;
}

/** Sender to receiver. */
export type FileTransferSenderMessage =
  | ({ type: 'offer'; version: 1 } & FileTransferTotals)
  | { type: 'entries'; from: number; list: FileTransferEntry[] }
  /** No more is coming of this file: it could not be read, or changed meanwhile. */
  | { type: 'skip'; index: number; error: string }
  /** Everything was sent. `problems` never made it into the list. */
  | { type: 'end'; failed: number; problems: FileTransferProblem[] };

/** Receiver to sender. */
export type FileTransferReceiverMessage =
  /** What the receiver has: this many entries, and everything before this byte. */
  | { type: 'accept'; entries: number; index: number; offset: number }
  /** Bytes and files that are on the receiver's disk. */
  | { type: 'progress'; bytes: number; files: number }
  | { type: 'done'; result: FileTransferResult };

/** Either way. */
export type FileTransferCommonMessage =
  | { type: 'ping' }
  /** It is over, for good. */
  | { type: 'stop'; code: FileTransferFailure; error: string };

export type FileTransferMessage =
  FileTransferSenderMessage | FileTransferReceiverMessage | FileTransferCommonMessage;
