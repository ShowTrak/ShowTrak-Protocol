// What is in the files and folders that are to be sent.
import type { Stats } from 'fs';
import path from 'path';
import type {
  FileTransferEntry,
  FileTransferProblem,
  FileTransferTotals,
} from '@showtrak/protocol';
import { LocalFiles } from './files';
import { ExplainFileError } from './errors';
import { LinkStaysInside, NumberedName } from './names';

const AT_ONCE = 64;
/** The list is kept in memory, on both ends. */
export const MAX_ENTRIES = 1_000_000;
/** And so are the names in it, all of them together. */
export const MAX_NAME_CHARS = 200_000_000;
/** How many problems are described. All of them are counted. */
export const MAX_PROBLEMS = 20;

export interface FileManifest extends FileTransferTotals {
  Entries: FileTransferEntry[];
  /** Where each entry is on this machine. */
  Paths: string[];
  /** What could not be listed. */
  Failed: number;
  Problems: FileTransferProblem[];
}

const IsExecutable = (Info: Stats) => process.platform !== 'win32' && (Info.mode & 0o111) !== 0;

class Scan {
  readonly Manifest: FileManifest = {
    Entries: [],
    Paths: [],
    Files: 0,
    Folders: 0,
    Bytes: 0,
    Failed: 0,
    Problems: [],
  };
  readonly #Signal: AbortSignal | undefined;
  #NameChars = 0;

  constructor(Signal?: AbortSignal) {
    this.#Signal = Signal;
  }

  #Fail(Sent: string, Error: string): void {
    this.Manifest.Failed += 1;
    if (this.Manifest.Problems.length < MAX_PROBLEMS) {
      this.Manifest.Problems.push({ Path: Sent, Error });
    }
  }

  #Add(Entry: FileTransferEntry, Local: string): void {
    if (this.Manifest.Entries.length >= MAX_ENTRIES) {
      throw new Error(`More than ${MAX_ENTRIES.toLocaleString('en')} files cannot be sent at once`);
    }
    this.#NameChars += Entry.p.length + (Entry.t?.length ?? 0);
    if (this.#NameChars > MAX_NAME_CHARS) {
      throw new Error('These are too many files with long names to be sent at once');
    }
    this.Manifest.Entries.push(Entry);
    this.Manifest.Paths.push(Local);
  }

  #AddFile(Local: string, Sent: string, Info: Stats): void {
    this.#Add(
      {
        p: Sent,
        k: 'f',
        s: Info.size,
        m: Math.round(Info.mtimeMs),
        ...(IsExecutable(Info) ? { x: 1 as const } : null),
      },
      Local
    );
    this.Manifest.Files += 1;
    this.Manifest.Bytes += Info.size;
  }

  /** One of the things that were picked. A link is taken for what it points at. */
  async Pick(Local: string, Name: string): Promise<void> {
    try {
      const Info = await LocalFiles.stat(Local);
      if (Info.isDirectory()) await this.#Folder(Local, Name, []);
      else if (Info.isFile()) this.#AddFile(Local, Name, Info);
      else this.#Fail(Name, 'It is not a file or a folder');
    } catch (Err) {
      this.#Signal?.throwIfAborted();
      if (!(Err as NodeJS.ErrnoException).code) throw Err;
      this.#Fail(Name, ExplainFileError(Err));
    }
  }

  /** `Above` are the folders between what was picked and this one. */
  async #Folder(Local: string, Sent: string, Above: string[]): Promise<void> {
    this.#Signal?.throwIfAborted();
    const Children = await LocalFiles.readdir(Local, { withFileTypes: true });
    this.#Add({ p: Sent, k: 'd' }, Local);
    this.Manifest.Folders += 1;
    Children.sort((A, B) => (A.name < B.name ? -1 : 1));
    const Folders: string[] = [];
    for (let At = 0; At < Children.length; At += AT_ONCE) {
      this.#Signal?.throwIfAborted();
      const Looks = Children.slice(At, At + AT_ONCE).map(async (Child) => {
        const Below = path.join(Local, Child.name);
        const SentBelow = `${Sent}/${Child.name}`;
        try {
          if (Child.isDirectory()) return () => void Folders.push(Child.name);
          if (Child.isSymbolicLink()) return await this.#Link(Below, SentBelow, Above);
          const Info = await LocalFiles.lstat(Below);
          if (!Info.isFile()) return () => this.#Fail(SentBelow, 'It is not a file or a folder');
          return () => this.#AddFile(Below, SentBelow, Info);
        } catch (Err) {
          return () => this.#Fail(SentBelow, ExplainFileError(Err));
        }
      });
      // In the order of their names, whichever was looked at first.
      for (const Take of await Promise.all(Looks)) Take();
    }
    for (const Name of Folders) {
      const SentBelow = `${Sent}/${Name}`;
      try {
        await this.#Folder(path.join(Local, Name), SentBelow, [...Above, Name]);
      } catch (Err) {
        this.#Signal?.throwIfAborted();
        if (!(Err as NodeJS.ErrnoException).code) throw Err;
        this.#Fail(SentBelow, ExplainFileError(Err));
      }
    }
  }

  async #Link(Local: string, Sent: string, Above: string[]): Promise<() => void> {
    const Target = (await LocalFiles.readlink(Local)).replaceAll(path.sep, '/');
    if (LinkStaysInside(Above, Target)) {
      return () => this.#Add({ p: Sent, k: 'l', t: Target }, Local);
    }
    // It points out of what is sent, where the other machine has nothing.
    const Info = await LocalFiles.stat(Local);
    if (Info.isFile()) return () => this.#AddFile(Local, Sent, Info);
    return () => this.#Fail(Sent, 'It is a link to a folder somewhere else');
  }
}

/** The name something picked is sent under. A whole drive has none of its own. */
function NameOf(Local: string): string {
  return path.basename(Local) || Local.replace(/[^\p{L}\p{N}]/gu, '') || 'Disk';
}

/** List what is to be sent: absolute paths of files and folders on this machine. */
export async function ScanSources(
  Sources: string[],
  Options: { Signal?: AbortSignal } = {}
): Promise<FileManifest> {
  const Work = new Scan(Options.Signal);
  const Taken = new Set<string>();
  for (const Source of Sources) {
    const Local = path.resolve(Source);
    const Name = NameOf(Local);
    let Sent = Name;
    for (let Number = 2; Taken.has(Sent.toLowerCase()); Number += 1) {
      Sent = NumberedName(Name, Number);
    }
    Taken.add(Sent.toLowerCase());
    await Work.Pick(Local, Sent);
  }
  return Work.Manifest;
}
