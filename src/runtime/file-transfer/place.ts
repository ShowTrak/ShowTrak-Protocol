// The temporary folder what is received goes in: one of its own for each transfer, in a
// folder only this user can read.
import os from 'os';
import path from 'path';
import { LocalFiles } from './files';
import type { FileDestination } from './receiver';

const LINUX_TMPFS = 0x01021994;
const MARK = /^\.(\d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d(?: \(\d+\))?)\.incomplete$/;

const PrivateName = (AppName: string) => `${AppName} Files`;

/** The system's temporary folder, on a disk: on Linux it is often in memory. */
async function TemporaryBase(): Promise<string> {
  const Base = os.tmpdir();
  if (process.platform !== 'linux') return Base;
  try {
    const InMemory = (await LocalFiles.statfs(Base)).type === LINUX_TMPFS;
    if (InMemory && (await LocalFiles.stat('/var/tmp')).isDirectory()) return '/var/tmp';
  } catch {
    // Then it is what it is.
  }
  return Base;
}

/** Whether this is a real folder of this user's, which nobody else can write to. */
async function IsPrivate(Folder: string): Promise<boolean> {
  const Info = await LocalFiles.lstat(Folder);
  if (!Info.isDirectory()) return false;
  if (process.platform === 'win32') return true;
  if (Info.uid !== process.getuid?.()) return false;
  if (Info.mode & 0o077) await LocalFiles.chmod(Folder, 0o700);
  return true;
}

/**
 * Anyone can make a folder in a shared temporary folder, and be there first. Then this
 * one gets a name nobody could have known.
 */
async function PrivateFolder(Base: string, AppName: string): Promise<string> {
  const Folder = path.join(Base, PrivateName(AppName));
  await LocalFiles.mkdir(Folder, { mode: 0o700 }).catch((Err: NodeJS.ErrnoException) => {
    if (Err.code !== 'EEXIST') throw Err;
  });
  if (await IsPrivate(Folder)) return Folder;
  return await LocalFiles.mkdtemp(`${Folder} `);
}

const Two = (Value: number) => String(Value).padStart(2, '0');

function StampOf(Time: Date): string {
  const Day = [Time.getFullYear(), Two(Time.getMonth() + 1), Two(Time.getDate())].join('-');
  return `${Day} ${[Time.getHours(), Time.getMinutes(), Time.getSeconds()].map(Two).join('.')}`;
}

export interface TemporaryFolder extends FileDestination {
  /** Where it is, once it was made. */
  readonly Path: string | null;
}

/**
 * A new folder for one transfer, named after the time. A file beside it says that it is
 * incomplete for as long as it is, so that one that was cut off by a crash or a power
 * cut can be told from one somebody wants (`ClearAbandonedTransfers`).
 */
export function TemporaryPlace(AppName: string): TemporaryFolder {
  const Base = TemporaryBase();
  let Made: { Folder: string; Mark: string } | null = null;
  return {
    Disk: Base,
    get Path() {
      return Made?.Folder ?? null;
    },
    async Open() {
      const Parent = await PrivateFolder(await Base, AppName);
      const Stamp = StampOf(new Date());
      for (let Number = 1; ; Number += 1) {
        const Name = Number === 1 ? Stamp : `${Stamp} (${Number})`;
        const Folder = path.join(Parent, Name);
        const Mark = path.join(Parent, `.${Name}.incomplete`);
        try {
          await LocalFiles.mkdir(Folder, { mode: 0o700 });
        } catch (Err) {
          if ((Err as NodeJS.ErrnoException).code !== 'EEXIST' || Number >= 1000) throw Err;
          continue;
        }
        await LocalFiles.writeFile(Mark, '');
        Made = { Folder, Mark };
        return Folder;
      }
    },
    async Keep() {
      if (Made) await LocalFiles.rm(Made.Mark, { force: true });
    },
    async Discard() {
      if (Made) await RemoveMarked(Made.Folder, Made.Mark);
    },
  };
}

async function RemoveMarked(Folder: string, Mark: string): Promise<void> {
  // A virus scanner may still be reading what was just written.
  await LocalFiles.rm(Folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  await LocalFiles.rm(Mark, { force: true });
}

/** Remove what an earlier run of the app left incomplete. Not while a transfer runs. */
export async function ClearAbandonedTransfers(AppName: string): Promise<number> {
  const Parent = path.join(await TemporaryBase(), PrivateName(AppName));
  let Removed = 0;
  try {
    if (!(await IsPrivate(Parent))) return 0;
    for (const Name of await LocalFiles.readdir(Parent)) {
      const Folder = MARK.exec(Name)?.[1];
      if (!Folder) continue;
      await RemoveMarked(path.join(Parent, Folder), path.join(Parent, Name));
      Removed += 1;
    }
  } catch (Err) {
    if ((Err as NodeJS.ErrnoException).code !== 'ENOENT') throw Err;
  }
  return Removed;
}
