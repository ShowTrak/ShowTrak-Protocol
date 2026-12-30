// Reading what is to be sent, ahead of the network: the next few megabytes, from one
// large file or from hundreds of small ones at once, in the order they are sent.
import type { FileHandle } from 'fs/promises';
import type { FileTransferEntry } from '@showtrak/protocol';
import { LocalFiles } from './files';
import { ExplainFileError, FileProblem } from './errors';
import { DATA_HEADER_BYTES, WriteDataHeader } from './link';

export const SLAB_BYTES = 1024 * 1024;
const MAX_PIECES = 256;
// Not worth a frame of its own at the end of a slab, when more of the file follows.
const MIN_PIECE_BYTES = 64 * 1024;
const MAX_OPEN_FILES = 32;

interface Piece {
  Index: number;
  /** In the file. */
  Offset: number;
  Length: number;
  /** In the slab, where its header is. */
  At: number;
}

/** What is read together, and sent together. */
export interface Slab {
  Pieces: Piece[];
  Bytes: number;
}

/** Everything from this byte of this entry on, cut into slabs. */
export function* PlanSlabs(
  Entries: FileTransferEntry[],
  From: { Index: number; Offset: number }
): Generator<Slab> {
  let Now: Slab = { Pieces: [], Bytes: 0 };
  for (let Index = From.Index; Index < Entries.length; Index += 1) {
    const Entry = Entries[Index];
    const Size = Entry?.k === 'f' ? (Entry.s ?? 0) : 0;
    let Offset = Index === From.Index ? From.Offset : 0;
    while (Offset < Size) {
      const Room = SLAB_BYTES - Now.Bytes - DATA_HEADER_BYTES;
      const Left = Size - Offset;
      if (Now.Pieces.length >= MAX_PIECES || Room < Math.min(Left, MIN_PIECE_BYTES)) {
        yield Now;
        Now = { Pieces: [], Bytes: 0 };
        continue;
      }
      const Length = Math.min(Left, Room);
      Now.Pieces.push({ Index, Offset, Length, At: Now.Bytes });
      Now.Bytes += DATA_HEADER_BYTES + Length;
      Offset += Length;
    }
  }
  if (Now.Pieces.length) yield Now;
}

/** A slab that was read: whole frames, and which files something was wrong with. */
export interface ReadSlab {
  Slab: Slab;
  Buffer: Buffer;
  Errors: Map<number, string>;
}

interface OpenFile {
  Handle: Promise<FileHandle>;
  /** Bytes that are still to be read, or given up on. */
  Left: number;
}

/**
 * The modification time of a file when its first byte was read, where that is not the
 * one it was listed with: the rest has to be of the same.
 */
type Seen = Map<number, number>;

export class SlabReader {
  readonly #Entries: FileTransferEntry[];
  readonly #Paths: string[];
  readonly #Seen: Seen;
  readonly #Files = new Map<number, OpenFile>();
  readonly #Free: Buffer[] = [];
  readonly #Waiting: (() => void)[] = [];
  #Opened = 0;

  constructor(Entries: FileTransferEntry[], Paths: string[], Versions: Seen) {
    this.#Entries = Entries;
    this.#Paths = Paths;
    this.#Seen = Versions;
  }

  async Read(Slab: Slab): Promise<ReadSlab> {
    const Target = this.#Free.pop() ?? Buffer.allocUnsafeSlow(SLAB_BYTES);
    const Errors = new Map<number, string>();
    await Promise.all(
      Slab.Pieces.map(async (Piece) => {
        try {
          await this.#ReadPiece(Piece, Target);
        } catch (Err) {
          Errors.set(Piece.Index, ExplainFileError(Err));
        }
      })
    );
    return { Slab, Buffer: Target, Errors };
  }

  /** The slab was sent: its memory can be used again. */
  Release(Done: ReadSlab): void {
    this.#Free.push(Done.Buffer);
  }

  async #ReadPiece(Piece: Piece, Target: Buffer): Promise<void> {
    const File = this.#Open(Piece);
    try {
      const Handle = await File.Handle;
      WriteDataHeader(Target, Piece.At, Piece.Index, Piece.Offset, Piece.Length);
      const Start = Piece.At + DATA_HEADER_BYTES;
      let Got = 0;
      while (Got < Piece.Length) {
        const { bytesRead } = await Handle.read(
          Target,
          Start + Got,
          Piece.Length - Got,
          Piece.Offset + Got
        );
        if (!bytesRead) throw new FileProblem('It changed while it was being sent');
        Got += bytesRead;
      }
      if (Piece.Offset + Piece.Length === this.#Entries[Piece.Index]?.s) {
        await this.#CheckUnchanged(Piece.Index, Handle);
      }
    } finally {
      File.Left -= Piece.Length;
      if (File.Left <= 0) await this.#Close(Piece.Index, File);
    }
  }

  #Open({ Index, Offset }: Piece): OpenFile {
    let File = this.#Files.get(Index);
    if (!File) {
      const Handle = this.#Turn().then(async () => {
        const Opened = await LocalFiles.open(this.#Paths[Index] ?? '', 'r');
        try {
          const Version = Math.round((await Opened.stat()).mtimeMs);
          if (Offset > 0 && this.#VersionOf(Index) !== Version) {
            throw new FileProblem('It changed while it was being sent');
          }
          if (this.#VersionOf(Index) !== Version) this.#Seen.set(Index, Version);
        } catch (Err) {
          await Opened.close();
          throw Err;
        }
        return Opened;
      });
      File = { Handle, Left: (this.#Entries[Index]?.s ?? 0) - Offset };
      this.#Files.set(Index, File);
    }
    return File;
  }

  #VersionOf(Index: number): number | undefined {
    return this.#Seen.get(Index) ?? this.#Entries[Index]?.m;
  }

  // One that only grew (a log) is as good as it was when it was listed.
  async #CheckUnchanged(Index: number, Handle: FileHandle): Promise<void> {
    const Info = await Handle.stat();
    const Size = this.#Entries[Index]?.s ?? 0;
    const Same = Math.round(Info.mtimeMs) === this.#VersionOf(Index);
    if (!Same && Info.size <= Size) throw new FileProblem('It changed while it was being sent');
  }

  async #Close(Index: number, File: OpenFile): Promise<void> {
    this.#Files.delete(Index);
    await File.Handle.then(
      (Handle) => Handle.close(),
      () => undefined
    ).catch(() => undefined);
    const Next = this.#Waiting.shift();
    if (Next) Next();
    else this.#Opened -= 1;
  }

  /** First come, first served: what is sent first is opened first. */
  #Turn(): Promise<void> {
    if (this.#Opened < MAX_OPEN_FILES) {
      this.#Opened += 1;
      return Promise.resolve();
    }
    return new Promise((Resolve) => this.#Waiting.push(Resolve));
  }

  /** Close what is still open. Only once nothing is being read any more. */
  async Dispose(): Promise<void> {
    await Promise.all([...this.#Files].map(([Index, File]) => this.#Close(Index, File)));
  }
}
