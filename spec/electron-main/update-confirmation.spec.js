// src/electron-main/update-confirmation.ts and the parts of app-updater.ts it
// changes: an app that passes `Confirm` (ShowTrak Server) has its updates
// reviewed before anything is downloaded.
//
//   - a check only finds out: the version, its notes and what it needs;
//   - the download starts on 'AppUpdate:Download', and only while everything
//     the update needs is in order at that moment;
//   - what it needs comes from a file on the release: no file, no requirements;
//     a file that cannot be read is an error, never "nothing needed".
//
// An app that does not pass it downloads as before (app-updater.spec.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { flush, withPlatform } = require('../helpers/module-mocks');
const {
  createFakeUpdater,
  createUpdaterHarness,
  APP_IDENTITIES,
  tempConfigPath,
} = require('../helpers/updater-harness');

const Harness = createUpdaterHarness();
const { appState } = Harness;
const Identity = { ...APP_IDENTITIES.Server, TempConfigName: 'showtrak-confirm-spec-update.yml' };
const DOWNLOADS = 'https://github.com/ShowTrak/ShowTrakServer/releases';
const API = 'https://api.github.com/repos/ShowTrak/ShowTrakServer/releases';

const SavedAppImage = process.env.APPIMAGE;
process.env.APPIMAGE = path.join(os.tmpdir(), 'ShowTrak-Server-test.AppImage');
test.after(() => {
  Harness.restore();
  fs.rmSync(tempConfigPath(Identity), { force: true });
  if (SavedAppImage === undefined) delete process.env.APPIMAGE;
  else process.env.APPIMAGE = SavedAppImage;
});

// The clients of the pretend Server, as far as its one requirement goes.
function clientCriterion(Clients) {
  return (Requirements) => {
    const Old = Clients.filter((Version) => Version < Requirements.minimumClientVersion);
    return [
      {
        Id: 'minimum-client-version',
        Label: `Clients on ${Requirements.minimumClientVersion} or newer`,
        Met: Old.length === 0,
      },
    ];
  };
}

const NOTES = '## Changes\n\n- Something new';

/**
 * An updater that confirms, on a packaged build, against a pretend GitHub:
 * `files` maps a URL to its body, a status number, or an Error to throw.
 */
function setUp(t, { clients = [], files = {}, simulated } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  appState.isPackaged = true;
  appState.version = '2.0.0';
  t.after(() => {
    appState.isPackaged = false;
  });
  const updater = createFakeUpdater();
  const squirrel = new EventEmitter();
  Harness.Use({ updater, squirrel });
  const fetched = [];
  t.mock.method(globalThis, 'fetch', async (Url) => {
    fetched.push(Url);
    const Answer = files[Url] === undefined ? 404 : files[Url];
    if (Answer instanceof Error) throw Answer;
    if (typeof Answer === 'number') return { ok: false, status: Answer, text: async () => '' };
    return { ok: true, status: 200, text: async () => Answer };
  });
  const U = Harness.Create({
    ...Identity,
    Confirm: {
      RequirementsFile: 'update-requirements.json',
      Evaluate: clientCriterion(clients),
      Simulated: simulated,
    },
  });
  // electron-updater answers a check with the release it found.
  updater.checkImpl = async () => {
    updater.emit('update-available', { version: '2.1.0' });
    return {};
  };
  return { ...U, updater, squirrel, fetched, clients, last: () => U.statuses().at(-1) };
}

const RELEASE_2_1 = {
  [`${API}/tags/v2.1.0`]: JSON.stringify({ body: NOTES }),
  [`${DOWNLOADS}/download/v2.1.0/update-requirements.json`]: JSON.stringify({
    minimumClientVersion: '3.30.0',
  }),
};

async function check(U) {
  await U.handlers['AppUpdate:Check']();
  await flush();
}

test('an app that confirms has a third channel; one that does not has two', () => {
  const Asks = Harness.Create({
    ...Identity,
    Confirm: { RequirementsFile: 'x', Evaluate: () => [] },
  });
  assert.deepEqual(Asks.registered, ['AppUpdate:Check', 'AppUpdate:Download', 'AppUpdate:Install']);
  assert.deepEqual(Harness.Create(Identity).registered, ['AppUpdate:Check', 'AppUpdate:Install']);
});

test('a check shows the notes and what the update needs, and downloads nothing', async (t) => {
  const U = setUp(t, { clients: ['3.31.0'], files: RELEASE_2_1 });
  await check(U);
  assert.deepEqual(U.last(), {
    state: 'available',
    info: { version: '2.1.0', releaseNotes: NOTES },
    awaitingConfirmation: true,
    criteria: [{ Id: 'minimum-client-version', Label: 'Clients on 3.30.0 or newer', Met: true }],
  });
  assert.equal(U.updater.autoDownload, false);
  assert.equal(U.updater.downloads, 0);
  // The watchdog has been called off: nothing times out while it waits.
  t.mock.timers.tick(120000);
  assert.equal(U.last().state, 'available');
});

test('Update downloads it, and progress names the version', async (t) => {
  const U = setUp(t, { files: RELEASE_2_1 });
  await check(U);
  await U.handlers['AppUpdate:Download']();
  assert.equal(U.updater.downloads, 1);
  assert.deepEqual(U.last(), {
    state: 'downloading',
    percent: 0,
    info: { version: '2.1.0', releaseNotes: NOTES },
  });
  U.updater.emit('download-progress', { percent: 40 });
  assert.equal(U.last().info.version, '2.1.0');
  U.updater.emit('update-downloaded', { version: '2.1.0' });
  assert.equal(U.last().state, 'downloaded');
  // Pressing it was asking for the install, so quitting the app installs it.
  assert.equal(U.updater.autoInstallOnAppQuit, true);
});

test('Update is refused while something it needs is missing, and starts once it is not', async (t) => {
  const Clients = ['3.28.2', '3.31.0'];
  const U = setUp(t, { clients: Clients, files: RELEASE_2_1 });
  await check(U);
  assert.equal(U.last().criteria[0].Met, false);
  await U.handlers['AppUpdate:Download']();
  assert.equal(U.updater.downloads, 0);
  assert.equal(U.last().state, 'available');

  // The client is updated: the row ticks itself, once.
  U.sent.length = 0;
  U.Manager.RefreshCriteria();
  assert.deepEqual(U.states(), [], 'nothing changed yet, so nothing is sent');
  Clients[0] = '3.32.0';
  U.Manager.RefreshCriteria();
  U.Manager.RefreshCriteria();
  assert.equal(U.statuses().length, 1);
  assert.equal(U.last().criteria[0].Met, true);
  await U.handlers['AppUpdate:Download']();
  assert.equal(U.updater.downloads, 1);
});

test('a client that turns up old between the check and the press stops the update', async (t) => {
  const Clients = ['3.31.0'];
  const U = setUp(t, { clients: Clients, files: RELEASE_2_1 });
  await check(U);
  Clients.push('3.29.0');
  await U.handlers['AppUpdate:Download']();
  assert.equal(U.updater.downloads, 0);
  assert.equal(U.last().criteria[0].Met, false);
});

test('Update with nothing waiting starts nothing', async (t) => {
  const U = setUp(t, { files: RELEASE_2_1 });
  await U.handlers['AppUpdate:Download']();
  assert.equal(U.updater.downloads, 0);
  await check(U);
  await U.handlers['AppUpdate:Download']();
  await U.handlers['AppUpdate:Download']();
  assert.equal(U.updater.downloads, 1, 'a second press does not start a second download');
});

test('a release without the file needs nothing', async (t) => {
  const { [`${API}/tags/v2.1.0`]: Notes } = RELEASE_2_1;
  const U = setUp(t, { clients: ['3.0.0'], files: { [`${API}/tags/v2.1.0`]: Notes } });
  await check(U);
  assert.deepEqual(U.last().criteria, []);
  await U.handlers['AppUpdate:Download']();
  assert.equal(U.updater.downloads, 1);
});

test('requirements that cannot be read are an error, and the update cannot start', async (t) => {
  const File = `${DOWNLOADS}/download/v2.1.0/update-requirements.json`;
  for (const Answer of [503, new Error('offline'), 'not json', '[]', '"text"']) {
    await t.test(String(Answer), async (sub) => {
      const U = setUp(sub, { files: { ...RELEASE_2_1, [File]: Answer } });
      await check(U);
      assert.equal(U.last().state, 'error');
      assert.match(U.last().error, /what this update needs/);
      await U.handlers['AppUpdate:Download']();
      assert.equal(U.updater.downloads, 0);
    });
  }
});

test('notes that cannot be read do not stand in the way', async (t) => {
  const U = setUp(t, { files: { ...RELEASE_2_1, [`${API}/tags/v2.1.0`]: 403 } });
  await check(U);
  assert.equal(U.last().awaitingConfirmation, true);
  assert.equal(U.last().info.releaseNotes, undefined);
});

test('notes electron-updater already has are used as they are', async (t) => {
  const U = setUp(t, { files: RELEASE_2_1 });
  U.updater.checkImpl = async () => {
    U.updater.emit('update-available', { version: '2.1.0', releaseNotes: '<p>From the feed</p>' });
  };
  await check(U);
  assert.equal(U.last().info.releaseNotes, '<p>From the feed</p>');
  assert.ok(!U.fetched.includes(`${API}/tags/v2.1.0`));
});

test('a check may be run again while an update waits, and replaces it', async (t) => {
  const U = setUp(t, {
    files: {
      ...RELEASE_2_1,
      [`${API}/tags/v2.2.0`]: JSON.stringify({ body: 'Newer still' }),
    },
  });
  await check(U);
  U.updater.checkImpl = async () => {
    U.updater.emit('update-available', { version: '2.2.0' });
  };
  await check(U);
  assert.equal(U.updater.checks, 2);
  assert.deepEqual(U.last().info, { version: '2.2.0', releaseNotes: 'Newer still' });
  assert.deepEqual(U.last().criteria, []);
});

test('what a timed-out check finds out late is dropped', async (t) => {
  const U = setUp(t, { files: RELEASE_2_1 });
  let Answer = () => {};
  globalThis.fetch.mock.mockImplementation(
    () =>
      new Promise((resolve) => {
        Answer = () => resolve({ ok: true, status: 200, text: async () => '{}' });
      })
  );
  await check(U);
  assert.equal(U.last().state, 'checking');
  t.mock.timers.tick(20000);
  assert.equal(U.last().state, 'error');
  Answer();
  await flush();
  assert.equal(U.last().state, 'error');
});

test('a failed download is reported once, and can be tried again', async (t) => {
  const U = setUp(t, { files: RELEASE_2_1 });
  U.updater.downloadImpl = async () => {
    U.updater.emit('error', new Error('socket hang up'));
    throw new Error('socket hang up');
  };
  await check(U);
  U.sent.length = 0;
  await U.handlers['AppUpdate:Download']();
  assert.deepEqual(U.states(), ['downloading', 'error']);
  await check(U);
  assert.equal(U.last().awaitingConfirmation, true);
});

test('automatic updates only check', async (t) => {
  const U = setUp(t, { files: RELEASE_2_1 });
  U.Manager.SetAutomaticUpdates(true);
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(U.updater.checks, 1);
  assert.equal(U.last().awaitingConfirmation, true);
  assert.equal(U.updater.downloads, 0);
  U.Manager.SetAutomaticUpdates(false);
  assert.equal(U.updater.autoInstallOnAppQuit, true);
});

// --- Windows (Squirrel) -------------------------------------------------------

/** Runs `fn` as an installed Squirrel build: Update.exe in the folder above it. */
function asSquirrelInstall(t) {
  const Root = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-squirrel-'));
  t.after(() => fs.rmSync(Root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(Root, 'Update.exe'), '');
  fs.mkdirSync(path.join(Root, 'app-2.0.0'));
  fs.mkdirSync(path.join(Root, 'packages'));
  const Exe = path.join(Root, 'app-2.0.0', 'ShowTrak Server.exe');
  return {
    Root,
    run(fn) {
      const ExecPath = process.execPath;
      process.execPath = Exe;
      try {
        return withPlatform('win32', fn);
      } finally {
        process.execPath = ExecPath;
      }
    },
  };
}

function setUpSquirrel(t, options) {
  const U = setUp(t, options);
  const Install = asSquirrelInstall(t);
  const calls = [];
  U.squirrel.setFeedURL = ({ url }) => calls.push(`feed ${url}`);
  U.squirrel.checkForUpdates = () => calls.push('checkForUpdates');
  return {
    ...U,
    calls,
    Install,
    async check() {
      await Install.run(() => U.handlers['AppUpdate:Check']());
      await flush();
    },
    // The progress is polled from the packages folder, found at the press.
    download: () => Install.run(() => U.handlers['AppUpdate:Download']()),
  };
}

const LATEST = `${DOWNLOADS}/latest/download/RELEASES`;

test('Windows: the check never starts Squirrel, which would download at once', async (t) => {
  const U = setUpSquirrel(t, {
    files: { ...RELEASE_2_1, [LATEST]: 'ABC ShowTrakServer-2.1.0-full.nupkg 1000\n' },
  });
  await U.check();
  assert.deepEqual(U.calls, []);
  assert.deepEqual(U.last().info, { version: '2.1.0', releaseNotes: NOTES });
  assert.equal(U.last().criteria[0].Met, true);
});

test('Windows: Update sends Squirrel to the release that was reviewed', async (t) => {
  const U = setUpSquirrel(t, {
    files: { ...RELEASE_2_1, [LATEST]: 'ABC ShowTrakServer-2.1.0-full.nupkg 1000\n' },
  });
  await U.check();
  await U.download();
  assert.deepEqual(U.calls, [`feed ${DOWNLOADS}/download/v2.1.0/`, 'checkForUpdates']);
  assert.equal(U.last().state, 'downloading');
  // Squirrel's own events do not take it back to "checking" or "available".
  U.squirrel.emit('checking-for-update');
  U.squirrel.emit('update-available');
  assert.equal(U.last().state, 'downloading');
  U.squirrel.emit('update-downloaded', {}, '', '', new Date(), '');
  assert.deepEqual(U.last(), {
    state: 'downloaded',
    info: { version: '2.1.0', releaseNotes: NOTES },
  });
});

test('Windows: the version that is running, or an older one, is no update', async (t) => {
  for (const [Running, Listed] of [
    ['2.1.0', '2.1.0'],
    ['2.2.0-beta01', '2.1.0'],
  ]) {
    await t.test(`${Running} against ${Listed}`, async (sub) => {
      const U = setUpSquirrel(sub, {
        files: { ...RELEASE_2_1, [LATEST]: `ABC ShowTrakServer-${Listed}-full.nupkg 1000\n` },
      });
      appState.version = Running;
      await U.check();
      assert.equal(U.last().state, 'none');
      assert.deepEqual(U.calls, []);
    });
  }
});

test('Windows, Beta: the release is taken from the list, by its own tag', async (t) => {
  const Tag = 'v2.2.0-beta.2';
  const Base = `${DOWNLOADS}/download/${Tag}/`;
  const U = setUpSquirrel(t, {
    clients: ['3.29.0'],
    files: {
      [`${API}?per_page=30`]: JSON.stringify([{ tag_name: Tag, prerelease: true }]),
      // Squirrel's package rewrites the version ("beta.2" becomes "beta2").
      [`${Base}RELEASES`]: 'ABC ShowTrakServer-2.2.0-beta2-full.nupkg 1000\n',
      [`${Base}update-requirements.json`]: '{"minimumClientVersion":"3.30.0"}',
      [`${API}/tags/${Tag}`]: JSON.stringify({ body: NOTES }),
    },
  });
  U.Manager.SetUpdateChannel('beta');
  await U.check();
  assert.deepEqual(U.last().info, { version: '2.2.0-beta.2', releaseNotes: NOTES });
  assert.equal(U.last().criteria[0].Met, false);
  // Running that very beta: nothing to do.
  appState.version = '2.2.0-beta.2';
  await U.check();
  assert.equal(U.last().state, 'none');
});

test('Windows: an unreachable update server is said in words', async (t) => {
  const U = setUpSquirrel(t, { files: { [LATEST]: new Error('getaddrinfo ENOTFOUND') } });
  await U.check();
  assert.equal(U.last().state, 'error');
  assert.match(U.last().error, /^Could not reach the update server/);
});

test('Windows: a version Squirrel already has asks for a restart', async (t) => {
  const U = setUpSquirrel(t, {
    files: { ...RELEASE_2_1, [LATEST]: 'ABC ShowTrakServer-2.1.0-full.nupkg 1000\n' },
  });
  await U.check();
  await U.download();
  U.squirrel.emit('update-not-available');
  assert.equal(U.last().state, 'error');
  assert.match(U.last().error, /already installed/);
});

// --- Unpackaged ----------------------------------------------------------------

test('an unpackaged run simulates the review as well', async (t) => {
  const U = setUp(t, {
    clients: ['3.31.0'],
    simulated: { Requirements: { minimumClientVersion: '3.30.0' }, ReleaseNotes: NOTES },
  });
  appState.isPackaged = false;
  await U.handlers['AppUpdate:Check']();
  t.mock.timers.tick(5000);
  assert.deepEqual(U.states(), ['checking', 'checking', 'available']);
  assert.deepEqual(U.last().info, { version: 'TEST', releaseNotes: NOTES });
  assert.equal(U.last().simulated, true);
  assert.equal(U.last().criteria.length, 1);
  await U.handlers['AppUpdate:Download']();
  t.mock.timers.tick(5000);
  assert.equal(U.last().state, 'downloaded');
  assert.equal(U.last().simulated, true);
});
