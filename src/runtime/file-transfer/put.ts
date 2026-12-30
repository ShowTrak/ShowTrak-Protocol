// What was received, moved to where it belongs.
import path from 'path';
import type { FileConflicts } from '@showtrak/protocol';
import { FileProblem } from './errors';
import { LocalFiles } from './files';
import { NumberedName } from './names';

const TRIES = 5;
const TRY_AGAIN_MS = 150;
const MAX_NUMBER = 1000;

const Look = (Target: string) =>
  LocalFiles.lstat(Target).catch((Err: NodeJS.ErrnoException) => {
    if (Err.code === 'ENOENT') return null;
    throw Err;
  });

async function Rename(From: string, To: string): Promise<void> {
  for (let Try = 1; ; Try += 1) {
    try {
      await LocalFiles.rename(From, To);
      return;
    } catch (Err) {
      // On Windows a virus scanner may still be reading what was just written.
      const Busy = ['EPERM', 'EACCES', 'EBUSY'].includes((Err as NodeJS.ErrnoException).code ?? '');
      if (process.platform !== 'win32' || !Busy || Try >= TRIES) throw Err;
      await new Promise((Resolve) => setTimeout(Resolve, TRY_AGAIN_MS));
    }
  }
}

async function UnusedIn(Folder: string, Name: string): Promise<string> {
  for (let Number = 1; Number <= MAX_NUMBER; Number += 1) {
    const Target = path.join(Folder, NumberedName(Name, Number));
    if (!(await Look(Target))) return Target;
  }
  throw new FileProblem('There are too many of that name');
}

/**
 * Put it in a folder on the same disk, and answer where it went. `replace` replaces files
 * and merges folders: what is in one already and does not come again stays.
 */
export async function PutInPlace(
  From: string,
  Folder: string,
  Name: string,
  Conflicts: FileConflicts
): Promise<string> {
  const Target = path.join(Folder, Name);
  const There = await Look(Target);
  if (!There) {
    await Rename(From, Target);
    return Target;
  }
  if (Conflicts === 'keep-both') {
    const Free = await UnusedIn(Folder, Name);
    await Rename(From, Free);
    return Free;
  }
  const IsFolder = (await LocalFiles.lstat(From)).isDirectory();
  if (There.isDirectory() !== IsFolder) {
    throw new FileProblem(`There is a ${IsFolder ? 'file' : 'folder'} of that name`);
  }
  if (!IsFolder) {
    // Windows never replaces what is read-only, and replacing it is what was asked for.
    if (process.platform === 'win32' && !(There.mode & 0o200)) {
      await LocalFiles.chmod(Target, 0o666);
    }
    await Rename(From, Target);
    return Target;
  }
  let First: unknown = null;
  for (const Inside of await LocalFiles.readdir(From)) {
    try {
      await PutInPlace(path.join(From, Inside), Target, Inside, Conflicts);
    } catch (Err) {
      First ??= Err;
    }
  }
  if (First) throw First;
  await LocalFiles.rmdir(From);
  return Target;
}
