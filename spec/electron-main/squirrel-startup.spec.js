// src/electron-main/squirrel-startup.ts: what an app does on one of Squirrel's
// install, update and uninstall runs on Windows. It took over from the
// electron-squirrel-startup package and has to do exactly what that did: have
// Squirrel's Update.exe make (or remove) the shortcuts, ask the app to quit,
// and tell the caller not to start the app. What is at stake: an installer
// that leaves no Start Menu or Desktop shortcut, an uninstall that leaves them
// behind, or an app that starts up in the middle of an install.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

const { installModuleMocks, exactly, fresh } = require('../helpers/module-mocks');

// Squirrel's layout: <root>\app-<version>\<exe>, with Update.exe in <root>.
const ROOT = path.resolve('/root', 'showtrak_server');
const EXEC_PATH = path.join(ROOT, 'app-9.8.7', 'showtrak-server.exe');
const UPDATE_EXE = path.join(ROOT, 'Update.exe');

// One set of module stubs at a time: a test that loads the module more than
// once replaces the set it installed before.
let Uninstall = null;
function Mock(t, Mocks) {
  if (Uninstall) Uninstall();
  Uninstall = installModuleMocks(Mocks);
  t.after(() => {
    if (Uninstall) Uninstall();
    Uninstall = null;
  });
}

/**
 * A fresh copy of the module (its answer is kept for the life of the process),
 * with Electron's `app` and child_process stubbed.
 */
function Load(t, { Spawn } = {}) {
  const Calls = { Quit: 0, Spawned: [] };
  Mock(t, [
    { match: exactly('electron'), value: { app: { quit: () => (Calls.Quit += 1) } } },
    {
      match: exactly('child_process'),
      value: {
        spawn(...Args) {
          Calls.Spawned.push(Args);
          if (Spawn) return Spawn(...Args);
          const Child = new EventEmitter();
          Calls.Child = Child;
          return Child;
        },
      },
    },
  ]);
  const { HandleSquirrelStartup } = fresh('electron-main', 'squirrel-startup');
  return { HandleSquirrelStartup, Calls };
}

/** Options that record what would be run, instead of running it. */
function Recorder(Argv) {
  const Seen = { Runs: [], Quit: 0 };
  const Options = {
    Argv,
    Platform: 'win32',
    ExecPath: EXEC_PATH,
    Run: (UpdateExe, Args, Done) => Seen.Runs.push({ UpdateExe, Args, Done }),
    Quit: () => (Seen.Quit += 1),
  };
  return { Seen, Options };
}

for (const Switch of ['--squirrel-install', '--squirrel-updated']) {
  test(`${Switch}: Update.exe creates the shortcuts, then the app is asked to quit`, (t) => {
    const { HandleSquirrelStartup } = Load(t);
    const { Seen, Options } = Recorder(['showtrak-server.exe', Switch, '9.8.7']);
    assert.equal(HandleSquirrelStartup(Options), true);
    assert.equal(Seen.Runs.length, 1);
    // The Update.exe above the versioned folder, named for the app's own exe.
    assert.equal(Seen.Runs[0].UpdateExe, UPDATE_EXE);
    assert.deepEqual(Seen.Runs[0].Args, ['--createShortcut=showtrak-server.exe']);
    // Not before Update.exe has finished.
    assert.equal(Seen.Quit, 0);
    Seen.Runs[0].Done();
    assert.equal(Seen.Quit, 1);
  });
}

test('--squirrel-uninstall: Update.exe removes the shortcuts, then the app is asked to quit', (t) => {
  const { HandleSquirrelStartup } = Load(t);
  const { Seen, Options } = Recorder(['showtrak-server.exe', '--squirrel-uninstall', '9.8.7']);
  assert.equal(HandleSquirrelStartup(Options), true);
  assert.equal(Seen.Runs.length, 1);
  assert.equal(Seen.Runs[0].UpdateExe, UPDATE_EXE);
  assert.deepEqual(Seen.Runs[0].Args, ['--removeShortcut=showtrak-server.exe']);
  assert.equal(Seen.Quit, 0);
  Seen.Runs[0].Done();
  assert.equal(Seen.Quit, 1);
});

test('--squirrel-obsolete: nothing to run, the app is asked to quit at once', (t) => {
  const { HandleSquirrelStartup } = Load(t);
  const { Seen, Options } = Recorder(['showtrak-server.exe', '--squirrel-obsolete', '9.8.6']);
  assert.equal(HandleSquirrelStartup(Options), true);
  assert.deepEqual(Seen.Runs, []);
  assert.equal(Seen.Quit, 1);
});

test('an exe name with spaces is passed whole', (t) => {
  // ShowTrak Timers' exe on Windows is "ShowTrak Timers.exe".
  const { HandleSquirrelStartup } = Load(t);
  const { Seen, Options } = Recorder(['ShowTrak Timers.exe', '--squirrel-install', '2.0.2']);
  Options.ExecPath = path.join(ROOT, 'app-2.0.2', 'ShowTrak Timers.exe');
  assert.equal(HandleSquirrelStartup(Options), true);
  assert.deepEqual(Seen.Runs[0].Args, ['--createShortcut=ShowTrak Timers.exe']);
});

test('an ordinary launch does nothing and says to start the app', (t) => {
  for (const Argv of [
    ['showtrak-server.exe'],
    ['showtrak-server.exe', '--squirrel-firstrun'],
    ['showtrak-server.exe', 'C:\\shows\\Main.ShowTrak'],
  ]) {
    const { HandleSquirrelStartup } = Load(t);
    const { Seen, Options } = Recorder(Argv);
    assert.equal(HandleSquirrelStartup(Options), false, JSON.stringify(Argv));
    assert.deepEqual(Seen, { Runs: [], Quit: 0 });
  }
});

test('nothing happens outside Windows, whatever the arguments', (t) => {
  for (const Platform of ['darwin', 'linux']) {
    const { HandleSquirrelStartup } = Load(t);
    const { Seen, Options } = Recorder(['app', '--squirrel-install', '9.8.7']);
    assert.equal(HandleSquirrelStartup({ ...Options, Platform }), false);
    assert.deepEqual(Seen, { Runs: [], Quit: 0 });
  }
});

test('it acts once: a second call gives the same answer and runs nothing', (t) => {
  const { HandleSquirrelStartup } = Load(t);
  const First = Recorder(['showtrak-server.exe', '--squirrel-install', '9.8.7']);
  assert.equal(HandleSquirrelStartup(First.Options), true);
  const Second = Recorder(['showtrak-server.exe', '--squirrel-uninstall', '9.8.7']);
  assert.equal(HandleSquirrelStartup(Second.Options), true);
  assert.equal(First.Seen.Runs.length, 1);
  assert.deepEqual(Second.Seen, { Runs: [], Quit: 0 });

  // And the other way round: an ordinary launch stays one.
  const Ordinary = Load(t);
  assert.equal(Ordinary.HandleSquirrelStartup(Recorder(['showtrak-server.exe']).Options), false);
  const Later = Recorder(['showtrak-server.exe', '--squirrel-install', '9.8.7']);
  assert.equal(Ordinary.HandleSquirrelStartup(Later.Options), false);
  assert.deepEqual(Later.Seen, { Runs: [], Quit: 0 });
});

test('left to itself it starts Update.exe detached and quits through Electron when it closes', (t) => {
  const { HandleSquirrelStartup, Calls } = Load(t);
  const Answer = HandleSquirrelStartup({
    Argv: ['showtrak-server.exe', '--squirrel-updated', '9.8.7'],
    Platform: 'win32',
    ExecPath: EXEC_PATH,
  });
  assert.equal(Answer, true);
  // Exactly what electron-squirrel-startup passed to spawn.
  assert.deepEqual(Calls.Spawned, [
    [UPDATE_EXE, ['--createShortcut=showtrak-server.exe'], { detached: true }],
  ]);
  assert.equal(Calls.Quit, 0);
  Calls.Child.emit('close', 0, null);
  assert.equal(Calls.Quit, 1);
  // Once, however the process ends.
  Calls.Child.emit('close', 0, null);
  assert.equal(Calls.Quit, 1);
});

test('an Update.exe that cannot be started still ends in the app being asked to quit', (t) => {
  // Reported as an 'error' event (the file is missing): unheard, it would be an
  // uncaught exception in the middle of an install.
  const Missing = Load(t);
  const Options = {
    Argv: ['showtrak-server.exe', '--squirrel-install', '9.8.7'],
    Platform: 'win32',
    ExecPath: EXEC_PATH,
  };
  assert.equal(Missing.HandleSquirrelStartup(Options), true);
  assert.doesNotThrow(() => Missing.Calls.Child.emit('error', new Error('spawn ENOENT')));
  assert.equal(Missing.Calls.Quit, 1);
  // Node sends 'close' after it: still one quit.
  Missing.Calls.Child.emit('close', -2, null);
  assert.equal(Missing.Calls.Quit, 1);

  // Or thrown by spawn itself.
  const Throwing = Load(t, {
    Spawn() {
      throw new Error('spawn EINVAL');
    },
  });
  assert.equal(Throwing.HandleSquirrelStartup(Options), true);
  assert.equal(Throwing.Calls.Quit, 1);
});

test('an ordinary launch never touches Electron or starts a process', (t) => {
  // The apps' test suites load their entry with `electron` stubbed empty.
  Mock(t, [
    { match: exactly('electron'), value: {} },
    {
      match: exactly('child_process'),
      value: {
        spawn() {
          throw new Error('a process was started');
        },
      },
    },
  ]);
  const { HandleSquirrelStartup } = fresh('electron-main', 'squirrel-startup');
  assert.equal(HandleSquirrelStartup({ Argv: ['app'], Platform: 'win32' }), false);
  assert.equal(fresh('electron-main', 'squirrel-startup').HandleSquirrelStartup(), false);
});
