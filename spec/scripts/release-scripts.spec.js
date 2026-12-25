// The pure parts of the release and test tooling: scripts/publish-release.js's
// options and repository detection, scripts/run-isolated-tests.js's sandbox,
// and scripts/dev.js's change classification. The rest drives git, gh,
// node --test and Electron, and is exercised by using it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Publish = require('../../scripts/publish-release');
const Isolated = require('../../scripts/run-isolated-tests');
const Dev = require('../../scripts/dev');

// --- publish-release ----------------------------------------------------------

test('publish defaults to a signed, notarised, watched release that asks first', () => {
  assert.deepEqual(Publish.parseArgs([]), {
    mode: 'publish',
    variant: 'signed-notarized',
    yes: false,
    watch: true,
    allowDirty: false,
  });
});

test('publish reads every option', () => {
  assert.deepEqual(
    Publish.parseArgs(['--draft', '-y', '--no-watch', '--allow-dirty', '--variant=unsigned']),
    {
      mode: 'draft',
      variant: 'unsigned',
      yes: true,
      watch: false,
      allowDirty: true,
    }
  );
  assert.equal(Publish.parseArgs(['--yes']).yes, true);
});

test('publish refuses an unknown option or variant', (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(process, 'exit', (Code) => {
    throw new Error(`exit ${Code}`);
  });
  assert.throws(() => Publish.parseArgs(['--publish-everything']), /exit 1/);
  assert.throws(() => Publish.parseArgs(['--variant=notarized']), /exit 1/);
  // There used to be a way to rebuild a published version in place. A published
  // release is never rebuilt now, so the option is refused like any other.
  assert.throws(() => Publish.parseArgs(['--republish']), /exit 1/);
});

test('publish finds owner/repo in https and ssh GitHub remotes', () => {
  for (const Url of [
    'https://github.com/ShowTrak/ShowTrakTimers.git',
    'https://github.com/ShowTrak/ShowTrakTimers',
    'git@github.com:ShowTrak/ShowTrakTimers.git',
    'ssh://git@github.com/ShowTrak/ShowTrakTimers.git',
  ]) {
    assert.equal(Publish.repoFromRemoteUrl(Url), 'ShowTrak/ShowTrakTimers', Url);
  }
  assert.equal(Publish.repoFromRemoteUrl('https://gitlab.com/ShowTrak/ShowTrakServer.git'), null);
  assert.equal(Publish.repoFromRemoteUrl(''), null);
});

test("publish knows whether the app's release gate gives a failed CI run a second try", () => {
  // An app whose workflow calls the shared one: the gate is in the shared file.
  const Caller = [
    'jobs:',
    '  build:',
    '    uses: ShowTrak/ShowTrak-Protocol/.github/workflows/electron-release.yml@main',
  ].join('\n');
  assert.equal(Publish.gateRetriesFailedCi(Caller), true);
  // A branch that still carries its own full copy, with the retry in it...
  const OwnCopy = [
    'jobs:',
    '  ci-gate:',
    '    steps:',
    '      - run: |',
    '          gh run rerun "$first_try" --failed --repo "$GITHUB_REPOSITORY"',
  ].join('\n');
  assert.equal(Publish.gateRetriesFailedCi(OwnCopy), true);
  // ...and an older copy, whose gate refuses the first failure.
  assert.equal(Publish.gateRetriesFailedCi(OwnCopy.replace('gh run rerun', 'gh run view')), false);
  assert.equal(Publish.gateRetriesFailedCi(''), false);
  assert.equal(Publish.gateRetriesFailedCi(undefined), false);
});

test('publish reads the CI runs of a commit the way the release gate does', () => {
  const Run = (status, conclusion, attempt = 1) => ({ status, conclusion, attempt });
  const Verdict = (Runs, GateRetries = true) => Publish.ciVerdict(Runs, GateRetries);
  assert.equal(Verdict([]), 'running');
  assert.equal(Verdict([Run('in_progress', null)]), 'running');
  assert.equal(Verdict([Run('completed', 'success')]), 'passed');
  assert.equal(Verdict([Run('completed', 'failure'), Run('completed', 'success')]), 'passed');
  // Red once: the gate runs the failed jobs again, so the release may go ahead.
  assert.equal(Verdict([Run('completed', 'failure')]), 'retry');
  assert.equal(Verdict([Run('completed', 'cancelled')]), 'retry');
  // Red after its second attempt: the gate refuses, and so does the script.
  assert.equal(Verdict([Run('completed', 'failure', 2)]), 'failed');
  // A workflow whose gate does not re-run anything refuses the first failure.
  assert.equal(Verdict([Run('completed', 'failure')], false), 'failed');
});

test('publish tells a run that never got a runner from one that failed', () => {
  const NeverStarted = { conclusion: 'cancelled', steps: 0, runner: '' };
  const Failed = { conclusion: 'failure', steps: 9, runner: 'GitHub Actions 12' };
  const CancelledByHand = { conclusion: 'cancelled', steps: 4, runner: 'GitHub Actions 12' };
  const Passed = { conclusion: 'success', steps: 9, runner: 'GitHub Actions 12' };
  const Skipped = { conclusion: 'skipped', steps: 0, runner: '' };
  assert.equal(Publish.onlyNeverStarted([Passed, NeverStarted, Skipped]), true);
  assert.equal(Publish.onlyNeverStarted([Passed, NeverStarted, Failed]), false);
  assert.equal(Publish.onlyNeverStarted([Passed, CancelledByHand]), false);
  assert.equal(Publish.onlyNeverStarted([Passed, Skipped]), false);
  assert.equal(Publish.onlyNeverStarted([]), false);
});

// watchRun drives `gh`, so it is run against a stand-in: a script named gh,
// first on the PATH, that answers from files. watch holds the exit status of
// each `gh run watch` in turn, run what GitHub says about the run each time it
// is asked (the last line repeats), jobs the jobs of its first attempt.
function fakeGh(t, { watch, run, jobs = [] }) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-fake-gh-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(Dir, 'watch'), `${watch.join('\n')}\n`);
  fs.writeFileSync(path.join(Dir, 'run'), `${run.map((R) => JSON.stringify(R)).join('\n')}\n`);
  fs.writeFileSync(path.join(Dir, 'jobs'), JSON.stringify(jobs));
  fs.writeFileSync(path.join(Dir, 'calls'), '');
  fs.writeFileSync(
    path.join(Dir, 'gh'),
    [
      '#!/bin/bash',
      'here=$(dirname "$0")',
      'echo "$1 $2" >> "$here/calls"',
      'next() { line=$(head -n 1 "$here/$1"); [ "$(wc -l < "$here/$1")" -gt 1 ] && sed -i.bak 1d "$here/$1"; echo "$line"; }',
      'if [ "$1 $2" = "run watch" ]; then exit "$(next watch)"; fi',
      'case "$2" in */jobs*) cat "$here/jobs" ;; *) next run ;; esac',
    ].join('\n'),
    { mode: 0o755 }
  );
  const Before = process.env.PATH;
  process.env.PATH = `${Dir}${path.delimiter}${Before}`;
  t.after(() => {
    process.env.PATH = Before;
  });
  t.mock.method(console, 'log', () => {});
  return () => fs.readFileSync(path.join(Dir, 'calls'), 'utf8').trim().split('\n');
}
const FAST = { lookupMs: 5, rerunPollMs: 5, rerunWaitMs: 400, restartsUnstarted: true };
const POSIX = process.platform === 'win32' ? { skip: 'the stand-in gh is a shell script' } : {};

test('publish: a watch that ends cleanly is a build that passed', POSIX, async (t) => {
  const Calls = fakeGh(t, { watch: [0], run: [] });
  assert.equal(await Publish.watchRun('o/r', 7, FAST), 'passed');
  assert.deepEqual(Calls(), ['run watch']);
});

test(
  'publish: a watch cut off while the run is still going is taken up again',
  POSIX,
  async (t) => {
    const Calls = fakeGh(t, {
      watch: [1, 1, 0],
      run: [{ status: 'in_progress', conclusion: null, attempt: 1 }],
    });
    assert.equal(await Publish.watchRun('o/r', 7, FAST), 'passed');
    assert.equal(Calls().filter((C) => C === 'run watch').length, 3);
  }
);

test(
  'publish: a watch that failed on a run that passed is a build that passed',
  POSIX,
  async (t) => {
    fakeGh(t, { watch: [1], run: [{ status: 'completed', conclusion: 'success', attempt: 1 }] });
    assert.equal(await Publish.watchRun('o/r', 7, FAST), 'passed');
  }
);

test('publish: a run in which a job really failed is a failed build, at once', POSIX, async (t) => {
  const Calls = fakeGh(t, {
    watch: [1],
    run: [{ status: 'completed', conclusion: 'failure', attempt: 1 }],
    jobs: [{ conclusion: 'failure', steps: 9, runner: 'GitHub Actions 12' }],
  });
  assert.equal(await Publish.watchRun('o/r', 7, FAST), 'failed');
  assert.equal(Calls().filter((C) => C === 'run watch').length, 1);
});

test(
  'publish: a run whose jobs never got a runner is waited for and watched again',
  POSIX,
  async (t) => {
    const Calls = fakeGh(t, {
      watch: [1, 0],
      run: [
        { status: 'completed', conclusion: 'failure', attempt: 1 },
        { status: 'completed', conclusion: 'failure', attempt: 1 },
        { status: 'queued', conclusion: null, attempt: 2 },
      ],
      jobs: [
        { conclusion: 'success', steps: 9, runner: 'GitHub Actions 12' },
        { conclusion: 'cancelled', steps: 0, runner: '' },
      ],
    });
    assert.equal(await Publish.watchRun('o/r', 7, FAST), 'passed');
    assert.equal(Calls().filter((C) => C === 'run watch').length, 2);
  }
);

test('publish: if nothing starts those jobs again, the build failed', POSIX, async (t) => {
  fakeGh(t, {
    watch: [1],
    run: [{ status: 'completed', conclusion: 'failure', attempt: 1 }],
    jobs: [{ conclusion: 'cancelled', steps: 0, runner: '' }],
  });
  assert.equal(await Publish.watchRun('o/r', 7, FAST), 'failed');
});

test('publish: an app that does not restart such runs is not waited for', POSIX, async (t) => {
  const Calls = fakeGh(t, {
    watch: [1],
    run: [{ status: 'completed', conclusion: 'failure', attempt: 1 }],
    jobs: [{ conclusion: 'cancelled', steps: 0, runner: '' }],
  });
  const Started = Date.now();
  assert.equal(await Publish.watchRun('o/r', 7, { ...FAST, restartsUnstarted: false }), 'failed');
  assert.ok(Date.now() - Started < FAST.rerunWaitMs, 'it waited for a restart nobody does');
  assert.deepEqual(Calls(), ['run watch', 'api repos/o/r/actions/runs/7']);
});

test('publish: a second failure is not waited for again', POSIX, async (t) => {
  const Calls = fakeGh(t, {
    watch: [1, 1],
    run: [
      { status: 'completed', conclusion: 'failure', attempt: 1 },
      { status: 'in_progress', conclusion: null, attempt: 2 },
      { status: 'completed', conclusion: 'failure', attempt: 2 },
    ],
    jobs: [{ conclusion: 'cancelled', steps: 0, runner: '' }],
  });
  assert.equal(await Publish.watchRun('o/r', 7, FAST), 'failed');
  assert.equal(Calls().filter((C) => C === 'run watch').length, 2);
});

// --- run-isolated-tests -------------------------------------------------------

test('the isolated suite sees an empty home on every platform', () => {
  const Sandbox = path.join('/tmp', 'showtrak-isolated-x');
  const Env = Isolated.isolatedEnv(Sandbox, { PATH: '/bin', HOME: '/Users/op' });
  assert.deepEqual(Env, {
    PATH: '/bin',
    HOME: Sandbox,
    USERPROFILE: Sandbox,
    APPDATA: path.join(Sandbox, 'AppData', 'Roaming'),
    XDG_DATA_HOME: path.join(Sandbox, '.local', 'share'),
  });
});

test('the isolated suite runs one file at a time, and passes extra arguments on', () => {
  assert.deepEqual(Isolated.testArgs(['test/db.test.js']), [
    '--test',
    '--test-concurrency=1',
    '--test-timeout=60000',
    '--test-force-exit',
    'test/db.test.js',
  ]);
});

// --- dev ----------------------------------------------------------------------

test('dev leaves what esbuild and build-css write to them', () => {
  for (const Rel of [
    'js/app/main.ts',
    'js/app/lib/x.ts',
    'css/main.css',
    'preloader.ts',
    'sw.ts',
  ]) {
    assert.equal(Dev.classifyAssetChange(Rel), 'ignore', Rel);
  }
});

test('dev rebuilds main.css for a stylesheet part, and copies anything else', () => {
  assert.equal(Dev.classifyAssetChange('css/parts/10-timers.css'), 'css');
  for (const Rel of ['index.html', 'img/logo.png', 'manifest.webmanifest', 'css/fonts.css', null]) {
    assert.equal(Dev.classifyAssetChange(Rel), 'copy', String(Rel));
  }
});

test('dev rebuilds shared/ for the compiled entry points’ TypeScript only', () => {
  assert.equal(Dev.isSharedSourceChange('runtime/logging.ts'), true);
  assert.equal(Dev.isSharedSourceChange(path.join('electron', 'app-updater.ts')), true);
  assert.equal(Dev.isSharedSourceChange('app.d.ts'), false);
  assert.equal(Dev.isSharedSourceChange('timers/api.d.ts'), false);
  assert.equal(Dev.isSharedSourceChange('README.md'), false);
  assert.equal(Dev.isSharedSourceChange(null), false);
});

test('dev turns on the app’s window reload with the variable the app reads', () => {
  assert.equal(Dev.DEV_RELOAD_ENV, 'SHOWTRAK_DEV_RELOAD');
});
