// src/electron-main/app-updater.ts: an app's own self-update flow. Ported from
// ShowTrak Timers' main-app-updater tests (a superset of ShowTrak Server's),
// run against one updater with Timers' identity. What depends on the identity
// is checked for every app in app-updater-identity.spec.js.
//
//   - A check requested while an update is already being fetched (reopening the
//     Software Update modal, or the periodic automatic check firing
//     mid-download) must replay the latest status rather than restart the
//     updater, which errors because a download is already running; progress
//     ticks carry the release info so the floating progress bar can name the
//     version.
//   - The simulated check an unpackaged run shows, electron-updater's events in
//     a packaged build, the check watchdog, error messages per platform, the
//     update channel, and automatic background checks, which only a packaged
//     build may run.
//
// The updater keeps its state between calls, so the tests run in order and
// settle every check they start (a terminal status clears the watchdog). Every
// check that arms a timer runs under mock timers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { flush, withPlatform } = require('../helpers/module-mocks');
const {
  createUpdaterHarness,
  APP_IDENTITIES,
  tempConfigPath,
} = require('../helpers/updater-harness');

const Harness = createUpdaterHarness();
const { appState, spawnCalls } = Harness;
const squirrel = Harness.squirrel;
const updater = Harness.updater;
// Timers' identity, with a temp config file of its own: the identity spec,
// which may run at the same time, writes the real one.
const Identity = {
  ...APP_IDENTITIES.Timers,
  TempConfigName: 'showtrak-protocol-spec-app-update.yml',
};
const U = Harness.Create(Identity);
const { Manager, handlers, registered, sent, windowState, logger, statuses, states, settle } = U;

const TempYml = tempConfigPath(Identity);
// The packaged tests drive electron-updater's flow, which on Linux only runs
// from an AppImage; the Linux-package case has its own test.
const SavedAppImage = process.env.APPIMAGE;
process.env.APPIMAGE = path.join(os.tmpdir(), 'ShowTrak-Timers-test.AppImage');
test.after(() => {
  Harness.restore();
  fs.rmSync(TempYml, { force: true });
  if (SavedAppImage === undefined) delete process.env.APPIMAGE;
  else process.env.APPIMAGE = SavedAppImage;
});

test('Register wires exactly the two AppUpdate channels', () => {
  assert.deepEqual(registered, ['AppUpdate:Check', 'AppUpdate:Install']);
});

// --- A check while one is under way -------------------------------------------

test('progress ticks carry the info of the update being downloaded', () => {
  sent.length = 0;
  Manager.sendAppUpdateStatus({ state: 'checking' });
  Manager.sendAppUpdateStatus({ state: 'available', info: { version: '2.1.0' } });
  Manager.sendAppUpdateStatus({ state: 'downloading', percent: 42 });
  assert.deepEqual(statuses()[2], {
    state: 'downloading',
    percent: 42,
    info: { version: '2.1.0' },
  });
  assert.ok(sent.every((s) => s.channel === 'AppUpdate:Status'));
});

test('a check while downloading replays the progress instead of restarting', async () => {
  sent.length = 0;
  await handlers['AppUpdate:Check']();
  assert.deepEqual(statuses(), [{ state: 'downloading', percent: 42, info: { version: '2.1.0' } }]);
});

test('a check while checking or available replays that status too', async () => {
  for (const status of [
    { state: 'checking' },
    { state: 'available', info: { version: '2.1.0' } },
  ]) {
    Manager.sendAppUpdateStatus(status);
    sent.length = 0;
    await handlers['AppUpdate:Check']();
    assert.deepEqual(statuses(), [status]);
  }
});

test('a new check clears the previous run’s info', () => {
  Manager.sendAppUpdateStatus({ state: 'downloaded', info: { version: '2.1.0' } });
  sent.length = 0;
  Manager.sendAppUpdateStatus({ state: 'checking' });
  Manager.sendAppUpdateStatus({ state: 'downloading', percent: 5 });
  assert.deepEqual(statuses()[1], { state: 'downloading', percent: 5 });
});

test('once the download has finished, a check re-sends it rather than checking again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  Manager.sendAppUpdateStatus({ state: 'downloaded', info: { version: '2.1.0' } });
  sent.length = 0;
  await handlers['AppUpdate:Check']();
  // A fresh check would answer "up to date" on Windows (Squirrel already lists
  // the downloaded version) and hide the Install button.
  assert.deepEqual(statuses(), [{ state: 'downloaded', info: { version: '2.1.0' } }]);
  t.mock.timers.tick(5000);
  assert.equal(statuses().length, 1);
  // Installing it clears the way for the next check.
  Manager.sendAppUpdateStatus({ state: 'installed' });
});

// --- Unpackaged (dev) runs ----------------------------------------------------

test('an unpackaged check plays the whole simulated sequence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  settle();
  await handlers['AppUpdate:Check']();
  t.mock.timers.tick(2000);

  assert.deepEqual(statuses(), [
    // The check itself, then the simulation announcing its own start.
    { state: 'checking' },
    { state: 'checking', simulated: true },
    { state: 'downloading', percent: 14, simulated: true },
    { state: 'downloading', percent: 28, simulated: true },
    { state: 'available', info: { version: 'TEST' }, simulated: true },
    // From here the ticks name the version announced as available.
    { state: 'downloading', percent: 42, simulated: true, info: { version: 'TEST' } },
    { state: 'downloading', percent: 56, simulated: true, info: { version: 'TEST' } },
    { state: 'downloading', percent: 70, simulated: true, info: { version: 'TEST' } },
    { state: 'downloading', percent: 84, simulated: true, info: { version: 'TEST' } },
    { state: 'downloading', percent: 98, simulated: true, info: { version: 'TEST' } },
    { state: 'downloaded', info: { version: 'TEST' }, simulated: true },
  ]);

  // The check watchdog was cleared by the result, so no late timeout error.
  t.mock.timers.tick(60000);
  assert.equal(states().at(-1), 'downloaded');
  assert.equal(states().length, 11);
});

test('an unpackaged install is simulated as installing, then installed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  sent.length = 0;
  await handlers['AppUpdate:Install']();
  assert.deepEqual(statuses(), [{ state: 'installing', simulated: true }]);
  t.mock.timers.tick(600);
  assert.deepEqual(statuses()[1], { state: 'installed', simulated: true });
  assert.equal(updater.installs.length, 0);
  assert.equal(updater.checks, 0, 'an unpackaged run must never load electron-updater');
});

test('status reaches only a live window, and a failing send is contained', async () => {
  settle();
  windowState.destroyed = true;
  Manager.sendAppUpdateStatus({ state: 'checking' });
  windowState.destroyed = false;
  windowState.present = false;
  Manager.sendAppUpdateStatus({ state: 'checking' });
  windowState.present = true;
  assert.deepEqual(sent, []);

  windowState.sendThrows = true;
  try {
    assert.doesNotThrow(() => Manager.sendAppUpdateStatus({ state: 'downloading', percent: 1 }));
  } finally {
    windowState.sendThrows = false;
  }
  // The status was still recorded: a later check replays it.
  await handlers['AppUpdate:Check']();
  assert.deepEqual(statuses(), [{ state: 'downloading', percent: 1 }]);
  settle();
});

test('automatic updates never run in an unpackaged build', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  settle();
  logger.clear();
  Manager.SetAutomaticUpdates(true);
  t.mock.timers.tick(5 * 60 * 60 * 1000);
  assert.deepEqual(sent, []);
  assert.equal(logger.lines('log').includes('Automatic updates enabled'), false);
  Manager.SetAutomaticUpdates(false);
});

test('the update channel is normalised: only "beta" (any case) is beta', () => {
  logger.clear();
  const channelLines = () => logger.lines('log').filter((L) => L.startsWith('Update channel:'));
  Manager.SetUpdateChannel('Beta');
  Manager.SetUpdateChannel(' BETA ');
  Manager.SetUpdateChannel('beta');
  Manager.SetUpdateChannel('nightly');
  Manager.SetUpdateChannel(null);
  Manager.SetUpdateChannel('Stable');
  Manager.SetUpdateChannel(undefined);
  // Only real changes are logged: beta once, then back to stable once.
  assert.deepEqual(channelLines(), ['Update channel: beta', 'Update channel: stable']);
});

// --- Packaged builds (electron-updater) ---------------------------------------

test('a packaged check loads electron-updater and points it at the app’s releases', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  appState.isPackaged = true;
  settle();
  await handlers['AppUpdate:Check']();

  assert.equal(updater.checks, 1);
  assert.equal(updater.autoDownload, true);
  // Automatic updates are off, so nothing installs itself on quit.
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(updater.allowPrerelease, false, 'stable must never offer a pre-release');
  assert.deepEqual(updater.feeds, [], 'the stable channel keeps the default feed');
  // No app-update.yml next to a test runner, so one is written for GitHub.
  assert.equal(updater.updateConfigPath, TempYml);
  assert.deepEqual(fs.readFileSync(TempYml, 'utf8').split('\n'), [
    'provider: github',
    'owner: ShowTrak',
    'repo: ShowTrakTimers',
  ]);
  assert.deepEqual(statuses(), [{ state: 'checking' }]);
  if (process.platform === 'darwin') {
    assert.equal(spawnCalls[0][0], '/usr/bin/codesign', 'the signing probe did not run');
  }

  updater.emit('update-not-available', { version: '2.0.0' });
  assert.deepEqual(statuses().at(-1), { state: 'none', info: { version: '2.0.0' } });
});

test('electron-updater’s events become statuses, progress naming the version', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  settle();
  await handlers['AppUpdate:Check']();
  updater.emit('checking-for-update');
  updater.emit('update-available', { version: '2.1.0' });
  updater.emit('download-progress', { percent: 12.5 });
  updater.emit('download-progress', {});
  updater.emit('update-downloaded', { version: '2.1.0' });

  assert.deepEqual(statuses(), [
    { state: 'checking' },
    { state: 'checking' },
    { state: 'available', info: { version: '2.1.0' } },
    { state: 'downloading', percent: 12.5, info: { version: '2.1.0' } },
    { state: 'downloading', percent: 0, info: { version: '2.1.0' } },
    { state: 'downloaded', info: { version: '2.1.0' } },
  ]);
  // electron-updater is wired once, not once per check.
  assert.equal(updater.listenerCount('update-available'), 1);
});

test('install after a download quits and installs without a silent restart', async () => {
  await handlers['AppUpdate:Install']();
  assert.deepEqual(updater.installs, [[false, true]]);
});

test('a second install click while one is under way is ignored', async () => {
  // The first install above is still in flight (the fake quitAndInstall
  // returned without quitting), so another click must not start a second.
  await handlers['AppUpdate:Install']();
  assert.equal(updater.installs.length, 1);
  assert.ok(
    logger.lines('log').includes('AppUpdate:Install ignored; an install is already under way')
  );
});

test('install without a download in this session is refused', async () => {
  settle('checking');
  settle('none');
  updater.installs.length = 0;
  await handlers['AppUpdate:Install']();
  assert.equal(updater.installs.length, 0);
  assert.equal(statuses()[0].state, 'error');
  assert.match(statuses()[0].error, /No downloaded update is ready to install/);
});

test('a check that throws is reported as an error status', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  // Offline: asking GitHub whether there is a full release fails too.
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('offline');
  });
  settle();
  updater.checkImpl = async () => {
    throw new Error('net::ERR_INTERNET_DISCONNECTED');
  };
  try {
    await handlers['AppUpdate:Check']();
  } finally {
    updater.checkImpl = async () => ({});
  }
  assert.deepEqual(statuses().at(-1), { state: 'error', error: 'net::ERR_INTERNET_DISCONNECTED' });
});

test('a check that never answers times out with a clear error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  settle();
  await handlers['AppUpdate:Check']();
  t.mock.timers.tick(19999);
  assert.deepEqual(states(), ['checking']);
  t.mock.timers.tick(1);
  assert.deepEqual(statuses().at(-1), {
    state: 'error',
    error: 'Update check timed out. Please try again in a moment.',
    info: { reason: 'check_timeout' },
  });
});

test('an answer before the watchdog fires cancels the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  settle();
  await handlers['AppUpdate:Check']();
  updater.emit('update-not-available', {});
  t.mock.timers.tick(60000);
  assert.deepEqual(states(), ['checking', 'none']);
});

test('updater errors are explained per platform', () => {
  const errorFor = (platform, message) => {
    sent.length = 0;
    withPlatform(platform, () => updater.emit('error', new Error(message)));
    return statuses()[0];
  };

  const MissingLinuxYml =
    'Cannot find latest-linux.yml in the latest release artifacts (https://github.com/ShowTrak/ShowTrakTimers/releases/download/v2.1.0/latest-linux.yml): HttpError: 404 \n"method: GET url: ..." Please double check that your authentication token is correct. Due to security reasons, actual status maybe not reported, but 404.\n status 404';
  assert.deepEqual(errorFor('linux', MissingLinuxYml), {
    state: 'error',
    error:
      'In-app updates are not available for Linux packages. Download the new version from the GitHub releases page.',
    info: { reason: 'linux_updates_unavailable', details: MissingLinuxYml },
  });
  // The Linux wording is for Linux only.
  assert.deepEqual(errorFor('win32', MissingLinuxYml), { state: 'error', error: MissingLinuxYml });

  // The wording electron-updater 6 actually uses (from a real beta.1 report):
  // a Mac on Stable checking v1.2.0, a Windows-only release.
  const RealWording =
    'Cannot find latest-mac.yml in the latest release artifacts (https://github.com/ShowTrak/ShowTrakTimers/releases/download/v1.2.0/latest-mac.yml): HttpError: 404 "method: GET url: https://github.com/ShowTrak/ShowTrakTimers/releases/download/v1.2.0/latest-mac.yml\\n\\nPlease double check that your authentication token is correct. Due to security reasons, actual status maybe not reported, but 404.\\n"';
  assert.deepEqual(errorFor('darwin', RealWording), {
    state: 'none',
    info: { reason: 'latest-mac.yml is missing from release assets' },
  });
  // A release without latest-mac.yml simply has no macOS update.
  assert.deepEqual(errorFor('darwin', 'Cannot find latest-mac.yml: status 404'), {
    state: 'none',
    info: { reason: 'latest-mac.yml is missing from release assets' },
  });
  assert.equal(errorFor('linux', 'Cannot find latest-mac.yml: status 404').state, 'error');
  // A 404 has to be a 404, not a number that contains one.
  assert.equal(errorFor('darwin', 'Cannot find latest-mac.yml: status 4040').state, 'error');

  const ZipMismatch =
    'Cannot download "https://github.com/ShowTrak/ShowTrakTimers/releases/download/v2.1.0/x.zip", status 404';
  assert.equal(errorFor('darwin', ZipMismatch).info.reason, 'mac_release_asset_name_mismatch');

  const Signature =
    'Code signature at URL file:///ShipIt did not pass validation: code failed to satisfy specified code requirement(s)';
  assert.equal(
    errorFor('darwin', Signature).info.reason,
    'mac_code_signature_requirement_mismatch'
  );

  assert.deepEqual(errorFor('linux', 'boom'), { state: 'error', error: 'boom' });
  settle();
});

// --- Update channel -----------------------------------------------------------

const RELEASES = [
  { tag_name: 'v9.0.0', draft: true },
  { tag_name: 'v2.1.0-beta.2', prerelease: true },
  { tag_name: 'v2.0.0', prerelease: false },
  { tag_name: 'not-a-version' },
];

test('the beta channel points the updater at the repository’s newest release', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const Fetches = [];
  t.mock.method(globalThis, 'fetch', async (Url, Options) => {
    Fetches.push({ Url, Headers: Options && Options.headers });
    return { ok: true, status: 200, text: async () => JSON.stringify(RELEASES) };
  });
  settle();
  updater.feeds.length = 0;
  Manager.SetUpdateChannel('Beta');
  await handlers['AppUpdate:Check']();

  assert.deepEqual(
    Fetches.map((F) => F.Url),
    ['https://api.github.com/repos/ShowTrak/ShowTrakTimers/releases?per_page=30']
  );
  assert.equal(Fetches[0].Headers['User-Agent'], 'ShowTrakTimers');
  assert.equal(Fetches[0].Headers.Accept, 'application/vnd.github+json');
  assert.deepEqual(updater.feeds, [
    {
      provider: 'generic',
      url: 'https://github.com/ShowTrak/ShowTrakTimers/releases/download/v2.1.0-beta.2/',
    },
  ]);
  assert.equal(updater.allowPrerelease, false);
  updater.emit('update-not-available', {});
});

test('switching back to stable points the updater at GitHub’s latest release once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const Fetches = [];
  t.mock.method(globalThis, 'fetch', async (Url) => {
    Fetches.push(Url);
    throw new Error('stable must not look up releases');
  });
  updater.feeds.length = 0;
  Manager.SetUpdateChannel('stable');

  settle();
  await handlers['AppUpdate:Check']();
  updater.emit('update-not-available', {});
  settle();
  await handlers['AppUpdate:Check']();
  updater.emit('update-not-available', {});

  assert.deepEqual(updater.feeds, [
    { provider: 'github', owner: 'ShowTrak', repo: 'ShowTrakTimers' },
  ]);
  assert.deepEqual(Fetches, []);
});

test('a beta lookup that fails falls back to the stable feed and still checks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  t.mock.method(globalThis, 'fetch', async () => ({
    ok: false,
    status: 403,
    text: async () => '',
  }));
  updater.feeds.length = 0;
  Manager.SetUpdateChannel('beta');
  settle();
  logger.clear();
  const ChecksBefore = updater.checks;
  await handlers['AppUpdate:Check']();

  assert.equal(updater.checks, ChecksBefore + 1);
  assert.deepEqual(updater.feeds, []);
  assert.ok(logger.lines('warn').some((L) => L.startsWith('Beta channel lookup failed')));
  updater.emit('update-not-available', {});
  Manager.SetUpdateChannel('stable');
});

// --- Stable before an app's first full release ----------------------------------

// What electron-updater 6 reports for a repository with only pre-releases (as
// ShowTrak Flow's was after 0.1.1): the event first, then the rejection.
async function CheckWithNoPublishedVersions() {
  const Failure = Object.assign(new Error('No published versions on GitHub'), {
    code: 'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
  });
  updater.checkImpl = async () => {
    updater.emit('error', Failure);
    throw Failure;
  };
  try {
    await handlers['AppUpdate:Check']();
    await flush();
  } finally {
    updater.checkImpl = async () => ({});
  }
}

// GitHub's answer to "what is the latest full release?", and what was asked.
function AnswerLatestRelease(t, Answer) {
  const Fetches = [];
  t.mock.method(globalThis, 'fetch', async (Url) => {
    Fetches.push(Url);
    return Answer();
  });
  return Fetches;
}
const LatestReleaseUrl = 'https://github.com/ShowTrak/ShowTrakTimers/releases/latest';
const Page = (Body) => ({ ok: true, status: 200, text: async () => Body });
// With no full release, "latest" is the list of releases, which names no release.
const NoFullRelease = () => Page(JSON.stringify({ payload: { releasesIndexRoute: {} } }));

test('a Stable check with no full release to find says there is nothing newer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const Fetches = AnswerLatestRelease(t, NoFullRelease);
  settle();
  await CheckWithNoPublishedVersions();
  // Asked once and answered once, though electron-updater reports it twice.
  assert.deepEqual(Fetches, [LatestReleaseUrl]);
  assert.deepEqual(statuses(), [
    { state: 'checking' },
    { state: 'none', info: { reason: 'no_full_release' } },
  ]);
  // The watchdog was stopped with it.
  t.mock.timers.tick(60000);
  assert.deepEqual(states(), ['checking', 'none']);
});

test('a failed Stable check stays an error unless GitHub says there is no full release', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const Expected = { state: 'error', error: 'No published versions on GitHub' };
  for (const Answer of [
    () => Page(JSON.stringify({ id: 1, tag_name: 'v2.0.1' })), // there is one
    () => Page('<!DOCTYPE html>'), // a venue's sign-in page
    () => ({ ok: false, status: 404 }),
    () => Promise.reject(new Error('offline')),
  ]) {
    const Fetches = AnswerLatestRelease(t, Answer);
    settle();
    await CheckWithNoPublishedVersions();
    assert.equal(Fetches.length, 1);
    assert.deepEqual(statuses(), [{ state: 'checking' }, Expected]);
  }
});

test('a failed Beta check is an error, whatever full releases there are', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const Fetches = AnswerLatestRelease(t, NoFullRelease);
  Manager.SetUpdateChannel('beta');
  settle();
  await CheckWithNoPublishedVersions();
  Manager.SetUpdateChannel('stable');
  // Only the beta channel's own lookup, which found nothing; the check then failed as well.
  assert.deepEqual(Fetches, [
    'https://api.github.com/repos/ShowTrak/ShowTrakTimers/releases?per_page=30',
  ]);
  assert.equal(statuses().at(-1).state, 'error');
  settle();
});

test('a Stable check that times out while GitHub is asked keeps the time-out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let AnswerNow = () => {};
  AnswerLatestRelease(t, () => new Promise((resolve) => (AnswerNow = resolve)));
  settle();
  await handlers['AppUpdate:Check']();
  updater.emit('error', new Error('No published versions on GitHub'));
  t.mock.timers.tick(20000);
  AnswerNow(NoFullRelease());
  await flush();
  assert.deepEqual(states(), ['checking', 'error']);
  assert.equal(statuses().at(-1).info.reason, 'check_timeout');
  settle();
});

test('a failure while downloading is reported at once, without asking GitHub', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const Fetches = AnswerLatestRelease(t, NoFullRelease);
  settle();
  await handlers['AppUpdate:Check']();
  updater.emit('update-available', { version: '2.0.0' });
  updater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
  assert.deepEqual(statuses().at(-1), { state: 'error', error: 'net::ERR_CONNECTION_RESET' });
  assert.deepEqual(Fetches, []);
  settle();
});

test('a Squirrel install on Stable is told the same before the first full release', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const Fetches = AnswerLatestRelease(t, NoFullRelease);
  const Root = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-squirrel-'));
  fs.writeFileSync(path.join(Root, 'Update.exe'), '');
  fs.mkdirSync(path.join(Root, 'app-0.1.1'));
  squirrel.setFeedURL = () => {};
  // Squirrel's words for GitHub's missing "latest" release, seen on Windows 11:
  // nothing in them says 404.
  const Failure = new Error(
    'Command failed: 4294967295\nSystem.AggregateException: One or more errors occurred. ---> System.Net.WebException: The request was aborted: The connection was closed unexpectedly.'
  );
  squirrel.checkForUpdates = () => squirrel.emit('error', Failure);
  const ExecPath = process.execPath;
  settle();
  try {
    process.execPath = path.join(Root, 'app-0.1.1', 'ShowTrak Timers.exe');
    const Checked = withPlatform('win32', () => handlers['AppUpdate:Check']());
    process.execPath = ExecPath;
    await Checked;
    await flush();
  } finally {
    process.execPath = ExecPath;
    delete squirrel.setFeedURL;
    delete squirrel.checkForUpdates;
    fs.rmSync(Root, { recursive: true, force: true });
  }
  assert.deepEqual(Fetches, [LatestReleaseUrl]);
  assert.deepEqual(statuses().at(-1), { state: 'none', info: { reason: 'no_full_release' } });
  settle();
});

// --- Automatic updates --------------------------------------------------------

test('automatic updates check a minute after enabling, then every four hours', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  settle();
  const Before = updater.checks;
  Manager.SetAutomaticUpdates(true);
  // Enabling twice must not stack a second set of timers.
  Manager.SetAutomaticUpdates(true);
  assert.equal(updater.autoInstallOnAppQuit, true, 'a downloaded update installs on quit');

  t.mock.timers.tick(59999);
  await flush();
  assert.equal(updater.checks, Before);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(updater.checks, Before + 1);
  updater.emit('update-not-available', {});

  t.mock.timers.tick(4 * 60 * 60 * 1000);
  await flush();
  assert.equal(updater.checks, Before + 2);
  updater.emit('update-not-available', {});

  Manager.SetAutomaticUpdates(false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  t.mock.timers.tick(12 * 60 * 60 * 1000);
  await flush();
  assert.equal(updater.checks, Before + 2, 'disabling did not stop the timers');
});

test('no automatic check runs while a downloaded update waits to be installed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  settle();
  Manager.SetAutomaticUpdates(true);
  Manager.sendAppUpdateStatus({ state: 'downloaded', info: { version: '2.1.0' } });
  const Before = updater.checks;
  t.mock.timers.tick(9 * 60 * 60 * 1000);
  await flush();
  assert.equal(updater.checks, Before);
  Manager.SetAutomaticUpdates(false);
  settle();
});

test('an automatic check during a download replays instead of restarting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  settle();
  Manager.SetAutomaticUpdates(true);
  Manager.sendAppUpdateStatus({ state: 'available', info: { version: '2.1.0' } });
  Manager.sendAppUpdateStatus({ state: 'downloading', percent: 30 });
  const Before = updater.checks;
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(updater.checks, Before);
  Manager.SetAutomaticUpdates(false);
  settle();
});

test('Squirrel.Windows is detected only beside an Update.exe', () => {
  // A test runner's node binary has no Squirrel install around it.
  assert.equal(Manager.isSquirrelWindows(), false);
  withPlatform('linux', () => assert.equal(Manager.isSquirrelWindows(), false));
});

test('a Linux package (not an AppImage) is told at once that in-app updates are unavailable', async () => {
  const WasPackaged = appState.isPackaged;
  const AppImage = process.env.APPIMAGE;
  appState.isPackaged = true;
  settle();
  delete process.env.APPIMAGE;
  try {
    // The check decides before its first await, so the platform can be put back straight after.
    const Checked = withPlatform('linux', () => handlers['AppUpdate:Check']());
    await Checked;
    // ...and automatic updates cannot be turned on there either.
    logger.clear();
    withPlatform('linux', () => Manager.SetAutomaticUpdates(true));
    assert.ok(!logger.lines('log').includes('Automatic updates enabled'));
  } finally {
    process.env.APPIMAGE = AppImage;
    appState.isPackaged = WasPackaged;
  }
  assert.deepEqual(states(), ['error']);
  assert.match(statuses()[0].error, /not available for Linux packages/);
  assert.equal(statuses()[0].info.reason, 'linux_updates_unavailable');
  settle();
});

test('a Squirrel download is named by its release name, or else by the version RELEASES lists', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  // RELEASES names the incoming package; the release notes come from its GitHub release.
  const Fetches = [];
  t.mock.method(globalThis, 'fetch', async (Url) => {
    Fetches.push(Url);
    const Body = Url.endsWith('/RELEASES')
      ? 'ABCDEF0123 ShowTrakTimers-2.1.0-full.nupkg 1000\n'
      : JSON.stringify({ body: 'What is new in 2.1.0' });
    return { ok: true, status: 200, text: async () => Body };
  });
  // A Squirrel install: Update.exe in the folder above the running app-<version>.
  const Root = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-squirrel-'));
  fs.writeFileSync(path.join(Root, 'Update.exe'), '');
  fs.mkdirSync(path.join(Root, 'app-2.0.0'));
  const SquirrelFeeds = [];
  squirrel.setFeedURL = (Feed) => SquirrelFeeds.push(Feed);
  squirrel.checkForUpdates = () => {};
  const QuitHooks = [];
  Manager.SetBeforeQuitForUpdate(() => QuitHooks.push('before-quit'));
  squirrel.quitAndInstall = () => QuitHooks.push('quitAndInstall');
  const WasPackaged = appState.isPackaged;
  const ExecPath = process.execPath;
  appState.isPackaged = true;
  Manager.SetUpdateChannel('stable');
  settle();
  try {
    // The check picks the Squirrel flow before its first await.
    process.execPath = path.join(Root, 'app-2.0.0', 'ShowTrak Timers.exe');
    const Checked = withPlatform('win32', () => handlers['AppUpdate:Check']());
    process.execPath = ExecPath;
    await Checked;
    assert.deepEqual(SquirrelFeeds, [
      { url: 'https://github.com/ShowTrak/ShowTrakTimers/releases/latest/download/' },
    ]);

    // Squirrel's own release name, when it gives one.
    squirrel.emit('update-downloaded', {}, '', '2.1.0', new Date(), '');
    assert.deepEqual(statuses().at(-1), { state: 'downloaded', info: { version: '2.1.0' } });

    // With none, the version read from RELEASES when the update became available.
    squirrel.emit('update-available');
    await flush();
    assert.deepEqual(statuses().at(-1), {
      state: 'available',
      info: { version: '2.1.0', releaseNotes: 'What is new in 2.1.0' },
    });
    squirrel.emit('update-downloaded', {}, '', '', new Date(), '');
    assert.deepEqual(statuses().at(-1), {
      state: 'downloaded',
      info: { version: '2.1.0', releaseNotes: 'What is new in 2.1.0' },
    });
    assert.deepEqual(Fetches, [
      'https://github.com/ShowTrak/ShowTrakTimers/releases/latest/download/RELEASES',
      'https://api.github.com/repos/ShowTrak/ShowTrakTimers/releases/tags/v2.1.0',
    ]);

    // Installing lets the quit past the app's shutdown guard first: Electron's
    // Windows updater never emits 'before-quit-for-update'.
    process.execPath = path.join(Root, 'app-2.0.0', 'ShowTrak Timers.exe');
    const Installed = withPlatform('win32', () => handlers['AppUpdate:Install']());
    process.execPath = ExecPath;
    await Installed;
    assert.deepEqual(QuitHooks, ['before-quit', 'quitAndInstall']);
    assert.equal(statuses().at(-1).state, 'installing');

    // A hook that returns a promise (the app closing its database) is waited
    // for: the installer starts the new version as soon as it is called.
    QuitHooks.length = 0;
    let FinishCleanup = () => {};
    Manager.SetBeforeQuitForUpdate(() => {
      QuitHooks.push('cleanup started');
      return new Promise((resolve) => {
        FinishCleanup = () => {
          QuitHooks.push('cleanup finished');
          resolve();
        };
      });
    });
    process.execPath = path.join(Root, 'app-2.0.0', 'ShowTrak Timers.exe');
    const Waiting = withPlatform('win32', () => handlers['AppUpdate:Install']());
    process.execPath = ExecPath;
    await flush();
    assert.deepEqual(QuitHooks, ['cleanup started']);
    FinishCleanup();
    await Waiting;
    assert.deepEqual(QuitHooks, ['cleanup started', 'cleanup finished', 'quitAndInstall']);

    // A cleanup that fails does not block the update.
    QuitHooks.length = 0;
    Manager.SetBeforeQuitForUpdate(() => Promise.reject(new Error('disk gone')));
    process.execPath = path.join(Root, 'app-2.0.0', 'ShowTrak Timers.exe');
    const Failed = withPlatform('win32', () => handlers['AppUpdate:Install']());
    process.execPath = ExecPath;
    await Failed;
    assert.deepEqual(QuitHooks, ['quitAndInstall']);
  } finally {
    process.execPath = ExecPath;
    appState.isPackaged = WasPackaged;
    delete squirrel.setFeedURL;
    delete squirrel.checkForUpdates;
    delete squirrel.quitAndInstall;
    fs.rmSync(Root, { recursive: true, force: true });
    settle();
  }
});
