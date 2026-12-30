// Writing one file that is being received.
import type { FileHandle } from 'fs/promises';
import path from 'path';
import type { FileTransferEntry } from '@showtrak/protocol';
import { LocalFiles } from './files';
import { LocalName, NumberedName } from './names';
import type { DiskPace } from './pace';

const BUFFER_BYTES = 1024 * 1024;
const MAX_TRIES = 1000;
// A smaller file is left to the system: waiting for each would make thousands slow.
const LEAST_FLUSHED = 256 * 1024;

/** `Make` under this name, or the first free one like it. Answers the path it got. */
export async function MakeUnused<T>(
  Folder: string,
  SentName: string,
  Make: (Target: string) => Promise<T>
): Promise<{ Path: string; Made: T }> {
  const Name = LocalName(SentName);
  for (let Number = 1; ; Number += 1) {
    const Target = path.join(Folder, NumberedName(Name, Number));
    try {
      return { Path: Target, Made: await Make(Target) };
    } catch (Err) {
      if ((Err as NodeJS.ErrnoException).code !== 'EEXIST' || Number >= MAX_TRIES) throw Err;
    }
  }
}

export interface WriterHooks {
  /** This many bytes are written, or given up on. */
  Settled(Bytes: number): void;
  /** Said once, when something went wrong. The rest of the file is ignored. */
  Failed(Err: unknown): void;
  /** Shared by the files of a transfer. */
  readonly Pace: DiskPace;
}

export class FileWriter {
  readonly #Entry: FileTransferEntry;
  readonly #Hooks: WriterHooks;
  readonly #Opened: Promise<{ Path: string; Made: FileHandle }>;
  readonly #Writes = new Set<Promise<void>>();
  #Buffer: Buffer | null = null;
  #Buffered = 0;
  #Dead = false;
  /** Written, and not known to be on the disk itself. */
  #Unflushed = 0;
  #Flushing: Promise<void> | null = null;
  /** Bytes taken so far, written or not. */
  Received = 0;

  constructor(
    Entry: FileTransferEntry,
    Name: string,
    Folder: Promise<string>,
    Turn: Promise<void>,
    Hooks: WriterHooks
  ) {
    this.#Entry = Entry;
    this.#Hooks = Hooks;
    this.#Opened = Turn.then(async () =>
      // Never one that is there already, and never through a link.
      MakeUnused(await Folder, Name, (Target) =>
        LocalFiles.open(Target, 'wx', Entry.x ? 0o777 : 0o666)
      )
    );
    this.#Opened.catch((Err: unknown) => this.#Die(Err));
  }

  /** True once something went wrong. */
  get Dead(): boolean {
    return this.#Dead;
  }

  /** Take what comes next. The piece is copied: it belongs to the network. */
  Push(Piece: Buffer): void {
    this.Received += Piece.length;
    if (this.#Dead) {
      this.#Hooks.Settled(Piece.length);
      return;
    }
    for (let At = 0; At < Piece.length;) {
      const Rest = (this.#Entry.s ?? 0) - (this.Received - Piece.length + At);
      this.#Buffer ??= Buffer.allocUnsafe(Math.min(BUFFER_BYTES, Rest));
      const Used = Piece.copy(this.#Buffer, this.#Buffered, At);
      this.#Buffered += Used;
      At += Used;
      if (this.#Buffered === this.#Buffer.length) this.#Write(this.Received - Piece.length + At);
    }
  }

  /** Write what is held back. `End` is where in the file it ends. */
  #Write(End: number): void {
    const Held = this.#Buffer?.subarray(0, this.#Buffered);
    this.#Buffer = null;
    this.#Buffered = 0;
    if (!Held?.length) return;
    const Work = this.#Opened
      .then(async ({ Made }) => {
        for (let Done = 0; Done < Held.length && !this.#Dead;) {
          const At = End - Held.length + Done;
          Done += (await Made.write(Held, Done, Held.length - Done, At)).bytesWritten;
        }
        await this.#KeepPace(Made, Held.length);
      })
      .catch((Err: unknown) => this.#Die(Err))
      .then(() => {
        this.#Writes.delete(Work);
        this.#Hooks.Settled(Held.length);
      });
    this.#Writes.add(Work);
  }

  /** Bring what is written to the disk now and then, and wait for it when it is far behind. */
  async #KeepPace(Made: FileHandle, Written: number): Promise<void> {
    const { Pace } = this.#Hooks;
    this.#Unflushed += Written;
    Pace.Wrote(Written);
    if (this.#Unflushed >= Pace.Ahead / 2 || Pace.TooFar) this.#BringToDisk(Made);
    if (Pace.TooFar) await this.#Flushing;
  }

  #BringToDisk(Made: FileHandle): void {
    if (this.#Flushing || this.#Dead) return;
    const Bytes = this.#Unflushed;
    this.#Unflushed = 0;
    this.#Flushing = this.#Hooks.Pace.Flush(Made, Bytes)
      .catch((Err: unknown) => this.#Die(Err))
      .then(() => void (this.#Flushing = null));
  }

  /** The last of it, before the file is closed. */
  async #FlushRest(Made: FileHandle): Promise<void> {
    await this.#Flushing;
    if (this.#Unflushed >= LEAST_FLUSHED) this.#BringToDisk(Made);
    await this.#Flushing;
    this.#Hooks.Pace.Forget(this.#Unflushed);
    this.#Unflushed = 0;
  }

  /** Everything received so far is written after this, or given up on. */
  async Flush(): Promise<void> {
    this.#Write(this.Received);
    await Promise.all(this.#Writes);
  }

  /** Close the file, complete. Answers its path, or null when it is not there. */
  async Finish(): Promise<string | null> {
    await this.Flush();
    let Opened;
    try {
      Opened = await this.#Opened;
      await this.#FlushRest(Opened.Made);
      if (!this.#Dead && this.#Entry.m) {
        const Modified = this.#Entry.m / 1000;
        // Not every disk can keep one. That is no reason to go without the file.
        await Opened.Made.utimes(Modified, Modified).catch(() => undefined);
      }
      await Opened.Made.close();
    } catch (Err) {
      this.#Die(Err);
    }
    if (!Opened) return null;
    if (!this.#Dead) return Opened.Path;
    await LocalFiles.rm(Opened.Path, { force: true }).catch(() => undefined);
    return null;
  }

  /** Nothing more is coming of it: what is there of it goes. */
  async Abandon(Err: unknown): Promise<void> {
    this.#Die(Err);
    await this.Finish();
  }

  #Die(Err: unknown): void {
    if (this.#Dead) return;
    this.#Dead = true;
    this.#Hooks.Failed(Err);
  }
}
