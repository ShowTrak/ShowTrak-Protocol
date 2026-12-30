// The receiving end of a transfer. Nothing the other end says is taken on trust: it
// can only put new files and folders below the one folder this end made for it.
import { constants } from 'fs';
import type { Duplex } from 'stream';
import path from 'path';
import type {
  FileTransferEntry,
  FileTransferFailure,
  FileTransferMessage,
  FileTransferProblem,
  FileTransferResult,
  FileTransferTotals,
} from '@showtrak/protocol';
import { LocalFiles } from './files';
import { FreeSpace, SpaceShortfall } from './disk';
import { ExplainFileError, FileProblem, IsDiskFull } from './errors';
import { SayItIsOver, TransferLink, TransferProtocolError } from './link';
import type { TransferHooks, TransferOutcome } from './link';
import { LinkStaysInside, SentParts } from './names';
import { DiskPace } from './pace';
import { MAX_ENTRIES, MAX_NAME_CHARS, MAX_PROBLEMS } from './scan';
import { FileWriter, MakeUnused } from './writer';

const MAX_OPEN_FILES = 32;
// Received, and not on the disk yet. Beyond this the other end has to wait.
const MAX_HELD_BYTES = 32 * 1024 * 1024;
const MAX_HELD_ITEMS = 1024;
const PROGRESS_MS = 100;

/** Where the files go. */
export interface FileDestination {
  /** A path on the disk they go to. */
  Disk: string | Promise<string>;
  /** Make the folder they go in. Asked once, when it is known that they fit. */
  Open(): Promise<string>;
  /** Everything is there. Answers what could not be put where it belongs, if anything. */
  Keep(): Promise<FileTransferProblem[] | void>;
  /** It came to nothing: what was made goes. */
  Discard(): Promise<void>;
}

/** What was received, at the top of the folder. */
export interface ReceivedItem {
  Path: string;
  IsFile: boolean;
}

const IsCount = (Value: unknown): Value is number =>
  typeof Value === 'number' && Number.isSafeInteger(Value) && Value >= 0;

export class FileReceiver {
  readonly #Destination: FileDestination;
  readonly #Hooks: TransferHooks;
  #Link: TransferLink | null = null;
  /** The connection the last offer came on: one on each. */
  #OfferedOn: TransferLink | null = null;
  #Totals: FileTransferTotals | null = null;
  #Root: string | null = null;
  #Opening: Promise<string> | null = null;
  #Ended = false;
  /** Why it came to nothing, for a sender that has not heard. */
  #Failure: TransferOutcome | null = null;
  #Finishing: Promise<FileTransferResult> | null = null;
  readonly #Pace = new DiskPace();

  readonly #Entries: FileTransferEntry[] = [];
  /** What the list adds up to so far: never more than was offered. */
  readonly #Listed: FileTransferTotals = { Files: 0, Folders: 0, Bytes: 0 };
  #NameChars = 0;
  /** Where each folder that was sent is here, by the path it was sent with. */
  readonly #Folders = new Map<string, Promise<string>>();
  readonly #Links: FileTransferEntry[] = [];
  /** At the top: only the first two, which is enough to know whether it is just one. */
  readonly #Top: ReceivedItem[] = [];

  /** The file that is coming in, and what comes after it once it is there. */
  #Writer: FileWriter | null = null;
  #Next = 0;

  readonly #Work = new Set<Promise<unknown>>();
  readonly #Waiting: (() => void)[] = [];
  #OpenFiles = 0;
  #HeldBytes = 0;
  #HeldItems = 0;

  #SettledBytes = 0;
  #SettledFiles = 0;
  readonly #Result: FileTransferResult = {
    Files: 0,
    Folders: 0,
    Bytes: 0,
    Failed: 0,
    Problems: [],
  };
  #ProgressTimer: NodeJS.Timeout | null = null;

  constructor(Destination: FileDestination, Hooks: TransferHooks) {
    this.#Destination = Destination;
    this.#Hooks = Hooks;
  }

  get Attached(): boolean {
    return this.#Link !== null;
  }

  /** Once it is over: the folder everything is in, and what is in it when it is one thing. */
  get Received(): { Folder: string | null; Only: ReceivedItem | null } {
    return { Folder: this.#Root, Only: this.#Top.length === 1 ? (this.#Top[0] ?? null) : null };
  }

  /** Receive over this connection, from where the one before was lost. */
  Attach(Socket: Duplex): void {
    if (this.#Failure) {
      SayItIsOver(Socket, this.#Failure);
      return;
    }
    this.#Link?.Close();
    const Link: TransferLink = new TransferLink(Socket, {
      Message: (Message) => this.#Hear(Link, Message),
      Data: (Index, Offset, Piece) => {
        if (this.#Link === Link) this.#Take(Index, Offset, Piece);
      },
      Broken: (Err) =>
        this.Stop(
          'failed',
          Err instanceof TransferProtocolError
            ? 'The other end sent something that makes no sense'
            : ExplainFileError(Err)
        ),
      Lost: () => {
        if (this.#Link !== Link) return;
        this.#Link = null;
        if (!this.#Ended) this.#Hooks.OnDetached?.();
      },
    });
    this.#Link = Link;
  }

  /** End it, tell the other end, and remove what arrived. */
  Stop(Code: FileTransferFailure, Error: string): void {
    if (this.#Ended) return;
    this.#Link?.Send({ type: 'stop', code: Code, error: Error });
    this.#Fail(Code, Error);
  }

  #Fail(Code: FileTransferFailure, Error: string): void {
    if (this.#Ended) return;
    this.#Ended = true;
    this.#Link?.Close();
    this.#Link = null;
    const Failure = (this.#Failure = { Ok: false as const, Code, Error });
    void this.#Remove().then(() => this.#End(Failure));
  }

  async #Remove(): Promise<void> {
    const Stopped = new FileProblem('It was stopped');
    await this.#Writer?.Abandon(Stopped);
    this.#Writer = null;
    await this.#Settle();
    // Links may still be being made.
    await this.#Finishing?.catch(() => undefined);
    if (!this.#Opening) return;
    await this.#Opening.then(() => this.#Destination.Discard()).catch(() => undefined);
  }

  #End(Outcome: TransferOutcome): void {
    if (this.#ProgressTimer) clearTimeout(this.#ProgressTimer);
    this.#ProgressTimer = null;
    // It may be kept for a sender that has not heard, and the list can be a long one.
    this.#Entries.length = 0;
    this.#Links.length = 0;
    this.#Folders.clear();
    this.#Hooks.OnEnd(Outcome);
  }

  #Hear(Link: TransferLink, Message: FileTransferMessage): void {
    if (this.#Link !== Link) return;
    // Once it is over there is only the word of that to give, to who asks again.
    if (this.#Ended && Message.type !== 'offer') return;
    switch (Message.type) {
      case 'offer':
        if (this.#OfferedOn === Link) throw new TransferProtocolError('Offered twice');
        this.#OfferedOn = Link;
        this.#Accept(Link, Message).catch((Err: unknown) => {
          if (this.#Link === Link) this.Stop('failed', ExplainFileError(Err));
        });
        return;
      case 'entries':
        this.#List(Message.from, Message.list);
        return;
      case 'skip':
        this.#Skip(Message.index, String(Message.error));
        return;
      case 'end':
        this.#Finish(Link, Message);
        return;
      case 'stop':
        this.#Fail(Message.code, String(Message.error));
        return;
      default:
    }
  }

  // --- Starting, and going on ------------------------------------------------------

  async #Accept(Link: TransferLink, Offer: FileTransferTotals): Promise<void> {
    if (this.#Finishing) {
      // Everything was here already. Only the word of it got lost.
      Link.Send({ type: 'done', result: await this.#Finishing });
      return;
    }
    const { Files, Folders, Bytes } = Offer;
    if (![Files, Folders, Bytes].every(IsCount) || Files + Folders > MAX_ENTRIES) {
      throw new TransferProtocolError('Bad offer');
    }
    const Before = this.#Totals;
    if (!Before) {
      this.#Totals = { Files, Folders, Bytes };
      this.#Hooks.OnOffer?.(this.#Totals);
    } else if (Before.Files !== Files || Before.Folders !== Folders || Before.Bytes !== Bytes) {
      throw new TransferProtocolError('Another offer');
    }
    await this.#Writer?.Flush();
    await this.#Settle();
    if (this.#Link !== Link) return;
    const Left: FileTransferTotals = {
      Files: Math.max(0, Files - this.#SettledFiles),
      Folders: Math.max(0, Folders - this.#Folders.size),
      Bytes: Math.max(0, Bytes - this.#SettledBytes),
    };
    const Shortfall = SpaceShortfall(Left, await FreeSpace(await this.#Destination.Disk));
    if (this.#Link !== Link) return;
    if (Shortfall) {
      this.Stop('space', Shortfall);
      return;
    }
    this.#Opening ??= this.#Destination.Open();
    this.#Root = await this.#Opening;
    if (this.#Link !== Link) return;
    // Of a file that went wrong here, the rest is not needed.
    if (this.#Writer?.Dead) this.#FinishFile();
    Link.Send({
      type: 'accept',
      entries: this.#Entries.length,
      index: this.#Next,
      offset: this.#Writer?.Received ?? 0,
    });
    this.#Report();
  }

  // --- The list ----------------------------------------------------------------------

  #List(From: number, List: FileTransferEntry[]): void {
    const Root = this.#Root;
    if (!Root || From !== this.#Entries.length || !Array.isArray(List)) {
      throw new TransferProtocolError('Bad list');
    }
    if (From + List.length > MAX_ENTRIES) throw new TransferProtocolError('Too many entries');
    for (const Entry of List) this.#AddEntry(Root, this.#Check(Entry));
    if (this.#HeldItems > MAX_HELD_ITEMS) this.#Link?.Pause();
  }

  /** The parts of an entry that are known, if it is what was offered. */
  #Check(Sent: FileTransferEntry | null): FileTransferEntry {
    const { p, k, s, m, x, t } = Sent ?? ({} as Partial<FileTransferEntry>);
    if (typeof p !== 'string') throw new TransferProtocolError('Bad name');
    const Listed = this.#Listed;
    let Entry: FileTransferEntry;
    if (k === 'd') {
      Entry = { p, k };
      Listed.Folders += 1;
    } else if (k === 'f') {
      if (!IsCount(s) || (m !== undefined && !Number.isFinite(m))) {
        throw new TransferProtocolError('Bad file');
      }
      Entry = { p, k, s, m, ...(x ? { x: 1 as const } : null) };
      Listed.Files += 1;
      Listed.Bytes += s;
    } else if (k === 'l' && typeof t === 'string') {
      Entry = { p, k, t };
    } else {
      throw new TransferProtocolError('Bad entry');
    }
    this.#NameChars += p.length + (Entry.t?.length ?? 0);
    const { Files, Folders, Bytes } = this.#Totals ?? { Files: 0, Folders: 0, Bytes: 0 };
    if (
      Listed.Files > Files ||
      Listed.Folders > Folders ||
      Listed.Bytes > Bytes ||
      this.#NameChars > MAX_NAME_CHARS
    ) {
      throw new TransferProtocolError('More than was offered');
    }
    return Entry;
  }

  #AddEntry(Root: string, Entry: FileTransferEntry): void {
    const Parts = SentParts(Entry.p);
    const Name = Parts.pop() ?? '';
    const Above = Parts.join('/');
    const Folder = Parts.length ? this.#Folders.get(Above) : Promise.resolve(Root);
    if (!Folder) throw new TransferProtocolError('Not in a folder that was sent');
    const Index = this.#Entries.push(Entry) - 1;
    if (Entry.k === 'd') {
      if (this.#Folders.has(Entry.p)) throw new TransferProtocolError('The same folder twice');
      this.#Folders.set(Entry.p, this.#MakeFolder(Folder, Name, Entry, !Parts.length));
    } else if (Entry.k === 'l') {
      this.#Links.push(Entry);
    } else if (Entry.s === 0) {
      // Nothing is sent of an empty file.
      this.#Complete(this.#Write(Index), Entry);
    }
  }

  #MakeFolder(
    Parent: Promise<string>,
    Name: string,
    Entry: FileTransferEntry,
    IsTop: boolean
  ): Promise<string> {
    this.#HeldItems += 1;
    const Made = Parent.then(async (Folder) => {
      try {
        const { Path } = await MakeUnused(Folder, Name, (Target) => LocalFiles.mkdir(Target));
        this.#Result.Folders += 1;
        if (IsTop) this.#NoteTop({ Path, IsFile: false });
        return Path;
      } catch (Err) {
        this.#Problem(Entry.p, Err);
        throw new FileProblem('Its folder could not be made');
      }
    }).finally(() => {
      this.#HeldItems -= 1;
      this.#MayResume();
    });
    this.#Track(Made);
    return Made;
  }

  // --- Contents ----------------------------------------------------------------------

  #FileAt(Index: number): FileTransferEntry {
    const Entry = this.#Entries[Index];
    if (Entry?.k !== 'f') throw new TransferProtocolError('Not a file');
    return Entry;
  }

  #Take(Index: number, Offset: number, Piece: Buffer): void {
    if (this.#Ended || this.#Finishing) return;
    const Entry = this.#FileAt(Index);
    if (!this.#Writer) {
      if (Index < this.#Next || Offset !== 0) throw new TransferProtocolError('Out of order');
      this.#Next = Index;
      this.#Writer = this.#Write(Index);
    }
    const Writer = this.#Writer;
    const Size = Entry.s ?? 0;
    if (Index !== this.#Next || Offset !== Writer.Received || Offset + Piece.length > Size) {
      throw new TransferProtocolError('Out of order');
    }
    this.#HeldBytes += Piece.length;
    Writer.Push(Piece);
    if (Writer.Received === Size) this.#FinishFile();
    if (this.#HeldBytes > MAX_HELD_BYTES || this.#HeldItems > MAX_HELD_ITEMS) this.#Link?.Pause();
  }

  #Skip(Index: number, Why: string): void {
    const Entry = this.#FileAt(Index);
    if (Index < this.#Next) throw new TransferProtocolError('Out of order');
    const Problem = new FileProblem(Why.slice(0, 200));
    const Writer = this.#Writer;
    if (Writer) {
      if (Index !== this.#Next) throw new TransferProtocolError('Out of order');
      this.#Track(Writer.Abandon(Problem));
      this.#Complete(Writer, Entry);
      this.#Writer = null;
    } else {
      this.#Problem(Entry.p, Problem);
      this.#SettledBytes += Entry.s ?? 0;
      this.#SettledFiles += 1;
    }
    this.#Next = Index + 1;
  }

  /** All that comes of the file that was coming in is here. */
  #FinishFile(): void {
    const Writer = this.#Writer;
    if (!Writer) return;
    this.#Complete(Writer, this.#FileAt(this.#Next));
    this.#Writer = null;
    this.#Next += 1;
  }

  #Write(Index: number): FileWriter {
    const Entry = this.#FileAt(Index);
    const Parts = SentParts(Entry.p);
    const Name = Parts.pop() ?? '';
    const Folder = this.#Folders.get(Parts.join('/')) ?? Promise.resolve(this.#Root ?? '');
    this.#HeldItems += 1;
    return new FileWriter(Entry, Name, Folder, this.#Turn(), {
      Settled: (Bytes) => {
        this.#HeldBytes -= Bytes;
        this.#SettledBytes += Bytes;
        this.#MayResume();
      },
      Failed: (Err) => this.#Problem(Entry.p, Err),
      Pace: this.#Pace,
    });
  }

  #Complete(Writer: FileWriter, Entry: FileTransferEntry): void {
    const Work = Writer.Finish().then((Path) => {
      if (Path) {
        this.#Result.Files += 1;
        this.#Result.Bytes += Entry.s ?? 0;
        if (!Entry.p.includes('/')) this.#NoteTop({ Path, IsFile: true });
      }
      // What was never sent of it is not waited for either.
      this.#SettledBytes += (Entry.s ?? 0) - Writer.Received;
      this.#SettledFiles += 1;
      this.#HeldItems -= 1;
      const Next = this.#Waiting.shift();
      if (Next) Next();
      else this.#OpenFiles -= 1;
      this.#MayResume();
    });
    this.#Track(Work);
  }

  #Turn(): Promise<void> {
    if (this.#OpenFiles < MAX_OPEN_FILES) {
      this.#OpenFiles += 1;
      return Promise.resolve();
    }
    return new Promise((Resolve) => this.#Waiting.push(Resolve));
  }

  #MayResume(): void {
    this.#Report();
    if (this.#HeldBytes <= MAX_HELD_BYTES / 2 && this.#HeldItems <= MAX_HELD_ITEMS / 2) {
      this.#Link?.Resume();
    }
  }

  // --- The end -----------------------------------------------------------------------

  #Finish(Link: TransferLink, End: FileTransferMessage & { type: 'end' }): void {
    if (this.#Finishing || this.#Ended) return;
    if (this.#Writer) throw new TransferProtocolError('Ended within a file');
    if (IsCount(End.failed)) this.#Result.Failed += End.failed;
    for (const { Path, Error } of Array.isArray(End.problems) ? End.problems : []) {
      this.#Describe(String(Path), String(Error));
    }
    this.#Finishing = (async () => {
      await this.#Settle();
      for (const Entry of this.#Links) {
        this.#GoOn();
        await this.#MakeLink(Entry);
      }
      this.#GoOn();
      for (const { Path, Error } of (await this.#Destination.Keep()) ?? []) {
        this.#Result.Failed += 1;
        this.#Describe(Path, Error);
      }
      this.#GoOn();
      return this.#Result;
    })();
    this.#Finishing.then(
      (Result) => {
        if (this.#Ended) return;
        this.#Ended = true;
        // Nothing went wrong for the receiver, whatever becomes of the connection now.
        const Now = this.#Link ?? Link;
        Now.Send({ type: 'progress', bytes: this.#SettledBytes, files: this.#SettledFiles });
        Now.Send({ type: 'done', result: Result });
        this.#Hooks.OnProgress?.(this.#SettledBytes, this.#SettledFiles);
        this.#End({ Ok: true, Result });
      },
      (Err: unknown) => {
        this.#Finishing = null;
        this.Stop('failed', ExplainFileError(Err));
      }
    );
  }

  /** Stopped while it was finishing: then nothing is kept, and nobody told it is here. */
  #GoOn(): void {
    if (this.#Ended) throw new FileProblem('It was stopped');
  }

  // After everything else, so that nothing is ever written through one.
  async #MakeLink(Entry: FileTransferEntry): Promise<void> {
    try {
      const Parts = SentParts(Entry.p);
      const Name = Parts.pop() ?? '';
      const Target = Entry.t;
      // What was picked is never a link: it is sent as what it points at.
      if (!Parts.length || !LinkStaysInside(Parts.slice(1), Target)) {
        throw new FileProblem('It is a link to somewhere else');
      }
      const Folder = await (this.#Folders.get(Parts.join('/')) ?? '');
      const Full = path.join(Folder, ...Target.split('/'));
      const Kind = await LocalFiles.stat(Full).then(
        (Info) => (Info.isDirectory() ? 'dir' : 'file'),
        () => 'file' as const
      );
      await MakeUnused(Folder, Name, async (At) => {
        try {
          await LocalFiles.symlink(Target, At, Kind);
        } catch (Err) {
          // Windows only lets administrators and developers make them.
          if ((Err as NodeJS.ErrnoException).code !== 'EPERM' || Kind !== 'file') throw Err;
          await this.#CheckRoom(Full);
          await LocalFiles.copyFile(Full, At, constants.COPYFILE_EXCL);
        }
      });
    } catch (Err) {
      this.#Problem(Entry.p, Err);
    }
  }

  /** A copy is more than was offered: the room for it was not looked at yet. */
  async #CheckRoom(File: string): Promise<void> {
    const Bytes = (await LocalFiles.stat(File)).size;
    const Shortfall = SpaceShortfall({ Files: 1, Folders: 0, Bytes }, await FreeSpace(File));
    if (Shortfall) throw new FileProblem(Shortfall);
  }

  // --- Counting ----------------------------------------------------------------------

  #NoteTop(Item: ReceivedItem): void {
    if (this.#Top.length < 2) this.#Top.push(Item);
  }

  #Describe(Path: string, Error: string): void {
    if (this.#Result.Problems.length < MAX_PROBLEMS) this.#Result.Problems.push({ Path, Error });
  }

  #Problem(Path: string, Err: unknown): void {
    if (this.#Ended) return;
    if (IsDiskFull(Err)) {
      this.Stop('space', ExplainFileError(Err));
      return;
    }
    this.#Result.Failed += 1;
    this.#Describe(Path, ExplainFileError(Err));
  }

  #Track(Work: Promise<unknown>): void {
    const Done = Work.catch(() => undefined).then(() => void this.#Work.delete(Done));
    this.#Work.add(Done);
  }

  async #Settle(): Promise<void> {
    while (this.#Work.size) await Promise.all(this.#Work);
  }

  #Report(): void {
    if (this.#ProgressTimer || this.#Ended) return;
    this.#ProgressTimer = setTimeout(() => {
      this.#ProgressTimer = null;
      if (this.#Ended) return;
      this.#Link?.Send({ type: 'progress', bytes: this.#SettledBytes, files: this.#SettledFiles });
      this.#Hooks.OnProgress?.(this.#SettledBytes, this.#SettledFiles);
    }, PROGRESS_MS);
  }
}
