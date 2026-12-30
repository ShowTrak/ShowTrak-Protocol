// Looking through the files of a client, and working with them where they are (Server
// 3.38.1+, Client 3.32.1+). The Files tab of the client viewer.
//
// A client that takes part says `Browse` in its `FileTransferAvailability`. Then:
//
//   - `FileRequest` asks one thing and is answered at once: what is in a folder, rename
//     this, open that.
//   - `FileJobStart` starts what can take a while: copying, moving and deleting on the
//     client. `FileJobProgress` says how far it is, until it is over.
//   - Files that come or go are transfers like any other, with the purpose `files`
//     (./file-transfer).
//
// All of it over an encrypted connection only, and only while File Management is allowed
// on the client. What the user of the client may not do is done by its administrator
// helper where there is one.
import type { FileTransferProblem, FileTransferTotals } from './file-transfer';

/** What to do about something of the same name. Folders are merged, never replaced. */
export type FileConflicts = 'keep-both' | 'replace';

export type FileRequest =
  /** The drives, and the folders people look for first. */
  | { Op: 'places' }
  /**
   * What is in a folder. `Unless` is the `Stamp` of a listing the server has: it is not
   * sent again when it is still the same. `From` continues a listing with a `Next`.
   */
  | { Op: 'list'; Path: string; Unless?: string; From?: number }
  /** Which of these names are there already. */
  | { Op: 'exists'; Folder: string; Names: string[] }
  | { Op: 'make'; Folder: string; Name: string }
  | { Op: 'rename'; Path: string; Name: string }
  /** Open it on the client with the program it has for it. */
  | { Op: 'open'; Path: string }
  /** Show it in the client's own file browser. */
  | { Op: 'show'; Path: string };

/**
 *   - `denied`   nobody here may do that
 *   - `missing`  it is not there (any more)
 *   - `exists`   there is something of that name
 *   - `failed`   anything else
 */
export type FileFailure = 'denied' | 'missing' | 'exists' | 'failed';

export interface FileRefusal {
  Ok: false;
  Code: FileFailure;
  /** One sentence. */
  Error: string;
}

export type FilePlatform = 'windows' | 'macos' | 'linux';
export type FilePlaceKind =
  'home' | 'desktop' | 'documents' | 'downloads' | 'pictures' | 'music' | 'videos';
export type FileDriveKind = 'fixed' | 'removable' | 'network' | 'optical';

export interface FilePlace {
  Kind: FilePlaceKind;
  Name: string;
  Path: string;
}

export interface FileDrive {
  Kind: FileDriveKind;
  Name: string;
  Path: string;
  /** In bytes. Null when it does not say: no disc in it, or a share that is gone. */
  Total: number | null;
  Free: number | null;
}

export interface FilePlaces {
  Ok: true;
  Platform: FilePlatform;
  Folders: FilePlace[];
  Drives: FileDrive[];
}

/**
 * One thing in a folder, short because there can be very many: name, kind (`d` a folder,
 * `f` a file), size in bytes, modification time in ms, and flags:
 *
 *   h  hidden
 *   l  a link. Its kind is that of what it points at
 *   p  a folder the system shows as one thing (a macOS app)
 *   x  no permission to look into it
 *   a  only for administrators, which the client's helper is
 *   u  its name cannot be written as text: nothing can be done with it
 */
export type FileEntry = [
  Name: string,
  Kind: 'd' | 'f',
  Size: number,
  Modified: number,
  Flags: string,
];

export interface FileListing {
  Ok: true;
  /** The folder, as the client writes it. */
  Path: string;
  Separator: '/' | '\\';
  /** What it can be compared with later. */
  Stamp: string;
  /** Still the one the server has (`Unless`). Nothing else is said of it. */
  Same?: true;
  Entries: FileEntry[];
  /** There is more: ask again with `From`. */
  Next: number | null;
  /** Whether something can be put in it, by the helper if need be. */
  Writable: boolean;
  /** On its disk, in bytes. */
  Free: number | null;
}

/** The answer to `exists`. */
export interface FileNames {
  Ok: true;
  Names: string[];
}

/** The answer to the rest: where it is now. */
export interface FileDone {
  Ok: true;
  Path: string;
}

export type FileReply = FilePlaces | FileListing | FileNames | FileDone | FileRefusal;

export type FileJobID = string;
export type FileJobAction = 'copy' | 'move' | 'delete';

export interface FileJobRequest {
  /** Chosen by the server. */
  JobID: FileJobID;
  Action: FileJobAction;
  /** Absolute paths on the client. */
  Paths: string[];
  /** Where they go: for `copy` and `move`. */
  Folder?: string;
  Conflicts?: FileConflicts;
  /** `delete`: for good, and not to the bin. */
  Forever?: boolean;
}

export type FileJobStartResult = { Ok: true } | FileRefusal;

export interface FileJobProgress {
  JobID: FileJobID;
  State: 'running' | 'done' | 'failed';
  /** Zero until it is counted, and for what needs no counting. */
  Total: FileTransferTotals;
  DoneBytes: number;
  DoneFiles: number;
  /** How many could not be done, and the first few of them. */
  Failed: number;
  Problems: FileTransferProblem[];
  /**
   * `delete`: what could not go to the bin, as it was asked for. It is still there:
   * deleting it for good is another question.
   */
  NotBinned?: string[];
  /** Set for `failed`. */
  Cancelled?: true;
  Error: string | null;
}

/** A job, as the windows of the server are told of it. */
export interface FileJobView extends FileJobProgress {
  /** The client. */
  UUID: string;
  Action: FileJobAction;
  /** What it is, when it is one file or folder. */
  Name: string | null;
  /** How many were asked for. */
  Count: number;
}

/** What a window asks of `StartFileJob`. */
export type FileJobWish = Omit<FileJobRequest, 'JobID'>;

/** What a window asks of `CarryFiles`: files of one client into a folder of another. */
export interface FileCarryWish {
  /** The client they are on. */
  From: string;
  /** Absolute paths there. */
  Paths: string[];
  /** On the client that is to have them. */
  Folder: string;
  Conflicts: FileConflicts;
  /** Once all of it arrived, the originals go to the bin. */
  Move: boolean;
}

/** Why the files of a client cannot be looked through. */
export type FilesBlockReason = 'client-disabled' | 'unencrypted' | 'unsupported';

/** What a client's connection said about its files, for the windows of the server. */
export interface ClientFilesView {
  Available: boolean;
  /** Set when they are not. */
  Reason: FilesBlockReason | null;
}
