// A transfer between two others, passed on by the one in the middle: a client sends, and
// another receives. Each talks to the other end as it always does, and neither can tell.
//
// What comes in on one connection goes out on the other as it is. Nothing of it touches
// the disk here, and no more than a few megabytes of it are ever in memory: when the
// receiver is slower, the sender waits. Only what says how far it is, is looked at.
import type { Duplex } from 'stream';
import type { FileTransferFailure, FileTransferMessage } from '@showtrak/protocol';
import {
  FRAME_HEADER_BYTES,
  MAX_DATA_BYTES,
  MAX_MESSAGE_BYTES,
  DATA_FRAME,
  MESSAGE_FRAME,
  SayItIsOver,
  SILENT_MS,
  TransferProtocolError,
} from './link';
import type { TransferHooks, TransferOutcome } from './link';

const MAX_HELD_BYTES = 4 * 1024 * 1024;
const LOOK_MS = 3_000;
/** What an end waits for the other: it would hang up soon after this. */
const LONE_MS = SILENT_MS - LOOK_MS;
/** What both ends get to say goodbye. */
const CLOSE_MS = 5_000;
const LIST_MARK = '"type":"entries"';

export type RelayEnd = 'sender' | 'receiver';

const IsCount = (Value: unknown): Value is number =>
  typeof Value === 'number' && Number.isSafeInteger(Value) && Value >= 0;

/** Finds the messages in what is passed on. The files themselves are skipped over. */
export class MessageFinder {
  readonly #Found: (Message: FileTransferMessage) => void;
  readonly #Header = Buffer.alloc(FRAME_HEADER_BYTES);
  #HeaderBytes = 0;
  #Skip = 0;
  #Message: Buffer | null = null;
  #MessageBytes = 0;

  constructor(Found: (Message: FileTransferMessage) => void) {
    this.#Found = Found;
  }

  Read(Chunk: Buffer): void {
    let At = 0;
    while (At < Chunk.length) {
      if (this.#Skip) {
        const Passed = Math.min(this.#Skip, Chunk.length - At);
        this.#Skip -= Passed;
        At += Passed;
      } else if (this.#Message) {
        const Used = Chunk.copy(this.#Message, this.#MessageBytes, At);
        At += Used;
        this.#MessageBytes += Used;
        if (this.#MessageBytes === this.#Message.length) this.#Take(this.#Message);
      } else {
        const Used = Chunk.copy(this.#Header, this.#HeaderBytes, At);
        At += Used;
        this.#HeaderBytes += Used;
        if (this.#HeaderBytes === FRAME_HEADER_BYTES) this.#Begin();
      }
    }
  }

  #Begin(): void {
    this.#HeaderBytes = 0;
    const Kind = this.#Header.readUInt8(0);
    const Length = this.#Header.readUInt32BE(1);
    if (Kind === DATA_FRAME && Length <= 12 + MAX_DATA_BYTES) {
      this.#Skip = Length;
    } else if (Kind === MESSAGE_FRAME && Length && Length <= MAX_MESSAGE_BYTES) {
      this.#Message = Buffer.allocUnsafe(Length);
      this.#MessageBytes = 0;
    } else {
      throw new TransferProtocolError('Bad frame');
    }
  }

  #Take(Text: Buffer): void {
    this.#Message = null;
    // Lists are long, and the business of the ends.
    if (Text.toString('latin1', 0, 32).includes(LIST_MARK)) return;
    let Said: unknown;
    try {
      Said = JSON.parse(Text.toString('utf8'));
    } catch {
      throw new TransferProtocolError('Bad message');
    }
    if (!Said || typeof Said !== 'object') throw new TransferProtocolError('Bad message');
    this.#Found(Said as FileTransferMessage);
  }
}

interface End {
  Which: RelayEnd;
  Socket: Duplex;
  HeardAt: number;
  /** It may say nothing: the other one does not keep up, and it is not listened to. */
  IsHeld: boolean;
}

export class FileRelay {
  readonly #Hooks: TransferHooks;
  /** The connections there are now. With two of them, files travel. */
  readonly #Ends = new Map<RelayEnd, End>();
  #Outcome: TransferOutcome | null = null;
  #Timer: NodeJS.Timeout | null = null;

  constructor(Hooks: TransferHooks) {
    this.#Hooks = Hooks;
  }

  get Attached(): boolean {
    return this.#Ends.size === 2;
  }

  Has(Which: RelayEnd): boolean {
    return this.#Ends.has(Which);
  }

  /** A connection from one of the ends. Nothing is read from it until the other is there. */
  Attach(Socket: Duplex, Which: RelayEnd): void {
    if (this.#Outcome) {
      SayItIsOver(Socket, this.#Outcome);
      return;
    }
    const WasGoing = this.Attached;
    const Before = this.#Ends.get(Which);
    if (WasGoing) this.#HangUp();
    else Before?.Socket.destroy();
    const Mine: End = { Which, Socket, HeardAt: Date.now(), IsHeld: false };
    this.#Ends.set(Which, Mine);
    Socket.on('error', () => this.#Lose(Mine));
    Socket.on('close', () => this.#Lose(Mine));
    this.#Timer ??= setInterval(() => this.#Look(), LOOK_MS).unref();
    const [Sender, Receiver] = [this.#Ends.get('sender'), this.#Ends.get('receiver')];
    if (Sender && Receiver) {
      this.#PassOn(Sender, Receiver);
      this.#PassOn(Receiver, Sender);
    } else if (WasGoing) {
      // The other one was talking to a connection that is gone.
      this.#Hooks.OnDetached?.();
    }
  }

  /** End it. What the receiver has of it is for whoever stops it to have removed. */
  Stop(Code: FileTransferFailure, Error: string): void {
    if (this.#Outcome) return;
    // Nothing can be said in the middle of somebody else's sentence.
    this.#HangUp();
    this.#Finish({ Ok: false, Code, Error });
  }

  #PassOn(From: End, To: End): void {
    const Finder = new MessageFinder((Message) => this.#Hear(From, Message));
    From.HeardAt = Date.now();
    To.Socket.on('drain', () => {
      if (!From.IsHeld) return;
      From.IsHeld = false;
      From.HeardAt = Date.now();
      From.Socket.resume();
    });
    From.Socket.on('data', (Chunk: Buffer) => {
      if (this.#Ends.get(From.Which) !== From) return;
      From.HeardAt = Date.now();
      const IsFull = !To.Socket.write(Chunk) && To.Socket.writableLength > MAX_HELD_BYTES;
      if (IsFull) {
        From.IsHeld = true;
        From.Socket.pause();
      }
      try {
        Finder.Read(Chunk);
      } catch {
        this.Stop('failed', 'The other end sent something that makes no sense');
      }
    });
    From.Socket.on('end', () => {
      // Once it is over they hang up on each other. Before that, it was lost.
      if (this.#Outcome) To.Socket.end();
      else this.#Lose(From);
    });
  }

  #Hear(From: End, Message: FileTransferMessage): void {
    if (this.#Outcome) return;
    if (Message.type === 'stop') {
      this.#Finish({ Ok: false, Code: Message.code, Error: String(Message.error) });
    } else if (From.Which === 'sender') {
      if (Message.type !== 'offer') return;
      const { Files, Folders, Bytes } = Message;
      if (![Files, Folders, Bytes].every(IsCount)) throw new TransferProtocolError('Bad offer');
      this.#Hooks.OnOffer?.({ Files, Folders, Bytes });
    } else if (Message.type === 'progress') {
      if (IsCount(Message.bytes) && IsCount(Message.files)) {
        this.#Hooks.OnProgress?.(Message.bytes, Message.files);
      }
    } else if (Message.type === 'done') {
      this.#Finish({ Ok: true, Result: Message.result });
    }
  }

  #Look(): void {
    const Now = Date.now();
    for (const Each of [...this.#Ends.values()]) {
      const Patience = this.Attached ? SILENT_MS : LONE_MS;
      if (!Each.IsHeld && Now - Each.HeardAt > Patience) this.#Lose(Each);
    }
  }

  /** Without one of them, the other has to begin again as well. */
  #Lose(Gone: End): void {
    if (this.#Outcome || this.#Ends.get(Gone.Which) !== Gone) return;
    this.#HangUp();
    this.#Hooks.OnDetached?.();
  }

  #HangUp(): void {
    if (this.#Timer) clearInterval(this.#Timer);
    this.#Timer = null;
    const Both = [...this.#Ends.values()];
    this.#Ends.clear();
    for (const { Socket } of Both) Socket.destroy();
  }

  #Finish(Outcome: TransferOutcome): void {
    if (this.#Outcome) return;
    this.#Outcome = Outcome;
    if (this.#Timer) clearInterval(this.#Timer);
    this.#Timer = null;
    // The last words are still on their way, in both directions.
    for (const { Socket } of this.#Ends.values()) {
      const Give = setTimeout(() => Socket.destroy(), CLOSE_MS).unref();
      Socket.once('close', () => clearTimeout(Give));
    }
    this.#Hooks.OnEnd(Outcome);
  }
}
