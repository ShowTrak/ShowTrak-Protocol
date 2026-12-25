// Squirrel.Windows start-up runs: whether this process is one, and which.
//
// Around an install, an update or an uninstall on Windows, Squirrel starts the
// app with one of four switches as its first argument, and expects it to do its
// housekeeping and exit instead of starting up:
//
//   --squirrel-install    the app was just installed
//   --squirrel-updated    the app was just updated (run in the new version)
//   --squirrel-obsolete   this version was just replaced by an update
//   --squirrel-uninstall  the app is about to be removed
//
// --squirrel-firstrun is not one of them: that is the ordinary first launch
// after an install.
//
// The apps read this from the electron-squirrel-startup package, which answered
// the same way: on Windows only, and from the first argument only. This half
// needs no Electron, so an app's Logger, its lowest module, can ask (a Squirrel
// run leaves no log file behind). Acting on a run is HandleSquirrelStartup, in
// @showtrak/protocol/electron-main.

export type SquirrelStartupEvent = 'install' | 'updated' | 'obsolete' | 'uninstall';

const EVENTS = new Map<unknown, SquirrelStartupEvent>([
  ['--squirrel-install', 'install'],
  ['--squirrel-updated', 'updated'],
  ['--squirrel-obsolete', 'obsolete'],
  ['--squirrel-uninstall', 'uninstall'],
]);

/** The Squirrel run this process was started for, or null for an ordinary launch. */
export function GetSquirrelStartupEvent(
  Argv: readonly unknown[] = process.argv,
  Platform: string = process.platform
): SquirrelStartupEvent | null {
  if (Platform !== 'win32') return null;
  return EVENTS.get(Argv[1]) ?? null;
}

/** Whether this process is a Squirrel install, update or uninstall run. */
export function IsSquirrelStartupRun(
  Argv: readonly unknown[] = process.argv,
  Platform: string = process.platform
): boolean {
  return GetSquirrelStartupEvent(Argv, Platform) !== null;
}
