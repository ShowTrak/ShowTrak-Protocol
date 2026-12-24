// src/runtime/squirrel-startup.ts: whether this process is one of the runs
// Squirrel.Windows starts around an install, an update or an uninstall. The
// apps' loggers ask it (such a run must leave no log file behind) and
// HandleSquirrelStartup acts on it. It took over from the
// electron-squirrel-startup package, so it has to answer exactly as that did:
// a wrong "yes" and the app quits instead of starting; a wrong "no" and an
// installer run opens the app's window, its ports and its database.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  GetSquirrelStartupEvent,
  IsSquirrelStartupRun,
} = require('../../dist/runtime/squirrel-startup');
const { withPlatform } = require('../helpers/module-mocks');

const EVENTS = {
  '--squirrel-install': 'install',
  '--squirrel-updated': 'updated',
  '--squirrel-obsolete': 'obsolete',
  '--squirrel-uninstall': 'uninstall',
};

test('each of Squirrel’s four runs is recognised on Windows', () => {
  for (const [Switch, Event] of Object.entries(EVENTS)) {
    const Argv = ['C:\\app\\app-1.2.3\\App.exe', Switch, '1.2.3'];
    assert.equal(GetSquirrelStartupEvent(Argv, 'win32'), Event);
    assert.equal(IsSquirrelStartupRun(Argv, 'win32'), true);
  }
});

test('the first launch after an install is an ordinary launch', () => {
  const Argv = ['App.exe', '--squirrel-firstrun'];
  assert.equal(GetSquirrelStartupEvent(Argv, 'win32'), null);
  assert.equal(IsSquirrelStartupRun(Argv, 'win32'), false);
});

test('only the first argument counts, and only an exact switch', () => {
  for (const Argv of [
    ['App.exe'],
    [],
    ['App.exe', 'C:\\shows\\Main.ShowTrak', '--squirrel-install'],
    ['App.exe', '--squirrel-install=1.2.3'],
    ['App.exe', '--SQUIRREL-INSTALL'],
    ['App.exe', ' --squirrel-install'],
    ['App.exe', '--squirrel'],
    ['App.exe', 'constructor'],
    ['App.exe', '__proto__'],
    ['App.exe', undefined],
    ['App.exe', 7],
  ]) {
    assert.equal(GetSquirrelStartupEvent(Argv, 'win32'), null, JSON.stringify(Argv));
    assert.equal(IsSquirrelStartupRun(Argv, 'win32'), false, JSON.stringify(Argv));
  }
});

test('nothing is a Squirrel run outside Windows', () => {
  for (const Platform of ['darwin', 'linux']) {
    for (const Switch of Object.keys(EVENTS)) {
      assert.equal(GetSquirrelStartupEvent(['app', Switch], Platform), null);
      assert.equal(IsSquirrelStartupRun(['app', Switch], Platform), false);
    }
  }
});

test('by default it reads this process’s own arguments and platform', (t) => {
  const Saved = process.argv;
  t.after(() => {
    process.argv = Saved;
  });
  process.argv = ['App.exe', '--squirrel-updated', '1.2.3'];
  withPlatform('win32', () => {
    assert.equal(GetSquirrelStartupEvent(), 'updated');
    assert.equal(IsSquirrelStartupRun(), true);
  });
  withPlatform('darwin', () => {
    assert.equal(GetSquirrelStartupEvent(), null);
    assert.equal(IsSquirrelStartupRun(), false);
  });
  process.argv = ['App.exe'];
  withPlatform('win32', () => assert.equal(IsSquirrelStartupRun(), false));
});
