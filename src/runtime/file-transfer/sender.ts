// The sending end of a transfer.
import type { Duplex } from 'stream';
import type {
  FileTransferEntry,
  FileTransferFailure,
  FileTransferMessage,
  FileTransferProblem,
} from '@showtrak/protocol';
import { DATA_HEADER_BYTES, SayItIsOver, TransferLink, TransferProtocolError } from './link';
import type { TransferHooks, TransferOutcome } from './link';
import { PlanSlabs, SlabReader, type ReadSlab } from './reader';
import { MAX_PROBLEMS, type FileManifest } from './scan';

/** Read, and waiting for the network. */
const READ_AHEAD = 4;
/** Given to the network, and not taken yet. */
const UNSENT = 3;
const ENTRIES_PER_MESSAGE = 500;

interface Position {
  Entries: number;
  Index: number;
  Offset: number;
}

const IsCount = (Value: unknown): Value is number =>
  typeof Value === 'number' && Number.isSafeInteger(Value) && Value >= 0;

export class FileSender {
  readonly #Listing: Promise<FileManifest>;
  readonly #Hooks: TransferHooks;
  #Manifest: FileManifest | null = null;
  #Link: TransferLink | null = null;
  #Outcome: TransferOutcome | null = null;
  /** The connection an offer was made on, and the one it was accepted on: once each. */
  #Offered: TransferLink | null = null;
  #Accepted: TransferLink | null = null;

  constructor(Manifest: FileManifest | Promise<FileManifest>, Hooks: TransferHooks) {
    this.#Hooks = Hooks;
    this.#Listing = Promise.resolve(Manifest);
    // Whoever attaches is told; until then nobody listens.
    this.#Listing.catch(() => undefined);
  }

  get Attached(): boolean {
    return this.#Link !== null;
  }

  /** Send over this connection, from wherever the receiver has got to. */
  Attach(Socket: Duplex): void {
    if (this.#Outcome) {
      SayItIsOver(Socket, this.#Outcome);
      return;
    }
    this.#Link?.Close();
    const Link: TransferLink = new TransferLink(Socket, {
      Message: (Message) => this.#Hear(Link, Message),
      Data: () => {
        throw new TransferProtocolError('Data from the receiver');
      },
      Broken: () => this.Stop('failed', 'The other end sent something that makes no sense'),
      Lost: () => {
        if (this.#Link !== Link) return;
        this.#Link = null;
        if (!this.#Outcome) this.#Hooks.OnDetached?.();
      },
    });
    this.#Link = Link;
    this.#Listing.then(
      (Manifest) => {
        if (this.#Link !== Link) return;
        this.#Manifest = Manifest;
        const { Files, Folders, Bytes } = Manifest;
        this.#Offered = Link;
        Link.Send({ type: 'offer', version: 1, Files, Folders, Bytes });
      },
      (Err: Error) => this.Stop('failed', Err.message)
    );
  }

  /** End it, and tell the other end. */
  Stop(Code: FileTransferFailure, Error: string): void {
    if (this.#Outcome) return;
    this.#Link?.Send({ type: 'stop', code: Code, error: Error });
    this.#End({ Ok: false, Code, Error });
  }

  #End(Outcome: TransferOutcome): void {
    if (this.#Outcome) return;
    this.#Outcome = Outcome;
    this.#Link?.Close();
    this.#Link = null;
    this.#Hooks.OnEnd(Outcome);
  }

  #Hear(Link: TransferLink, Message: FileTransferMessage): void {
    if (this.#Link !== Link) return;
    switch (Message.type) {
      case 'accept': {
        // Every one starts reading and sending from the position in it.
        if (this.#Offered !== Link || this.#Accepted === Link) {
          throw new TransferProtocolError('Nothing to accept');
        }
        this.#Accepted = Link;
        const { entries: Entries, index: Index, offset: Offset } = Message;
        const Count = this.#Manifest?.Entries.length ?? -1;
        if (![Entries, Index, Offset].every(IsCount) || Entries > Count || Index > Count) {
          throw new TransferProtocolError('Bad position');
        }
        this.#Send(Link, { Entries, Index, Offset }).catch((Err: Error) => {
          if (Link.Open) this.Stop('failed', Err.message);
        });
        return;
      }
      case 'progress':
        if (IsCount(Message.bytes) && IsCount(Message.files)) {
          this.#Hooks.OnProgress?.(Message.bytes, Message.files);
        }
        return;
      case 'done':
        this.#End({ Ok: true, Result: Message.result });
        return;
      case 'stop':
        this.#End({ Ok: false, Code: Message.code, Error: String(Message.error) });
        return;
      default:
    }
  }

  async #Send(Link: TransferLink, From: Position): Promise<void> {
    const Manifest = this.#Manifest;
    if (!Manifest) return;
    const Reader = new SlabReader(Manifest.Entries, Manifest.Paths);
    const Plan = PlanSlabs(Manifest.Entries, From);
    const Ahead: Promise<ReadSlab>[] = [];
    const Unsent: Promise<void>[] = [];
    // Files nothing more is sent of. After a lost connection each gets another chance.
    const Skipped = new Set<number>();
    let Listed = From.Entries;
    const ListUpTo = (Count: number) => {
      while (Listed < Count) {
        const List: FileTransferEntry[] = Manifest.Entries.slice(
          Listed,
          Listed + ENTRIES_PER_MESSAGE
        );
        Link.Send({ type: 'entries', from: Listed, list: List });
        Listed += List.length;
      }
    };
    const ReadMore = () => {
      while (Ahead.length < READ_AHEAD) {
        const { value: Slab, done: Finished } = Plan.next();
        if (Finished) return;
        Ahead.push(Reader.Read(Slab));
      }
    };
    try {
      ReadMore();
      for (let Next = Ahead.shift(); Next && Link.Open; Next = Ahead.shift()) {
        const Read = await Next;
        ListUpTo((Read.Slab.Pieces.at(-1)?.Index ?? 0) + 1);
        ReadMore();
        Unsent.push(this.#SendSlab(Link, Read, Skipped).then(() => Reader.Release(Read)));
        if (Unsent.length >= UNSENT) await Unsent.shift();
      }
      // What is left holds nothing to read: folders, links, and empty files. In steps,
      // so that a long list does not pile up in front of the network.
      while (Link.Open && Listed < Manifest.Entries.length) {
        ListUpTo(Math.min(Manifest.Entries.length, Listed + ENTRIES_PER_MESSAGE));
        await Link.SendFrames(Buffer.alloc(0));
      }
      const Problems: FileTransferProblem[] = Manifest.Problems.slice(0, MAX_PROBLEMS);
      Link.Send({ type: 'end', failed: Manifest.Failed, problems: Problems });
    } finally {
      await Promise.allSettled([...Ahead, ...Unsent]);
      await Reader.Dispose();
    }
  }

  /** Send what could be read of a slab, and say which files something is wrong with. */
  #SendSlab(
    Link: TransferLink,
    { Slab, Buffer: Frames, Errors }: ReadSlab,
    Skipped: Set<number>
  ): Promise<void> {
    const Writes: Promise<void>[] = [];
    let RunStart = 0;
    const SendRun = (End: number) => {
      if (End > RunStart) Writes.push(Link.SendFrames(Frames.subarray(RunStart, End)));
    };
    for (const { Index, At, Length } of Slab.Pieces) {
      const Error = Errors.get(Index);
      if (Error === undefined && !Skipped.has(Index)) continue;
      SendRun(At);
      RunStart = At + DATA_HEADER_BYTES + Length;
      if (Skipped.has(Index)) continue;
      Skipped.add(Index);
      Link.Send({ type: 'skip', index: Index, error: Error ?? '' });
    }
    SendRun(Slab.Bytes);
    return Promise.all(Writes).then(() => undefined);
  }
}
