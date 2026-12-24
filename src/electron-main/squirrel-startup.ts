// Squirrel.Windows start-up runs, acted on (main process).
//
// ../runtime/squirrel-startup.ts says what the runs are. What Squirrel leaves
// to the app on each is its shortcuts, which the Update.exe one folder above
// the running version makes and removes, and then to quit rather than start:
//
//   install, updated   Update.exe --createShortcut=<the app's exe>
//   uninstall          Update.exe --removeShortcut=<the app's exe>
//   obsolete           nothing
//
// This is what the electron-squirrel-startup package did, and it is kept as it
// was: the same Update.exe, the same arguments, started detached, the app asked
// to quit once it has finished, and the same answer (true on any of the four
// runs). The package is archived and brought two more (debug and ms) with it.
//
// One thing is added: an Update.exe that cannot be started still ends in the
// app being asked to quit. In the package that was an error event nobody
// listened to, so an uncaught exception in the middle of an install.
import { spawn } from 'child_process';
import { app } from 'electron';
import path from 'path';

import { GetSquirrelStartupEvent } from '../runtime/squirrel-startup';

export interface SquirrelStartupOptions {
  /** Defaults to process.argv. */
  Argv?: readonly unknown[];
  /** Defaults to process.platform: nothing happens outside 'win32'. */
  Platform?: string;
  /** Defaults to process.execPath. */
  ExecPath?: string;
  /** Starts Update.exe and calls Done when it has finished; defaults to spawning it. For tests. */
  Run?: (UpdateExe: string, Args: string[], Done: () => void) => void;
  /** Defaults to Electron's app.quit. For tests. */
  Quit?: () => void;
}

function RunUpdateExe(UpdateExe: string, Args: string[], Done: () => void): void {
  let Finished = false;
  const Finish = () => {
    if (Finished) return;
    Finished = true;
    Done();
  };
  try {
    const Child = spawn(UpdateExe, Args, { detached: true });
    Child.on('error', Finish);
    Child.on('close', Finish);
  } catch {
    Finish();
  }
}

// The answer, once given: a second call must not run Update.exe again.
let Answer: boolean | null = null;

/**
 * Call once, from the app's entry, before anything else starts. On a Squirrel
 * run it has the shortcuts made or removed, asks the app to quit, and returns
 * true: the caller must then not start the app. On an ordinary launch (and
 * outside Windows) it does nothing and returns false.
 */
export function HandleSquirrelStartup(Options: SquirrelStartupOptions = {}): boolean {
  if (Answer !== null) return Answer;
  const Event = GetSquirrelStartupEvent(
    Options.Argv ?? process.argv,
    Options.Platform ?? process.platform
  );
  Answer = Event !== null;
  if (Event === null) return false;

  const Quit = Options.Quit ?? (() => app.quit());
  if (Event === 'obsolete') {
    Quit();
    return true;
  }
  const ExecPath = Options.ExecPath ?? process.execPath;
  const UpdateExe = path.resolve(path.dirname(ExecPath), '..', 'Update.exe');
  const Shortcut = Event === 'uninstall' ? '--removeShortcut' : '--createShortcut';
  (Options.Run ?? RunUpdateExe)(UpdateExe, [`${Shortcut}=${path.basename(ExecPath)}`], Quit);
  return true;
}
