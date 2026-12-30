// How much room there is, and how much a transfer needs.
import path from 'path';
import type { FileTransferTotals } from '@showtrak/protocol';
import { LocalFiles } from './files';

// Every file takes up whole blocks, and an entry in its folder.
const PER_FILE_BYTES = 4096;
// A machine whose disk is full to the brim has worse problems than a missing file.
const KEEP_FREE_BYTES = 500 * 1024 * 1024;
const KEEP_FREE_SHARE = 0.05;

export interface DiskSpace {
  Free: number;
  Total: number;
}

/** The disk a path is on, or will be on once it is made. */
export async function FreeSpace(Target: string): Promise<DiskSpace> {
  for (let At = path.resolve(Target); ; At = path.dirname(At)) {
    try {
      const Stats = await LocalFiles.statfs(At);
      return { Free: Stats.bavail * Stats.bsize, Total: Stats.blocks * Stats.bsize };
    } catch (Err) {
      const Missing = (Err as NodeJS.ErrnoException).code === 'ENOENT';
      if (!Missing || path.dirname(At) === At) throw Err;
    }
  }
}

/** What has to be free for this much more to fit, and leave the machine some. */
export function SpaceNeeded(Totals: FileTransferTotals, Disk: DiskSpace): number {
  return (
    Totals.Bytes +
    (Totals.Files + Totals.Folders) * PER_FILE_BYTES +
    Math.min(KEEP_FREE_BYTES, Math.round(Disk.Total * KEEP_FREE_SHARE))
  );
}

const UNITS = ['KB', 'MB', 'GB', 'TB'];

function Size(Bytes: number): string {
  let Value = Bytes / 1000;
  let Unit = 0;
  while (Value >= 999.5 && Unit < UNITS.length - 1) {
    Value /= 1000;
    Unit += 1;
  }
  return `${Value < 9.95 ? Value.toFixed(1) : Math.round(Value)} ${UNITS[Unit]}`;
}

/** Why it does not fit, in one sentence, or null when it does. */
export function SpaceShortfall(Totals: FileTransferTotals, Disk: DiskSpace): string | null {
  const Needed = SpaceNeeded(Totals, Disk);
  if (Needed <= Disk.Free) return null;
  return `Not enough disk space: ${Size(Needed)} needed, ${Size(Disk.Free)} free`;
}
