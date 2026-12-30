// Keeps what is received from running ahead of the disk.
//
// A system takes writes into memory, as fast as they come, and brings them to the disk
// later. That looks fast, and is not: with hundreds of megabytes waiting, any program
// that wants one small file to be on the disk can be held up until all of it is there.
// Both apps save their settings that way, and one that is held up for seconds is
// offline. So large files are flushed as they come in, and only as much is let ahead of
// the disk as it can write in half a second: a fast disk is never waited for.
import type { FileHandle } from 'fs/promises';

const MB = 1024 * 1024;
const LEAST_AHEAD = 16 * MB;
const MOST_AHEAD = 512 * MB;
const SECONDS_AHEAD = 0.5;
// Until it has been seen what the disk can do.
const FIRST_RATE = 100 * MB;
/** Less than this says nothing about a disk. */
const LEAST_MEASURED = 4 * MB;
// Each holds one of the four threads that everything an app does with files shares.
const AT_ONCE = 2;

/** Not every disk can be told to flush. Only these mean that the file is not on it. */
const LOST = new Set(['EIO', 'ENOSPC', 'EDQUOT']);

/** One for all the files of a transfer. */
export class DiskPace {
  #Rate = FIRST_RATE;
  #Unflushed = 0;
  #Running = 0;
  readonly #Waiting: (() => void)[] = [];

  /** How much may be written and not flushed, in all. */
  get Ahead(): number {
    return Math.min(MOST_AHEAD, Math.max(LEAST_AHEAD, this.#Rate * SECONDS_AHEAD));
  }

  get TooFar(): boolean {
    return this.#Unflushed > this.Ahead;
  }

  Wrote(Bytes: number): void {
    this.#Unflushed += Bytes;
  }

  /** These are flushed, or not worth it, or of a file that goes again. */
  Forget(Bytes: number): void {
    this.#Unflushed -= Bytes;
  }

  /** Bring a file to the disk, `Bytes` of which are not there yet. */
  async Flush(File: FileHandle, Bytes: number): Promise<void> {
    if (this.#Running >= AT_ONCE) {
      await new Promise<void>((Resolve) => this.#Waiting.push(Resolve));
    } else this.#Running += 1;
    const Since = performance.now();
    try {
      await File.datasync();
      const Seconds = Math.max(1, performance.now() - Since) / 1000;
      if (Bytes >= LEAST_MEASURED) this.#Rate = (this.#Rate + Bytes / Seconds) / 2;
    } catch (Err) {
      if (LOST.has((Err as NodeJS.ErrnoException).code ?? '')) throw Err;
    } finally {
      this.Forget(Bytes);
      const Next = this.#Waiting.shift();
      if (Next) Next();
      else this.#Running -= 1;
    }
  }
}
