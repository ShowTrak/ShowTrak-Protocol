// scripts/run-isolated-tests.js, the apps' `npm test`: its pure parts, and
// whole runs of it over small suites written to a temp folder. The runs start
// real node processes, because what the script promises is about processes:
// every test file in a home of its own, no result lost without the run
// failing, a stuck file named and stopped, files kept apart.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Isolated = require('../../scripts/run-isolated-tests');
const { isTotalsLine } = require('../../scripts/lib/file-reporter');
const { countedAs } = require('../../scripts/lib/results-recorder');

const RUNNER = path.join(__dirname, '..', '..', 'scripts', 'run-isolated-tests.js');

// --- the pure parts ------------------------------------------------------------

test('a test file sees an empty home on every platform', () => {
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

test('a test file is told where its results go, and not that node --test started it', () => {
  const Env = Isolated.fileEnv(
    '/s',
    { resultsPath: '/r.jsonl', lingerMs: 30_000 },
    { PATH: '/bin', NODE_TEST_CONTEXT: 'child-v8', NODE_TEST_WORKER_ID: '3' }
  );
  assert.equal(Env.SHOWTRAK_TEST_RESULTS, '/r.jsonl');
  assert.equal(Env.SHOWTRAK_TEST_LINGER_MS, '30000');
  // No temp folder was named: the one of the run is left as it is.
  assert.equal('TMPDIR' in Env, false);
  assert.equal(Env.HOME, '/s');
  assert.equal(Env.PATH, '/bin');
  assert.equal('NODE_TEST_CONTEXT' in Env, false);
  assert.equal('NODE_TEST_WORKER_ID' in Env, false);
  assert.equal('FORCE_COLOR' in Env, false);
});

test('a test file is given its own temp folder under every name a platform reads', () => {
  const Env = Isolated.fileEnv(
    '/s',
    { resultsPath: '/r', temp: '/s-tmp' },
    { TMPDIR: '/tmp', TEMP: 'C:\\Temp', PATH: '/bin' }
  );
  assert.deepEqual([Env.TMPDIR, Env.TEMP, Env.TMP], ['/s-tmp', '/s-tmp', '/s-tmp']);
});

test('a test file prints in colour when the run does, unless the caller decided', () => {
  const To = { resultsPath: '/r', colour: true };
  assert.equal(Isolated.fileEnv('/s', To, {}).FORCE_COLOR, '1');
  assert.equal(Isolated.fileEnv('/s', To, { FORCE_COLOR: '0' }).FORCE_COLOR, '0');
});

test('arguments: files and patterns are the suite, options go to node', () => {
  assert.deepEqual(
    Isolated.parseArgs(['test/db.test.js', '--test-only', 'test/x*.test.js', '--test-timeout=5']),
    {
      patterns: ['test/db.test.js', 'test/x*.test.js'],
      nodeArgs: ['--test-only', '--test-timeout=5'],
      concurrency: null,
      shard: null,
      problem: null,
    }
  );
});

test('arguments: the common options may give their value as the next argument', () => {
  const Parsed = Isolated.parseArgs([
    '--test-name-pattern',
    'opens the file',
    '--test-reporter',
    'dot',
    'test/db.test.js',
  ]);
  assert.deepEqual(Parsed.nodeArgs, ['--test-name-pattern=opens the file', '--test-reporter=dot']);
  assert.deepEqual(Parsed.patterns, ['test/db.test.js']);
  // An option the script does not know takes no value: the next word is a file.
  assert.deepEqual(Isolated.parseArgs(['--inspect-port', '9230']).patterns, ['9230']);
});

test('arguments: --test-concurrency and --test-shard are acted on, not passed on', () => {
  const Parsed = Isolated.parseArgs(['--test-concurrency=3', '--test-shard', '2/5']);
  assert.equal(Parsed.concurrency, 3);
  assert.deepEqual(Parsed.shard, { index: 2, total: 5 });
  assert.deepEqual(Parsed.nodeArgs, []);
  assert.equal(Parsed.problem, null);
  for (const Bad of ['--test-concurrency=0', '--test-concurrency=two', '--test-concurrency']) {
    assert.match(Isolated.parseArgs([Bad]).problem, /--test-concurrency needs a number/, Bad);
  }
  for (const Bad of ['--test-shard=3', '--test-shard=4/3', '--test-shard=0/3']) {
    assert.match(Isolated.parseArgs([Bad]).problem, /--test-shard needs <index>\/<total>/, Bad);
  }
});

test('a shard is every n-th file, as node --test-shard picks them', () => {
  const Files = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(Isolated.shardOf(Files, null), Files);
  assert.deepEqual(Isolated.shardOf(Files, { index: 1, total: 2 }), ['a', 'c', 'e']);
  assert.deepEqual(Isolated.shardOf(Files, { index: 2, total: 2 }), ['b', 'd']);
});

test('the plan: first at the front, alone taken out, groups known by file', () => {
  const Plan = Isolated.planRun(['a', 'b', 'c', 'd', 'e'], {
    first: ['d', 'not-in-this-run', 'b'],
    apart: [['a', 'c', 'not-in-this-run'], ['e']],
    alone: ['b'],
  });
  // b is alone, so it is not first as well.
  assert.deepEqual(Plan.together, ['d', 'a', 'c', 'e']);
  assert.deepEqual(Plan.alone, ['b']);
  assert.deepEqual(
    [...Plan.groupOf],
    [
      ['a', 0],
      ['c', 0],
      ['e', 1],
    ]
  );
  const Plain = Isolated.planRun(['b', 'a']);
  assert.deepEqual(Plain.together, ['b', 'a']);
  assert.deepEqual(Plain.alone, []);
  assert.equal(Plain.groupOf.size, 0);
});

test('node gets a time limit per test, the output reporter and the recorder', () => {
  const Args = Isolated.fileArgs([]);
  // The recorder twice: loaded before the test file, and named as a reporter.
  assert.match(Args[0], /^--require=.*results-recorder\.js$/);
  assert.equal(path.isAbsolute(Args[0].slice('--require='.length)), true);
  assert.equal(Args[1], `--test-timeout=${Isolated.TEST_TIMEOUT_MS}`);
  assert.equal(Args.includes('--test-force-exit'), false);
  assert.equal(Args.includes('--test'), false);
  const Reporters = Args.filter((Arg) => Arg.startsWith('--test-reporter='));
  assert.equal(Reporters.length, 2);
  assert.match(Reporters[0], /^--test-reporter=file:\/\/.*\/scripts\/lib\/file-reporter\.js$/);
  assert.match(Reporters[1], /^--test-reporter=file:\/\/.*\/scripts\/lib\/results-recorder\.js$/);
  assert.equal(Args.filter((Arg) => Arg === '--test-reporter-destination=stdout').length, 2);
});

test("the caller's time limit and reporter replace the defaults, the recorder stays", () => {
  const Args = Isolated.fileArgs(['--test-timeout=5000', '--test-reporter=dot']);
  assert.deepEqual(Args.slice(1, 3), ['--test-timeout=5000', '--test-reporter=dot']);
  assert.equal(Args.filter((Arg) => Arg.startsWith('--test-timeout')).length, 1);
  const Reporters = Args.filter((Arg) => Arg.startsWith('--test-reporter='));
  assert.equal(Reporters.length, 2);
  assert.match(Reporters[1], /results-recorder\.js$/);
  // node wants one destination per reporter once there are two.
  assert.equal(Args.filter((Arg) => Arg.startsWith('--test-reporter-destination=')).length, 2);

  const Own = Isolated.fileArgs(['--test-reporter=tap', '--test-reporter-destination=stderr']);
  assert.deepEqual(
    Own.filter((Arg) => Arg.startsWith('--test-reporter-destination=')),
    ['--test-reporter-destination=stderr', '--test-reporter-destination=stdout']
  );
});

test('a time limit comes from its variable; 0 turns it off; nonsense is the default', () => {
  assert.equal(Isolated.deadlineMs(undefined, 500), 500);
  assert.equal(Isolated.deadlineMs('', 500), 500);
  assert.equal(Isolated.deadlineMs('0', 500), 0);
  assert.equal(Isolated.deadlineMs('1500', 500), 1500);
  assert.equal(Isolated.deadlineMs('soon', 500), 500);
  assert.equal(Isolated.deadlineMs('-1', 500), 500);
});

test('results are complete only with totals and the end mark', (t) => {
  const Folder = fs.mkdtempSync(path.join(os.tmpdir(), 'st-protocol-results-'));
  t.after(() => fs.rmSync(Folder, { recursive: true, force: true }));
  const Write = (Lines) => {
    const File = path.join(Folder, `r${Math.random()}.jsonl`);
    fs.writeFileSync(File, Lines.join('\n'));
    return File;
  };
  const Counts = { tests: 2, failed: 0, passed: 2, cancelled: 0, skipped: 0, todo: 0, suites: 0 };
  const None = { tests: 0, suites: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
  const Summary = JSON.stringify({ type: 'summary', counts: Counts, success: true });

  assert.deepEqual(Isolated.readResults(path.join(Folder, 'missing.jsonl')), {
    counts: null,
    seen: None,
    complete: false,
    failures: [],
    lingering: null,
  });
  assert.deepEqual(Isolated.readResults(Write([Summary, '{"type":"end"}', ''])), {
    counts: Counts,
    seen: None,
    complete: true,
    failures: [],
    lingering: null,
  });
  // Stopped before the end mark, with its last line cut short.
  assert.equal(Isolated.readResults(Write([Summary, '{"type":"en'])).complete, false);
  assert.equal(Isolated.readResults(Write(['{"type":"end"}'])).complete, false);
});

test('results as they came: each test, each failure with its error, what was left open', (t) => {
  const File = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'st-protocol-results-')), 'r');
  t.after(() => fs.rmSync(path.dirname(File), { recursive: true, force: true }));
  fs.writeFileSync(
    File,
    [
      { type: 'test', as: 'passed' },
      { type: 'test', as: 'passed' },
      { type: 'test', as: 'suites' },
      { type: 'test', as: 'failed' },
      { type: 'failure', text: 'test at test/a.test.js:3:1\n✖ adds up\n  no' },
      { type: 'test', as: 'cancelled' },
      { type: 'failure', text: 'test at test/a.test.js:9:1\n✖ waits\n  timed out' },
      { type: 'test', as: 'skipped' },
      { type: 'test', as: 'todo' },
      // Not one of node's totals: not counted.
      { type: 'test', as: 'constructor' },
      {
        type: 'lingering',
        afterMs: 30_000,
        open: ['Timeout', 'TCPServerWrap', 'Timeout'],
        busyMs: 12,
      },
    ]
      .map((Line) => JSON.stringify(Line))
      .join('\n')
  );
  const Results = Isolated.readResults(File);
  assert.deepEqual(Results.seen, {
    tests: 6,
    suites: 1,
    passed: 2,
    failed: 1,
    cancelled: 1,
    skipped: 1,
    todo: 1,
  });
  assert.equal(Results.failures.length, 2);
  assert.match(Results.failures[1], /waits/);
  assert.deepEqual(Results.lingering, {
    afterMs: 30_000,
    open: ['Timeout', 'TCPServerWrap', 'Timeout'],
    busyMs: 12,
  });
  assert.equal(Results.complete, false);
  assert.equal(Results.counts, null);
});

test('the recorder counts a result as node does', () => {
  const Event = (type, data) => ({ type, data: { name: 'x', nesting: 0, ...data } });
  const Test = { type: 'test' };
  assert.equal(countedAs(Event('test:pass', { details: Test })), 'passed');
  assert.equal(countedAs(Event('test:pass', { details: { type: 'suite' } })), 'suites');
  assert.equal(countedAs(Event('test:fail', { details: { type: 'suite' } })), 'suites');
  assert.equal(countedAs(Event('test:pass', { details: Test, skip: 'not here' })), 'skipped');
  assert.equal(countedAs(Event('test:pass', { details: Test, skip: true })), 'skipped');
  assert.equal(countedAs(Event('test:fail', { details: Test, todo: true })), 'todo');
  const Failed = (failureType) =>
    Event('test:fail', { details: { ...Test, error: { failureType } } });
  assert.equal(countedAs(Failed('testCodeFailure')), 'failed');
  assert.equal(countedAs(Failed('testTimeoutFailure')), 'cancelled');
  assert.equal(countedAs(Failed('cancelledByParent')), 'cancelled');
});

test('what fails a file: a failed test, a bad exit, missing results, a limit', () => {
  const Limits = { fileDeadlineMs: 300_000 };
  const Counts = { tests: 5, failed: 0, passed: 5, cancelled: 0, skipped: 0, todo: 0, suites: 0 };
  const Passed = { code: 0, signal: null, stopped: null, counts: Counts, complete: true };
  assert.equal(Isolated.failureOf(Passed, Limits), null);
  assert.equal(
    Isolated.failureOf({ ...Passed, code: 1, counts: { ...Counts, failed: 2 } }, Limits),
    '2 of 5 tests failed'
  );
  assert.equal(
    Isolated.failureOf({ ...Passed, code: 1, counts: { ...Counts, cancelled: 1 } }, Limits),
    '1 of 5 tests failed'
  );
  // Every test passed, and node still failed the file (an error after its tests ended).
  assert.equal(Isolated.failureOf({ ...Passed, code: 1 }, Limits), 'exit code 1');
  // The case the script exists for: a clean exit that reported only part of the file.
  assert.equal(
    Isolated.failureOf({ ...Passed, counts: null, complete: false }, Limits),
    'ended before all of its results were reported'
  );
  assert.equal(
    Isolated.failureOf({ ...Passed, code: 7, counts: null, complete: false }, Limits),
    'exit code 7 before all of its results were reported'
  );
  assert.equal(
    Isolated.failureOf({ ...Passed, code: null, signal: 'SIGSEGV' }, Limits),
    'ended by SIGSEGV'
  );
  assert.equal(
    Isolated.failureOf(
      { ...Passed, code: null, signal: 'SIGKILL', stopped: 'file-deadline' },
      Limits
    ),
    'still running after 5 minutes: stopped'
  );
  assert.match(
    Isolated.failureOf({ ...Passed, stopped: 'run-deadline' }, Limits),
    /run was stopped/
  );
  assert.equal(Isolated.failureOf({ stopped: 'not-started' }, Limits), 'not started');
  assert.match(Isolated.failureOf({ error: 'spawn EAGAIN' }, Limits), /could not be started/);

  // Stopped by this script for staying after its last test, or gone by itself just after.
  const Lingering = { afterMs: 30_000, open: ['Timeout', 'TCPServerWrap', 'Timeout'], busyMs: 40 };
  const Stopped = { code: null, signal: 'SIGKILL', stopped: 'lingering', lingering: Lingering };
  assert.equal(
    Isolated.failureOf({ ...Passed, ...Stopped, counts: null, complete: false }, Limits),
    'kept running for more than 30 seconds after its last test (left open: Timeout x2, TCPServerWrap)'
  );
  // Nothing node can name: waiting on something, or at work the whole time (on
  // Windows a file watcher on a deleted folder, which reports it without end).
  assert.equal(
    Isolated.failureOf({ ...Passed, lingering: { afterMs: 30_000, open: [], busyMs: 90 } }, Limits),
    'kept running for more than 30 seconds after its last test (nothing left open that node can name)'
  );
  assert.equal(
    Isolated.failureOf(
      { ...Passed, lingering: { afterMs: 30_000, open: [], busyMs: 29_700 } },
      Limits
    ),
    'kept running for more than 30 seconds after its last test' +
      ' (nothing left open that node can name, and its process was busy all that time)'
  );
  // A name says more than how busy it was.
  assert.match(
    Isolated.failureOf(
      { ...Passed, lingering: { afterMs: 30_000, open: ['Immediate'], busyMs: 29_700 } },
      Limits
    ),
    /\(left open: Immediate\)$/
  );
});

test('the end of a run says what to look for when node can name nothing left open', () => {
  const Limits = { fileDeadlineMs: 300_000, runDeadlineMs: 900_000 };
  const Run = {
    total: 1,
    live: false,
    stopping: null,
    limits: Limits,
    paint: (_Format, Text) => Text,
  };
  const Stayed = (lingering) => ({
    file: 'test/a.test.js',
    failure: 'kept running',
    stopped: 'lingering',
    complete: false,
    lingering,
    failures: [],
    output: '✔ one (1ms)\n',
  });
  const Named = Isolated.failedReport(
    [Stayed({ afterMs: 30_000, open: ['Timeout'], busyMs: 3 })],
    Run
  );
  assert.match(Named, /something it started was still open/);
  assert.doesNotMatch(Named, /fs\.watch/);
  const Unnamed = Isolated.failedReport(
    [Stayed({ afterMs: 30_000, open: [], busyMs: 29_900 })],
    Run
  );
  assert.match(Unnamed, /something it started was still open/);
  assert.match(Unnamed, /a file watcher \(fs\.watch\)/);
});

test('the totals: what node reported for a file, or else the results seen until it ended', () => {
  const Counts = (Passed, Failed) => ({
    tests: Passed + Failed + 1,
    failed: Failed,
    passed: Passed,
    cancelled: 0,
    skipped: 1,
    todo: 0,
    suites: 2,
  });
  assert.deepEqual(
    Isolated.totalsOf([
      { counts: Counts(3, 0), seen: Counts(9, 9) },
      // Not started: nothing at all.
      { counts: null },
      { counts: Counts(1, 2) },
      // Ended early: no totals of its own.
      { counts: null, seen: { ...Counts(1, 1), cancelled: 1, tests: 4 } },
    ]),
    { tests: 12, suites: 6, pass: 5, fail: 3, cancelled: 1, skipped: 3, todo: 0 }
  );
});

test("the output reporter leaves out a file's own totals and nothing else", () => {
  const Diagnostic = (message, nesting = 0) => ({
    type: 'test:diagnostic',
    data: { nesting, message },
  });
  for (const Line of ['tests 12', 'suites 0', 'pass 12', 'fail 0', 'duration_ms 31.5']) {
    assert.equal(isTotalsLine(Diagnostic(Line)), true, Line);
  }
  assert.equal(isTotalsLine(Diagnostic('tests 12', 1)), false);
  assert.equal(
    isTotalsLine(Diagnostic('Error: a resource generated asynchronous activity')),
    false
  );
  assert.equal(isTotalsLine({ type: 'test:pass', data: { nesting: 0, name: 'tests 12' } }), false);
});

// --- whole runs ------------------------------------------------------------------

const PASSING = `
const test = require('node:test');
test('one', () => {});
test('two', () => {});
`;

// A test file that notes when it started and ended, and what home it saw, in
// the file named by SPEC_LOG, and takes SPEC_MS (or 300 ms) to run.
const TIMED = `
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Name = path.basename(__filename);
const Note = (What) => fs.appendFileSync(process.env.SPEC_LOG, JSON.stringify({ Name, What, At: Date.now(), Home: os.homedir(), Temp: os.tmpdir() }) + '\\n');
// Left behind on purpose, as tests do.
fs.mkdtempSync(path.join(os.tmpdir(), 'left-behind-'));
Note('start');
test('takes a moment', async () => {
  await new Promise((Done) => setTimeout(Done, Number(process.env.SPEC_MS || 300)));
});
test.after(() => Note('end'));
`;

/** A temp app root with `files` in it and a scripts/run.js that calls main(settings). */
function makeApp(t, files, settings = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-protocol-suite-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const all = {
    ...files,
    'scripts/run.js': `require(${JSON.stringify(RUNNER)}).main(${JSON.stringify(settings)});\n`,
  };
  for (const [file, text] of Object.entries(all)) {
    const full = path.join(root, ...file.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return root;
}

/** Run the app's suite: { code, out } with everything it printed. */
function runApp(root, args = [], env = {}) {
  const Result = spawnSync(process.execPath, ['scripts/run.js', ...args], {
    cwd: root,
    env: { ...process.env, SPEC_LOG: path.join(root, 'spec.log'), ...env },
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { code: Result.status, out: `${Result.stdout}${Result.stderr}` };
}

/** What the TIMED files of a run noted: { name: { start, end, home, temp } }. */
function notes(root) {
  const Seen = {};
  for (const Line of fs.readFileSync(path.join(root, 'spec.log'), 'utf8').split('\n')) {
    if (!Line) continue;
    const { Name, What, At, Home, Temp } = JSON.parse(Line);
    Seen[Name] = { ...Seen[Name], [What]: At, home: Home, temp: Temp };
  }
  return Seen;
}

/** The most files that were running at one moment. */
function mostAtOnce(seen) {
  const Events = Object.values(seen).flatMap(({ start, end }) => [
    [start, 1],
    [end, -1],
  ]);
  // An end before a start at the same instant: touching is not overlapping.
  Events.sort((A, B) => A[0] - B[0] || A[1] - B[1]);
  let Running = 0;
  let Most = 0;
  for (const [, Change] of Events) Most = Math.max(Most, (Running += Change));
  return Most;
}

/** The totals a run printed last, as { files, tests, pass, fail, ... }. */
function totals(out) {
  const Found = {};
  for (const [, Name, Value] of out.matchAll(/^ℹ (\w+) (\d+)$/gm)) Found[Name] = Number(Value);
  return Found;
}

/** True once no process has this id (a process that has ended but was not collected counts). */
async function gone(pid, withinMs = 10_000) {
  const Until = Date.now() + withinMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    try {
      // Linux: "pid (name) Z ..." is a process that has ended.
      if (/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))) return true;
    } catch {
      // No /proc here.
    }
    if (Date.now() > Until) return false;
    await new Promise((Done) => setTimeout(Done, 100));
  }
}

test('a suite runs file by file, each in a home of its own, and the totals add up', (t) => {
  const root = makeApp(t, {
    'test/a.test.js': TIMED,
    'test/b.test.js': TIMED,
    'test/deep/c.test.js': PASSING,
    // Not a test file: only *.test.js is the suite.
    'test/helpers/util.js': 'throw new Error("a helper was run as a test file");\n',
  });
  const { code, out } = runApp(root);
  assert.equal(code, 0, out);
  assert.deepEqual(totals(out), {
    files: 3,
    tests: 4,
    suites: 0,
    pass: 4,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
    duration_ms: totals(out).duration_ms,
  });
  // Each file is printed as one block under its name, closed with its result.
  assert.match(
    out,
    /^▶ test\/a\.test\.js\n {2}✔ takes a moment \([\d.]+ms\)\n✔ test\/a\.test\.js \(\d+ms\)$/m
  );
  assert.match(
    out,
    /^▶ test\/deep\/c\.test\.js\n {2}✔ one .*\n {2}✔ two .*\n✔ test\/deep\/c\.test\.js/m
  );
  // A file's own totals are not repeated 3 times over.
  assert.equal(out.match(/^\s*ℹ tests /gm).length, 1);

  const Seen = notes(root);
  assert.match(Seen['a.test.js'].home, /showtrak-isolated-/);
  assert.notEqual(Seen['a.test.js'].home, Seen['b.test.js'].home);
  // So is the temp folder, and what a file left in it.
  assert.match(Seen['a.test.js'].temp, /showtrak-isolated-/);
  assert.notEqual(Seen['a.test.js'].temp, Seen['b.test.js'].temp);
  assert.notEqual(Seen['a.test.js'].temp, Seen['a.test.js'].home);
  // The homes are gone with the run, and the temp folders with what was left in them.
  assert.equal(fs.existsSync(Seen['a.test.js'].home), false);
  assert.equal(fs.existsSync(Seen['a.test.js'].temp), false);
  assert.equal(fs.existsSync(path.dirname(path.dirname(Seen['a.test.js'].home))), false);
});

test('a failed test fails the run, and is shown again at the end with its error', (t) => {
  const root = makeApp(t, {
    'test/good.test.js': PASSING,
    'test/bad.test.js': `
const test = require('node:test');
const assert = require('node:assert/strict');
test('adds up', () => { assert.equal(1 + 1, 3, 'sums are broken'); });
test('still fine', () => {});
`,
  });
  const { code, out } = runApp(root);
  assert.equal(code, 1, out);
  assert.match(out, /^✖ test\/bad\.test\.js \(\d+ms\): 1 of 2 tests failed$/m);
  assert.match(out, /^✔ test\/good\.test\.js/m);
  const End = out.slice(out.indexOf('✖ 1 of 2 test files failed:'));
  assert.match(End, /^✖ test\/bad\.test\.js: 1 of 2 tests failed$/m);
  assert.match(End, /test at test[\\/]bad\.test\.js:4:1/);
  assert.match(End, /sums are broken/);
  assert.deepEqual(
    [totals(out).files, totals(out).tests, totals(out).pass, totals(out).fail],
    [2, 4, 3, 1]
  );
});

test('no result is lost, however a file ends: a forced exit is a failed run', (t) => {
  const root = makeApp(t, {
    'test/good.test.js': PASSING,
    'test/exits.test.js': `
const test = require('node:test');
test('one', () => {});
test('ends the process', () => { process.exit(0); });
test('never runs', () => {});
`,
  });
  const { code, out } = runApp(root);
  // Exit code 0 from the file, and one test that never ran: under
  // \`node --test\` that was a green run with a smaller total.
  assert.equal(code, 1, out);
  assert.match(
    out,
    /^✖ test\/exits\.test\.js \(\d+ms\): ended before all of its results were reported$/m
  );
  assert.match(out, /the totals below hold the results it\nhad reported until then/);
  // The two of the good file, and the one that passed before the exit if its
  // result had been reported by then. Never the test that did not run.
  assert.ok([2, 3].includes(totals(out).tests), out);
  assert.equal(totals(out).fail, 0);
});

test('the error of a failed test is shown however the file ends afterwards', (t) => {
  const root = makeApp(t, {
    'test/good.test.js': PASSING,
    'test/fails-then-exits.test.js': `
const test = require('node:test');
const assert = require('node:assert/strict');
test('adds up', () => { assert.equal(1 + 1, 3, 'sums are broken'); });
test('ends the process a moment later', async () => {
  await new Promise((Done) => setTimeout(Done, 200));
  process.exit(3);
});
`,
  });
  const { code, out } = runApp(root);
  assert.equal(code, 1, out);
  const End = out.slice(out.indexOf('✖ 1 of 2 test files failed:'));
  assert.match(
    End,
    /^✖ test\/fails-then-exits\.test\.js: exit code 3 before all of its results were reported$/m
  );
  // node prints the errors in a list when a file has finished: this one never did.
  assert.match(End, /test at test[\\/]fails-then-exits\.test\.js:4:1/);
  assert.match(End, /sums are broken/);
  assert.equal(totals(out).fail, 1);
});

test('every result of a large, fast file is counted, with --test-force-exit too', (t) => {
  // The case that lost results under \`node --test --test-force-exit\`: a file
  // whose many results are all produced in the moment before it ends.
  const Many = `
const test = require('node:test');
for (let i = 0; i < 400; i++) test('fast test number ' + i + ' ' + 'x'.repeat(200), () => {});
`;
  const root = makeApp(t, { 'test/many.test.js': Many, 'test/more.test.js': Many });
  for (const Args of [[], ['--test-force-exit']]) {
    for (let Round = 0; Round < 3; Round++) {
      const { code, out } = runApp(root, Args);
      assert.equal(code, 0, out);
      assert.equal(totals(out).tests, 800, `${Args} round ${Round}`);
      assert.equal(totals(out).pass, 800);
      assert.equal(out.match(/✔ fast test number /g).length, 800);
    }
  }
});

test('a failed test that leaves something open: its error is shown, the file is stopped soon', (t) => {
  // What a failing test usually looks like: the line that would have closed
  // the server is after the one that threw.
  const root = makeApp(t, {
    'test/good.test.js': PASSING,
    'test/leaves.test.js': `
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
test('passes first', () => {});
test('fails before it closes its server', async () => {
  const Server = net.createServer().listen(0, '127.0.0.1');
  await new Promise((Done) => Server.once('listening', Done));
  assert.equal(1 + 1, 3, 'sums are broken');
  Server.close();
});
test('passes after', () => {});
`,
  });
  const Started = Date.now();
  const { code, out } = runApp(root, [], { SHOWTRAK_TEST_LINGER_MS: '2000' });
  assert.equal(code, 1, out);
  assert.ok(Date.now() - Started < 60_000, 'stopped soon after its last test, not at a deadline');
  assert.match(
    out,
    /^✖ test\/leaves\.test\.js \(\d+ms\): kept running for more than 2 seconds after its last test \(left open: TCPServerWrap\)$/m
  );
  const End = out.slice(out.indexOf('✖ 1 of 2 test files failed:'));
  assert.match(End, /test at test[\\/]leaves\.test\.js:6:1/);
  assert.match(End, /sums are broken/);
  assert.match(End, /something it started was still open/);
  // Every test of the file had reported, so all of them are in the totals.
  assert.deepEqual(
    [totals(out).tests, totals(out).pass, totals(out).fail, totals(out).cancelled],
    [5, 4, 1, 0]
  );
});

test('a file that stays after its tests is stopped with the processes it started', async (t) => {
  const root = makeApp(t, {
    'test/good.test.js': PASSING,
    'test/stays.test.js': `
const test = require('node:test');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
test('passes at once', () => {});
// Left running on purpose: a timer here, and a process of its own.
setInterval(() => {}, 1000);
const Child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.env.SPEC_LOG, String(Child.pid));
`,
  });
  const { code, out } = runApp(root, [], { SHOWTRAK_TEST_LINGER_MS: '2000' });
  assert.equal(code, 1, out);
  assert.match(
    out,
    /^✖ test\/stays\.test\.js \(\d+ms\): kept running for more than 2 seconds after its last test \(left open: .*\)$/m
  );
  const [, Open] = out.match(/left open: (.*)\)$/m);
  assert.match(Open, /Timeout/);
  assert.match(Open, /ProcessWrap/);
  // Its test passed and is shown, so the reader can tell that nothing is wrong with it.
  assert.match(out, /✔ passes at once/);
  assert.match(out, /^✔ test\/good\.test\.js/m);
  assert.equal(totals(out).tests, 3);
  const Pid = Number(fs.readFileSync(path.join(root, 'spec.log'), 'utf8'));
  assert.ok(Pid > 0);
  assert.equal(await gone(Pid), true, 'the process the test file started was stopped too');
});

test('a file that is alone prints as it runs, and still gets its errors when it is stopped', (t) => {
  const root = makeApp(t, {
    'test/leaves.test.js': `
const test = require('node:test');
test('fails with a timer left', () => {
  setInterval(() => {}, 1000);
  throw new Error('gave up');
});
`,
  });
  const { code, out } = runApp(root, ['test/leaves.test.js'], { SHOWTRAK_TEST_LINGER_MS: '1000' });
  assert.equal(code, 1, out);
  assert.match(out, /^✖ fails with a timer left /m);
  // Here the file's output is this spec's pipe: not something the file left open.
  assert.match(
    out,
    /^✖ test\/leaves\.test\.js \(\d+ms\): kept running .* \(left open: Timeout\)$/m
  );
  // The file never printed its own list of failed tests: the run does it.
  assert.match(out, /test at test[\\/]leaves\.test\.js:3:1/);
  assert.match(out, /gave up/);
});

test('a file that never gets to the end of a test is stopped at its deadline', (t) => {
  const root = makeApp(t, {
    'test/good.test.js': PASSING,
    'test/spins.test.js': `
const test = require('node:test');
test('passes at once', () => {});
// No timer inside the process can end this: only the script that started it.
test('never gives way', () => { for (;;) {} });
`,
  });
  const Started = Date.now();
  const { code, out } = runApp(root, [], { SHOWTRAK_TEST_FILE_DEADLINE_MS: '2000' });
  assert.equal(code, 1, out);
  assert.ok(Date.now() - Started < 60_000, 'the run ended at the deadline, not much later');
  assert.match(out, /^✖ test\/spins\.test\.js \(\d+ms\): still running after 2 seconds: stopped$/m);
  assert.match(out, /A test file gets 2 seconds from start to end\./);
  assert.match(out, /^✔ test\/good\.test\.js/m);
  assert.equal(totals(out).fail, 0);
});

test('what a test file does to the process does not reach the record of its results', (t) => {
  const root = makeApp(t, {
    'test/meddles.test.js': `
const test = require('node:test');
const fs = require('node:fs');
// Before any test, and left in place when they have ended, as a careless
// test file would.
process.env = {};
test.mock.timers.enable();
test.mock.method(fs, 'writeSync', () => { throw new Error('writeSync is mocked'); });
test('one', () => {});
test('two, with more in the way', (t) => {
  t.mock.method(fs, 'openSync', () => { throw new Error('openSync is mocked'); });
});
test('three, which fails', () => { throw new Error('and its error is recorded'); });
// Kept open by a process of its own, so that the file has to be stopped.
require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
`,
    'test/other.test.js': PASSING,
  });
  const { code, out } = runApp(root, [], { SHOWTRAK_TEST_LINGER_MS: '1000' });
  assert.equal(code, 1, out);
  assert.match(out, /^✖ test\/meddles\.test\.js \(\d+ms\): kept running .*left open: .*\)$/m);
  assert.match(out.slice(out.indexOf('test files failed:')), /and its error is recorded/);
  assert.deepEqual(
    [totals(out).files, totals(out).tests, totals(out).pass, totals(out).fail],
    [2, 5, 4, 1]
  );
});

test('the whole run has a deadline: what is running is stopped, the rest is listed', (t) => {
  const Stuck = `
const test = require('node:test');
test('passes at once', () => {});
setInterval(() => {}, 1000);
`;
  const root = makeApp(t, { 'test/a.test.js': Stuck, 'test/b.test.js': Stuck });
  const { code, out } = runApp(root, ['--test-concurrency=1'], {
    SHOWTRAK_TEST_DEADLINE_MS: '2000',
    SHOWTRAK_TEST_FILE_DEADLINE_MS: '0',
    SHOWTRAK_TEST_LINGER_MS: '0',
  });
  assert.equal(code, 1, out);
  assert.match(out, /^✖ test\/a\.test\.js \(\d+ms\): still running when the run was stopped$/m);
  assert.match(out, /^Not started \(1\):\n {2}test\/b\.test\.js$/m);
  assert.match(out, /The test run had not finished after 2 seconds and was stopped\./);
  assert.equal(totals(out).files, 2);
});

test('files run side by side, as many as --test-concurrency says', (t) => {
  const Files = Object.fromEntries(
    ['a', 'b', 'c', 'd', 'e', 'f'].map((N) => [`test/${N}.test.js`, TIMED])
  );
  const root = makeApp(t, Files);
  const Two = runApp(root, ['--test-concurrency=2'], { SPEC_MS: '500' });
  assert.equal(Two.code, 0, Two.out);
  assert.equal(mostAtOnce(notes(root)), 2);

  fs.rmSync(path.join(root, 'spec.log'));
  const One = runApp(root, ['--test-concurrency=1'], { SPEC_MS: '50' });
  assert.equal(One.code, 0, One.out);
  assert.equal(mostAtOnce(notes(root)), 1);
});

test('first files start first, apart files never overlap, alone files run last', (t) => {
  const Names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const root = makeApp(t, Object.fromEntries(Names.map((N) => [`test/${N}.test.js`, TIMED])), {
    first: ['test/f.test.js'],
    apart: [['test/a.test.js', 'test/b.test.js', 'test/c.test.js']],
    alone: ['test/d.test.js'],
    concurrency: 6,
  });
  const { code, out } = runApp(root);
  assert.equal(code, 0, out);
  const Seen = notes(root);
  const At = (N) => Seen[`${N}.test.js`];

  // With six lanes and nothing in the way, f and e start with the first of the group.
  assert.ok(At('f').start < At('e').end && At('e').start < At('f').end, 'f and e ran together');
  for (const [X, Y] of [
    ['a', 'b'],
    ['a', 'c'],
    ['b', 'c'],
  ]) {
    assert.ok(
      At(X).end <= At(Y).start || At(Y).end <= At(X).start,
      `${X} and ${Y} are apart: ${JSON.stringify([At(X), At(Y)])}`
    );
  }
  for (const N of ['a', 'b', 'c', 'e', 'f']) {
    assert.ok(At(N).end <= At('d').start, `d ran after ${N} had ended`);
  }
  // f is first in the output too: it was the first to start, and none takes longer.
  assert.ok(out.indexOf('▶ test/f.test.js') >= 0);
});

test('a file the settings name must exist, so a rename cannot undo an apart group', (t) => {
  const root = makeApp(
    t,
    { 'test/a.test.js': PASSING },
    { apart: [['test/a.test.js', 'test/gone.test.js']] }
  );
  const { code, out } = runApp(root);
  assert.equal(code, 1, out);
  assert.match(out, /names test files that do not exist: test\/gone\.test\.js/);
});

test('one named file prints as it runs; options reach node; a pattern picks files', (t) => {
  const root = makeApp(t, {
    'test/a.test.js': PASSING,
    'test/b.test.js': PASSING,
    'test/c.test.js': PASSING,
  });
  const Single = runApp(root, ['test/a.test.js', '--test-name-pattern=two']);
  assert.equal(Single.code, 0, Single.out);
  // No block: the file wrote straight to the terminal.
  assert.doesNotMatch(Single.out, /▶ test\/a\.test\.js/);
  assert.match(Single.out, /^✔ two /m);
  assert.doesNotMatch(Single.out, /✔ one /);
  assert.deepEqual([totals(Single.out).files, totals(Single.out).tests], [1, 1]);

  const Some = runApp(root, ['test/[bc].test.js']);
  assert.equal(Some.code, 0, Some.out);
  assert.deepEqual([totals(Some.out).files, totals(Some.out).tests], [2, 4]);

  const Shard = runApp(root, ['--test-shard=1/2']);
  assert.equal(Shard.code, 0, Shard.out);
  assert.match(Shard.out, /▶ test\/a\.test\.js/);
  assert.match(Shard.out, /▶ test\/c\.test\.js/);
  assert.equal(totals(Shard.out).files, 2);

  const None = runApp(root, ['test/nope.test.js']);
  assert.equal(None.code, 1);
  assert.match(None.out, /No test file matches 'test\/nope\.test\.js'/);
});

test('another reporter can be chosen; the totals and the exit code do not depend on it', (t) => {
  const root = makeApp(t, {
    'test/good.test.js': PASSING,
    'test/bad.test.js': `
const test = require('node:test');
test('fails', () => { throw new Error('no'); });
`,
  });
  const { code, out } = runApp(root, ['--test-reporter=dot']);
  assert.equal(code, 1, out);
  assert.match(out, /^✖ test\/bad\.test\.js \(\d+ms\): 1 of 1 tests failed$/m);
  assert.deepEqual([totals(out).tests, totals(out).pass, totals(out).fail], [3, 2, 1]);
});

test('an interrupted run stops its test files and says so', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows has no signal to send: Ctrl-C reaches every process of the console itself');
    return;
  }
  const root = makeApp(t, {
    'test/stuck.test.js': `
const test = require('node:test');
const fs = require('node:fs');
test('passes at once', () => {});
setInterval(() => {}, 1000);
fs.writeFileSync(process.env.SPEC_LOG, String(process.pid));
`,
    'test/other.test.js': PASSING,
  });
  const Log = path.join(root, 'spec.log');
  const Runner = spawn(process.execPath, ['scripts/run.js', '--test-concurrency=1'], {
    cwd: root,
    env: { ...process.env, SPEC_LOG: Log },
  });
  let Out = '';
  Runner.stdout.on('data', (Chunk) => (Out += Chunk));
  Runner.stderr.on('data', (Chunk) => (Out += Chunk));
  const Ended = new Promise((Done) => Runner.on('close', Done));
  // other.test.js runs first and ends; stuck.test.js then says it is running.
  const Until = Date.now() + 30_000;
  while (!fs.existsSync(Log) && Date.now() < Until)
    await new Promise((Done) => setTimeout(Done, 50));
  assert.ok(fs.existsSync(Log), `the stuck file started\n${Out}`);
  const Pid = Number(fs.readFileSync(Log, 'utf8'));
  Runner.kill('SIGINT');
  assert.equal(await Ended, 1, Out);
  assert.match(Out, /^✖ test\/stuck\.test\.js \(\d+ms\): interrupted$/m);
  assert.match(Out, /The test run was interrupted\./);
  assert.equal(await gone(Pid), true, 'the test file was stopped');
});
