// Where what is received goes: a folder that somebody picked, or a temporary one, which
// each transfer has to itself in a folder only this user can read.
import { randomBytes } from 'crypto';
import os from 'os';
import path from 'path';
import type { FileConflicts, FileTransferProblem } from '@showtrak/protocol';
import { ExplainFileError, FileProblem } from './errors';
import { LocalFiles } from './files';
import { PutInPlace } from './put';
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

/** A name beside which nothing of that name is there yet, made after the time. */
async function MakeStamped<T>(Parent: string, Make: (Name: string) => Promise<T>): Promise<T> {
  const Stamp = StampOf(new Date());
  for (let Number = 1; ; Number += 1) {
    try {
      return await Make(Number === 1 ? Stamp : `${Stamp} (${Number})`);
    } catch (Err) {
      if ((Err as NodeJS.ErrnoException).code !== 'EEXIST' || Number >= 1000) throw Err;
    }
  }
}

const MarkBeside = (Parent: string, Name: string) => path.join(Parent, `.${Name}.incomplete`);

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
      return await MakeStamped(Parent, async (Name) => {
        const Folder = path.join(Parent, Name);
        const Mark = MarkBeside(Parent, Name);
        await LocalFiles.mkdir(Folder, { mode: 0o700 });
        await LocalFiles.writeFile(Mark, '');
        Made = { Folder, Mark };
        return Folder;
      });
    },
    async Keep() {
      if (Made) await LocalFiles.rm(Made.Mark, { force: true });
    },
    async Discard() {
      if (Made) await RemoveMarked(Made.Folder, Made.Mark);
    },
  };
}

/** What a transfer has of its own in a folder somebody picked, while it is under way. */
const PART = /^\.ShowTrak [0-9a-f]{16}\.incomplete$/;

export interface PickedFolder extends FileDestination {
  /** Once it is over: where things ended up, at the top of the folder. */
  readonly Placed: string[];
}

/**
 * A folder somebody picked. Nothing is seen in it before all of it is there: until then
 * it is in a hidden folder inside, on the same disk, so that putting it in place takes no
 * time and a transfer that is stopped leaves nothing behind.
 */
export function FolderPlace(
  AppName: string,
  Folder: string,
  Conflicts: FileConflicts
): PickedFolder {
  const Placed: string[] = [];
  let Made: { Part: string; Mark: string } | null = null;
  return {
    Disk: Folder,
    Placed,
    async Open() {
      const Part = path.join(Folder, `.ShowTrak ${randomBytes(8).toString('hex')}.incomplete`);
      // Noted first: one that was cut off is then found again, wherever it is.
      const Parent = await PrivateFolder(await TemporaryBase(), AppName);
      const Mark = await MakeStamped(Parent, async (Name) => {
        const At = MarkBeside(Parent, Name);
        await LocalFiles.writeFile(At, Part, { flag: 'wx' });
        return At;
      });
      Made = { Part, Mark };
      try {
        await LocalFiles.mkdir(Part);
      } catch (Err) {
        if ((Err as NodeJS.ErrnoException).code !== 'ENOENT') throw Err;
        // Not one of the files, which is what it would sound like.
        throw new FileProblem(`The folder to save in does not exist: ${Folder}`);
      }
      return Part;
    },
    async Keep() {
      if (!Made) return;
      const Problems: FileTransferProblem[] = [];
      for (const Name of await LocalFiles.readdir(Made.Part)) {
        try {
          Placed.push(await PutInPlace(path.join(Made.Part, Name), Folder, Name, Conflicts));
        } catch (Err) {
          Problems.push({ Path: Name, Error: ExplainFileError(Err) });
        }
      }
      await RemoveMarked(Made.Part, Made.Mark);
      return Problems;
    },
    async Discard() {
      if (Made) await RemoveMarked(Made.Part, Made.Mark);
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
      const Mark = path.join(Parent, Name);
      const Elsewhere = await LocalFiles.readFile(Mark, 'utf8');
      if (Elsewhere && !(path.isAbsolute(Elsewhere) && PART.test(path.basename(Elsewhere))))
        continue;
      await RemoveMarked(Elsewhere || path.join(Parent, Folder), Mark);
      Removed += 1;
    }
  } catch (Err) {
    if ((Err as NodeJS.ErrnoException).code !== 'ENOENT') throw Err;
  }
  return Removed;
}
