// One connection of a transfer: messages and file contents over a byte stream, and
// noticing that the other end has gone.
//
// A frame is a kind (1 byte), a length (4, big endian), and that many bytes: a JSON
// message, or a file's number (4), a position in it (8) and what is there. There is no
// WebSocket around it: its masking alone costs more than the encryption does.
import type { Duplex } from 'stream';
import type {
  FileTransferFailure,
  FileTransferMessage,
  FileTransferResult,
  FileTransferTotals,
} from '@showtrak/protocol';

export const MESSAGE_FRAME = 1;
export const DATA_FRAME = 2;
export const FRAME_HEADER_BYTES = 5;
/** In front of a file's contents: the frame's header, the file and the position. */
export const DATA_HEADER_BYTES = FRAME_HEADER_BYTES + 12;
/** The most of a file in one frame. */
export const MAX_DATA_BYTES = 1024 * 1024;
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

const PING_MS = 3_000;
// The network gives no sign of a cable that was pulled out.
export const SILENT_MS = 12_000;
/** What the other end gets to close a connection as well. */
const CLOSE_MS = 5_000;

export type TransferOutcome =
  | { Ok: true; Result: FileTransferResult }
  | { Ok: false; Code: FileTransferFailure; Error: string };

/** How a transfer tells the app what happens. */
export interface TransferHooks {
  /** The receiver knows how much is coming. */
  OnOffer?(Totals: FileTransferTotals): void;
  /** What is on the receiver's disk by now. */
  OnProgress?(Bytes: number, Files: number): void;
  /** The connection was lost. The transfer waits for another (`Attach`), or `Stop`. */
  OnDetached?(): void;
  /** It is over. Said once. */
  OnEnd(Outcome: TransferOutcome): void;
}

/** What the other end said makes no sense. It ends the transfer. */
export class TransferProtocolError extends Error {}

export interface LinkHandlers {
  Message(Message: FileTransferMessage): void;
  Data(Index: number, Offset: number, Piece: Buffer): void;
  /** Either handler threw. */
  Broken(Err: Error): void;
  /** Said once, and not after `Close`. */
  Lost(): void;
}

/** Write the header for a file's contents that follow it. */
export function WriteDataHeader(
  Target: Buffer,
  At: number,
  Index: number,
  Offset: number,
  Length: number
): void {
  Target.writeUInt8(DATA_FRAME, At);
  Target.writeUInt32BE(12 + Length, At + 1);
  Target.writeUInt32BE(Index, At + 5);
  Target.writeUInt32BE(Math.floor(Offset / 0x1_0000_0000), At + 9);
  Target.writeUInt32BE(Offset % 0x1_0000_0000, At + 13);
}

export class TransferLink {
  readonly #Socket: Duplex;
  readonly #Handlers: LinkHandlers;
  readonly #Timer: NodeJS.Timeout;
  #Closed = false;
  #Paused = false;
  #HeardAt = Date.now();
  #SaidAt = 0;
  /** Writes nobody has said anything about yet. */
  readonly #Writing = new Set<() => void>();

  readonly #Header = Buffer.alloc(DATA_HEADER_BYTES);
  #HeaderBytes = 0;
  #Message: Buffer | null = null;
  #MessageBytes = 0;
  #DataLeft = 0;
  #DataIndex = 0;
  #DataOffset = 0;

  constructor(Socket: Duplex, Handlers: LinkHandlers) {
    this.#Socket = Socket;
    this.#Handlers = Handlers;
    Socket.on('data', (Chunk: Buffer) => this.#Read(Chunk));
    Socket.on('error', () => this.#Lose());
    Socket.on('end', () => this.#Lose());
    Socket.on('close', () => {
      this.#Lose();
      // Not every stream says what became of a write it was in the middle of.
      for (const Settle of [...this.#Writing]) Settle();
    });
    this.#Timer = setInterval(() => this.#Tick(), PING_MS);
    this.#Timer.unref();
  }

  get Open(): boolean {
    return !this.#Closed;
  }

  Send(Message: FileTransferMessage): void {
    if (this.#Closed) return;
    const Text = Buffer.from(JSON.stringify(Message));
    const Frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + Text.length);
    Frame.writeUInt8(MESSAGE_FRAME, 0);
    Frame.writeUInt32BE(Text.length, 1);
    Text.copy(Frame, FRAME_HEADER_BYTES);
    this.#SaidAt = Date.now();
    this.#Socket.write(Frame);
  }

  /** Send whole frames as they are. Settles once the bytes are no longer needed. */
  SendFrames(Frames: Buffer): Promise<void> {
    if (this.#Closed) return Promise.resolve();
    this.#SaidAt = Date.now();
    return new Promise((Resolve) => {
      const Settle = () => {
        this.#Writing.delete(Settle);
        Resolve();
      };
      this.#Writing.add(Settle);
      // With an error too, when the connection goes: `Lost` says so.
      this.#Socket.write(Frames, Settle);
    });
  }

  /** Take nothing more for now: the other end will notice, and wait. */
  Pause(): void {
    if (this.#Closed || this.#Paused) return;
    this.#Paused = true;
    this.#Socket.pause();
  }

  Resume(): void {
    if (this.#Closed || !this.#Paused) return;
    this.#Paused = false;
    this.#HeardAt = Date.now();
    this.#Socket.resume();
  }

  /**
   * Close it once what was said has gone out and the other end has closed it too.
   * Closed at once, with something still coming in, a system may take back what was
   * said last (Windows does), and the other end never knows that it is over.
   */
  Close(): void {
    if (this.#Closed) return;
    this.#Finish();
    const Socket = this.#Socket;
    const Give = setTimeout(() => Socket.destroy(), CLOSE_MS);
    Give.unref();
    Socket.once('close', () => clearTimeout(Give));
    Socket.once('end', () => Socket.destroy());
    // Whatever still comes in is thrown away, or the other end could not finish writing.
    Socket.resume();
    Socket.end();
  }

  #Finish(): void {
    this.#Closed = true;
    clearInterval(this.#Timer);
  }

  #Lose(): void {
    if (this.#Closed) return;
    this.#Finish();
    this.#Socket.destroy();
    this.#Handlers.Lost();
  }

  #Tick(): void {
    const Now = Date.now();
    // While this end takes nothing, that nothing comes says nothing.
    if (!this.#Paused && Now - this.#HeardAt > SILENT_MS) {
      this.#Lose();
      return;
    }
    if (Now - this.#SaidAt >= PING_MS) this.Send({ type: 'ping' });
  }

  #Read(Chunk: Buffer): void {
    if (this.#Closed) return;
    this.#HeardAt = Date.now();
    try {
      let At = 0;
      while (At < Chunk.length && !this.#Closed) At += this.#Take(Chunk, At);
    } catch (Err) {
      if (!this.#Closed) this.#Handlers.Broken(Err as Error);
    }
  }

  /** Use some of what came in, and say how much. */
  #Take(Chunk: Buffer, At: number): number {
    if (this.#DataLeft > 0) return this.#TakeData(Chunk, At);
    if (this.#Message) return this.#TakeMessage(this.#Message, Chunk, At);
    const Wanted = this.#HeaderBytes >= FRAME_HEADER_BYTES ? DATA_HEADER_BYTES : FRAME_HEADER_BYTES;
    const Used = Chunk.copy(this.#Header, this.#HeaderBytes, At, At + Wanted - this.#HeaderBytes);
    this.#HeaderBytes += Used;
    if (this.#HeaderBytes === Wanted) this.#ReadHeader();
    return Used;
  }

  #ReadHeader(): void {
    const Kind = this.#Header.readUInt8(0);
    const Length = this.#Header.readUInt32BE(1);
    if (Kind === MESSAGE_FRAME) {
      if (!Length || Length > MAX_MESSAGE_BYTES) throw new TransferProtocolError('Bad message');
      this.#Message = Buffer.allocUnsafe(Length);
      this.#MessageBytes = 0;
      this.#HeaderBytes = 0;
      return;
    }
    if (Kind !== DATA_FRAME || Length <= 12 || Length > 12 + MAX_DATA_BYTES) {
      throw new TransferProtocolError('Bad frame');
    }
    if (this.#HeaderBytes < DATA_HEADER_BYTES) return;
    this.#DataIndex = this.#Header.readUInt32BE(5);
    this.#DataOffset = this.#Header.readUInt32BE(9) * 0x1_0000_0000 + this.#Header.readUInt32BE(13);
    this.#DataLeft = Length - 12;
    this.#HeaderBytes = 0;
  }

  #TakeData(Chunk: Buffer, At: number): number {
    const Piece = Chunk.subarray(At, At + this.#DataLeft);
    const Offset = this.#DataOffset;
    this.#DataLeft -= Piece.length;
    this.#DataOffset += Piece.length;
    this.#Handlers.Data(this.#DataIndex, Offset, Piece);
    return Piece.length;
  }

  #TakeMessage(Message: Buffer, Chunk: Buffer, At: number): number {
    const Used = Chunk.copy(Message, this.#MessageBytes, At);
    this.#MessageBytes += Used;
    if (this.#MessageBytes < Message.length) return Used;
    this.#Message = null;
    let Said: unknown;
    try {
      Said = JSON.parse(Message.toString('utf8'));
    } catch {
      throw new TransferProtocolError('Bad message');
    }
    if (!Said || typeof Said !== 'object') throw new TransferProtocolError('Bad message');
    if ((Said as FileTransferMessage).type !== 'ping') {
      this.#Handlers.Message(Said as FileTransferMessage);
    }
    return Used;
  }
}

const Ignore = () => undefined;

/** A connection for a transfer that is over: the word of it had got lost. */
export function SayItIsOver(Socket: Duplex, Outcome: TransferOutcome): void {
  if (Outcome.Ok) {
    Socket.destroy();
    return;
  }
  const Link = new TransferLink(Socket, {
    Message: Ignore,
    Data: Ignore,
    Broken: Ignore,
    Lost: Ignore,
  });
  Link.Send({ type: 'stop', code: Outcome.Code, error: Outcome.Error });
  Link.Close();
}
