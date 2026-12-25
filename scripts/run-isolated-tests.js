// `npm test`: run an app's suite with no ShowTrak application data, several
// test files at a time (ShowTrak Server and ShowTrak Timers).
//
// The app's scripts/run-isolated-tests.js:
//   require('../shared/scripts/run-isolated-tests').main();
// or, with the app's own settings (all optional, see main() below):
//   require('../shared/scripts/run-isolated-tests').main({
//     first: ['test/the-slowest.test.js'],
//     apart: [['test/binds-port-6454.test.js', 'test/binds-it-too.test.js']],
//     alone: ['test/needs-a-quiet-machine.test.js'],
//   });
//
// What it guarantees, and why it does not simply call `node --test`:
//
// 1. An empty home and an empty temp folder for every test file. The apps'
//    managers open their sqlite database on first use (several of the Server's
//    when their module is first loaded). Run against a developer's real
//    app-data directory, a test that forgot to stub or inject such a manager
//    passes in milliseconds against (and migrates) the real working database.
//    CI has no such database, and the same test hangs or sees something else,
//    which is how a green local run has more than once shipped a red pipeline.
//    So HOME (and the Windows/XDG equivalents) point at an empty directory.
//    Each test file gets a directory of its own, so two files running at the
//    same moment never share an app database, and nothing one file leaves
//    behind can change what another sees. The temp folder is the file's own
//    for the same reason, and because it is deleted when the file has ended:
//    what tests leave in the system's temp folder otherwise stays there, run
//    after run (the Server's suite left about 180 folders and 139 MB on every
//    run, measured on Linux and on a Mac; on a machine whose /tmp is held in
//    memory with a quota that filled it up in a day, and from then on every
//    run failed).
//
// 2. No result is lost without the run failing. The suite used to run under
//    `node --test --test-force-exit`. With that flag node ends a test file's
//    process the moment its last test is done, without waiting for the results
//    still queued on the pipe to the runner, and whatever had not been read by
//    then was dropped: the run stayed green and reported fewer tests (measured
//    on a quiet Linux machine with node 24.18 and 24.24: each of five full runs
//    of the Server's suite was green and 5 to 29 tests short of the 4632 it had
//    run). Here a file's output and results go to files, which a process writes
//    before it carries on, not to a pipe; node is no longer told to force the
//    exit; and a file counts only once scripts/lib/results-recorder.js has seen
//    every one of its results. A file that ends without that (a test that calls
//    process.exit(), a crash) fails the run by name. The error of a failed test
//    is written down the moment the test fails, so it is shown however the file
//    ends.
//
// 3. A stuck file is named and stopped. The flag was there because a process
//    lives for as long as anything it started is still open (a timer, a socket,
//    a child process), even after its last test has passed, and node waits for
//    it without limit: `--test-timeout` only covers a test that is running.
//    That is also what a failed test usually leaves behind, because the lines
//    that would have closed things come after the one that threw. Three limits,
//    each in milliseconds, 0 for none (a session in a debugger):
//      SHOWTRAK_TEST_LINGER_MS         30 seconds: how long a file's process
//                                      may stay once all of its tests have
//                                      reported. It is then stopped, and the
//                                      run says what it had left open.
//      SHOWTRAK_TEST_FILE_DEADLINE_MS  5 minutes: a file from start to end,
//                                      for one that is stuck in a way no timer
//                                      inside it can notice (a loop that never
//                                      gives way, a hang before its tests).
//      SHOWTRAK_TEST_DEADLINE_MS       15 minutes: the whole run.
//    A file stopped at a limit is named and stopped with everything it
//    started, and the run fails.
//
// 4. Speed. Test files run side by side, as many as the machine has cores
//    unless --test-concurrency=<n> says otherwise, each in its own process as
//    under `node --test`. The files listed as `first` are started first: a run
//    cannot be shorter than its longest file, so that one must not start last.
//
// 5. Files that cannot run side by side are kept apart, not weakened. The
//    files of one `apart` group never run at the same moment as each other
//    (they listen on the same fixed port, say) but do run alongside the rest.
//    The files listed as `alone` run one at a time after all the others, with
//    nothing else running: for a test that cannot share the machine at all (a
//    timing measured under load).
//
// Arguments: test files or glob patterns replace the app's suite
// (`npm test -- test/db.test.js`); a single file prints as it runs instead of
// when it has finished. Everything that starts with a dash goes to node for
// every test file (`--test-name-pattern=...`, `--test-only`, `--test-timeout=...`,
// `--test-reporter=...`), except --test-concurrency and --test-shard, which
// this script acts on itself. Give an option its value with `=`: only the
// options in VALUE_OPTIONS are understood as `--option value`, anything else
// in that form has its value read as a file.
//
// Not named test-*.js, and neither are the files in scripts/lib: that matches
// node --test's default file pattern, so a bare `node --test` in an app would
// run them as test files.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { styleText } = require('node:util');

// Per test. Generous for slow Windows runners (the Server's MX-8A suite waits
// out the unit's 1 s connection release between sessions); a hung test still
// fails, under its own name.
const TEST_TIMEOUT_MS = 60_000;
// The Server has files whose process stays for 4 to 6 seconds after their last
// test, on timers of the code under test that end by themselves.
const DEFAULT_LINGER_MS = 30_000;
// How often the files that are running are checked for having lingered.
const LINGER_CHECK_MS = 250;
// The slowest file of either app takes about 35 seconds on its own.
const DEFAULT_FILE_DEADLINE_MS = 5 * 60_000;
// The Server's suite takes about a minute; the CI jobs allow 25.
const DEFAULT_RUN_DEADLINE_MS = 15 * 60_000;
const DEFAULT_SUITE = ['test/**/*.test.js'];
// How much of a failed file's output is repeated at the end of the run when the
// file's own list of failed tests is not there to repeat (it crashed, it was
// stopped, or the caller chose another reporter).
const TAIL_LINES = 40;

// A reporter is named to node as a URL: on Windows a path with a drive letter
// would be read as a URL with the scheme "c:".
const OUTPUT_REPORTER = pathToFileURL(path.join(__dirname, 'lib', 'file-reporter.js')).href;
const RESULTS_RECORDER = path.join(__dirname, 'lib', 'results-recorder.js');

// The options that may be given as `--option value`. Every other option needs `=`.
const VALUE_OPTIONS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-timeout',
  '--test-concurrency',
  '--test-shard',
  '--require',
  '-r',
  '--import',
  '--env-file',
]);

/** The environment a test file runs in: this one, with every home folder in `sandbox`. */
function isolatedEnv(sandbox, env = process.env) {
  return {
    ...env,
    HOME: sandbox,
    USERPROFILE: sandbox,
    APPDATA: path.join(sandbox, 'AppData', 'Roaming'),
    XDG_DATA_HOME: path.join(sandbox, '.local', 'share'),
  };
}

/**
 * isolatedEnv, plus the file's own temp folder when `temp` names one, plus
 * what scripts/lib/results-recorder.js needs: where to write the file's
 * results, and how long its process may stay after its last test. Without
 * node's marks of a process started by `node --test`: when this script is
 * itself run by a test (the kit's own specs do), a test file that inherited
 * them would report to a runner that is not there, in a format only it reads.
 */
function fileEnv(sandbox, { resultsPath, temp, lingerMs = 0, colour = false }, env = process.env) {
  const rest = { ...env };
  delete rest.NODE_TEST_CONTEXT;
  delete rest.NODE_TEST_WORKER_ID;
  return {
    ...isolatedEnv(sandbox, rest),
    // os.tmpdir() reads TMPDIR, and on Windows TEMP and then TMP.
    ...(temp ? { TMPDIR: temp, TEMP: temp, TMP: temp } : {}),
    SHOWTRAK_TEST_RESULTS: resultsPath,
    SHOWTRAK_TEST_LINGER_MS: String(lingerMs),
    ...(colour && rest.FORCE_COLOR === undefined ? { FORCE_COLOR: '1' } : {}),
  };
}

/** A whole number of at least `min` from `text`, or null. */
function wholeNumber(text, min) {
  const parsed = Number(text);
  return Number.isInteger(parsed) && parsed >= min ? parsed : null;
}

/**
 * Split the arguments into the test files or patterns named, the options that
 * go to node for every test file, and the two this script acts on:
 * { patterns, nodeArgs, concurrency, shard, problem }. `problem` is a message
 * when an option this script acts on has a value it cannot use.
 */
function parseArgs(args) {
  const parsed = { patterns: [], nodeArgs: [], concurrency: null, shard: null, problem: null };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) {
      parsed.patterns.push(arg);
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg : arg.slice(0, equals);
    // `--option value`: the value is the next argument.
    const spaced = equals === -1 && VALUE_OPTIONS.has(arg) && i + 1 < args.length;
    const value = equals === -1 ? (spaced ? args[i + 1] : null) : arg.slice(equals + 1);
    if (spaced) i++;

    if (name === '--test-concurrency') {
      parsed.concurrency = wholeNumber(value, 1);
      if (parsed.concurrency === null) {
        parsed.problem = `--test-concurrency needs a number of 1 or more, not "${value}"`;
      }
    } else if (name === '--test-shard') {
      const [index, total] = String(value).split('/');
      const shard = { index: wholeNumber(index, 1), total: wholeNumber(total, 1) };
      if (shard.index === null || shard.total === null || shard.index > shard.total) {
        parsed.problem = `--test-shard needs <index>/<total>, as in 1/3, not "${value}"`;
      } else {
        parsed.shard = shard;
      }
    } else {
      parsed.nodeArgs.push(value === null ? arg : `${name}=${value}`);
    }
  }
  return parsed;
}

/** A path the way it is printed and compared: relative to `cwd`, with forward slashes. */
function suitePath(file, cwd) {
  return path.relative(cwd, path.resolve(cwd, file)).split(path.sep).join('/');
}

/**
 * The test files `patterns` name under `cwd`, sorted, each once. A pattern is a
 * file, a folder (every *.test.js under it) or a glob. `missing` lists the
 * patterns that matched nothing.
 */
function listFiles(patterns, cwd) {
  const found = new Set();
  const missing = [];
  for (const pattern of patterns) {
    const full = path.resolve(cwd, pattern);
    let matches;
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
      matches = fs.globSync('**/*.test.js', { cwd: full }).map((file) => path.join(full, file));
    } else if (fs.existsSync(full)) {
      matches = [full];
    } else {
      // A pattern is written with forward slashes on every platform.
      matches = fs
        .globSync(pattern.split(path.sep).join('/'), { cwd })
        .map((file) => path.resolve(cwd, file))
        .filter((file) => fs.statSync(file).isFile());
    }
    if (matches.length === 0) missing.push(pattern);
    for (const file of matches) found.add(suitePath(file, cwd));
  }
  return { files: [...found].sort(), missing };
}

/** Those of `files` that are not on disk under `cwd`. */
function missingFiles(files, cwd) {
  return files.filter((file) => !fs.existsSync(path.resolve(cwd, file)));
}

/** The files of shard `index` of `total`, chosen the way `node --test-shard` chooses them. */
function shardOf(files, shard) {
  if (!shard) return files;
  return files.filter((_, position) => position % shard.total === shard.index - 1);
}

/**
 * The order of the run: { together, alone, groupOf }. `together` run side by
 * side, those named in `first` at the front in the order given; `alone` run
 * one at a time afterwards. `groupOf` maps a file to its `apart` group, if it
 * is in one: two files of a group never run at the same moment. A name that is
 * not in `files` is ignored: the caller may have asked for part of the suite.
 */
function planRun(files, { first = [], apart = [], alone = [] } = {}) {
  const last = new Set(alone);
  const early = first.filter((file) => files.includes(file) && !last.has(file));
  const front = new Set(early);
  const groupOf = new Map();
  apart.forEach((group, index) => {
    for (const file of group) if (files.includes(file) && !last.has(file)) groupOf.set(file, index);
  });
  return {
    together: [...early, ...files.filter((file) => !front.has(file) && !last.has(file))],
    alone: files.filter((file) => last.has(file)),
    groupOf,
  };
}

function hasOption(nodeArgs, name) {
  return nodeArgs.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

/**
 * What node is started with for one test file, before the file's name: the
 * recorder of its results, the time limit per test, the caller's options, and
 * how the file's tests are printed (the caller's reporter if one was chosen).
 */
function fileArgs(nodeArgs) {
  const count = (name) => nodeArgs.filter((arg) => arg.startsWith(`${name}=`)).length;
  const reporters = count('--test-reporter');
  const destinations = count('--test-reporter-destination');
  return [
    // Loaded before the test file, so that nothing the file does to the
    // process (a replaced process.env, faked timers) reaches the recorder.
    `--require=${RESULTS_RECORDER}`,
    ...(hasOption(nodeArgs, '--test-timeout') ? [] : [`--test-timeout=${TEST_TIMEOUT_MS}`]),
    ...nodeArgs,
    ...(reporters === 0
      ? [`--test-reporter=${OUTPUT_REPORTER}`, '--test-reporter-destination=stdout']
      : // With more than one reporter node wants a destination for each, and
        // the recorder below is always one more.
        Array.from(
          { length: Math.max(0, reporters - destinations) },
          () => '--test-reporter-destination=stdout'
        )),
    `--test-reporter=${pathToFileURL(RESULTS_RECORDER).href}`,
    '--test-reporter-destination=stdout',
  ];
}

/** A time limit in milliseconds from an environment variable; 0 for none. */
function deadlineMs(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** "5 minutes", or seconds for the short limits the specs of this script use. */
function duration(ms) {
  const [count, unit] =
    ms >= 60_000 ? [Math.round(ms / 6000) / 10, 'minute'] : [Math.round(ms / 1000), 'second'];
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** What is known of a test file that wrote no results. */
function noResults() {
  return {
    counts: null,
    seen: { tests: 0, suites: 0, passed: 0, failed: 0, cancelled: 0, skipped: 0, todo: 0 },
    complete: false,
    failures: [],
    lingering: null,
  };
}

/**
 * What a test file's reporters wrote (scripts/lib/results-recorder.js):
 * { counts, seen, complete, failures, lingering }.
 *
 *   counts     node's own totals for the file, null if it never got that far
 *   seen       the same totals, added up from the results reported one by one
 *   complete   true once every result was seen
 *   failures   the failed tests, each as text: where it is, its name, its error
 *   lingering  { afterMs, open, busyMs } when the file's process was still
 *              there that long after its last test: `open` is what node says
 *              kept it, `busyMs` the processor time it used meanwhile; else null
 */
function readResults(resultsPath) {
  const results = noResults();
  let text;
  try {
    text = fs.readFileSync(resultsPath, 'utf8');
  } catch {
    return results;
  }
  for (const line of text.split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // An empty line, or one cut short when the process was stopped.
      continue;
    }
    if (entry.type === 'test' && Object.hasOwn(results.seen, entry.as)) {
      results.seen[entry.as]++;
      if (entry.as !== 'suites') results.seen.tests++;
    } else if (entry.type === 'failure') results.failures.push(String(entry.text));
    else if (entry.type === 'lingering') {
      results.lingering = {
        afterMs: Number(entry.afterMs),
        open: [].concat(entry.open ?? []),
        busyMs: Number(entry.busyMs) || 0,
      };
    } else if (entry.type === 'summary') results.counts = entry.counts;
    else if (entry.type === 'end') results.complete = true;
  }
  // An end mark without totals would be a node that has no test:summary
  // event (before 22.12), which the apps do not support: nothing to count.
  results.complete = results.complete && results.counts !== null;
  return results;
}

/** "Timeout x3, TCPServerWrap": what node says is keeping a process open, counted. */
function openList(open) {
  const counts = new Map();
  for (const name of open) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => (count > 1 ? `${name} x${count}` : name)).join(', ');
}

/**
 * Why the outcome of a test file fails the run, or null when it passed.
 * `outcome` is { code, signal, stopped, error } and what readResults gives.
 */
function failureOf(outcome, limits) {
  if (outcome.stopped === 'file-deadline') {
    return `still running after ${duration(limits.fileDeadlineMs)}: stopped`;
  }
  if (outcome.stopped === 'run-deadline') return 'still running when the run was stopped';
  if (outcome.stopped === 'interrupted') return 'interrupted';
  if (outcome.stopped === 'not-started') return 'not started';
  if (outcome.error) return `could not be started: ${outcome.error}`;
  if (outcome.lingering) {
    const { afterMs, busyMs } = outcome.lingering;
    const open = openList(outcome.lingering.open);
    // Nothing node can name: say whether the process was at work or waiting.
    const unnamed =
      busyMs >= afterMs / 2
        ? 'nothing left open that node can name, and its process was busy all that time'
        : 'nothing left open that node can name';
    return (
      `kept running for more than ${duration(afterMs)} after its last test` +
      ` (${open ? `left open: ${open}` : unnamed})`
    );
  }
  if (outcome.signal) return `ended by ${outcome.signal}`;
  if (!outcome.complete) {
    return outcome.code === 0
      ? 'ended before all of its results were reported'
      : `exit code ${outcome.code} before all of its results were reported`;
  }
  if (outcome.counts.failed > 0 || outcome.counts.cancelled > 0) {
    const failed = outcome.counts.failed + outcome.counts.cancelled;
    return `${failed} of ${outcome.counts.tests} tests failed`;
  }
  if (outcome.code !== 0) return `exit code ${outcome.code}`;
  return null;
}

/** `text` with every line that has something on it moved two spaces in. */
function indent(text) {
  return text.replace(/^(?=.)/gm, '  ');
}

/** The last `count` lines of `text`. */
function tail(text, count) {
  const lines = text.replace(/\n+$/, '').split('\n');
  return lines.length <= count
    ? lines.join('\n')
    : [`(the last ${count} of ${lines.length} lines)`, ...lines.slice(-count)].join('\n');
}

/**
 * The totals of a run: node's own totals of every file that reported them, and
 * for a file that never got that far, the results it reported until then.
 */
function totalsOf(outcomes) {
  const totals = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  for (const outcome of outcomes) {
    const counts = outcome.counts ?? outcome.seen;
    if (!counts) continue;
    totals.tests += counts.tests;
    totals.suites += counts.suites;
    totals.pass += counts.passed;
    totals.fail += counts.failed;
    totals.cancelled += counts.cancelled;
    totals.skipped += counts.skipped;
    totals.todo += counts.todo;
  }
  return totals;
}

/** Stop a test file's process and everything it started. */
function stopTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    return;
  }
  try {
    // The file was started as the leader of a process group of its own.
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

/** Delete a folder of this run. A folder that will not go is not worth failing a run for. */
function removeFolder(folder) {
  try {
    // Retries: on Windows a just-exited process can hold a file handle briefly.
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    console.error(`Could not remove ${folder}: ${err.message}`);
  }
}

/**
 * What the end of a run says about the files that failed: each with its
 * reason and its failed tests with their errors, and for a file that did not
 * get as far as reporting them, the last lines it printed. Then what the
 * reasons mean. `failed` are outcomes with their `failure`; `run` is
 * { total, live, stopping, limits, paint }.
 */
function failedReport(failed, { total, live, stopping, limits, paint }) {
  const notStarted = failed.filter((outcome) => outcome.stopped === 'not-started');
  const shown = failed.filter((outcome) => outcome.stopped !== 'not-started');
  const lines = [];
  // A file that printed as it ran has shown its reason already.
  if (!live) lines.push('', paint('red', `✖ ${failed.length} of ${total} test files failed:`));
  for (const outcome of shown) {
    if (!live) lines.push('', paint('red', `✖ ${outcome.file}: ${outcome.failure}`));
    // Printed as it ran and complete: its own list of failed tests is on screen.
    const detail = live && outcome.complete ? [] : [...outcome.failures];
    // How its output ended, when that is all there is to go by (a crash, a
    // deadline). Not for a file that lingered: its tests are all above.
    const cutShort = !outcome.complete && !outcome.lingering;
    if (!live && (cutShort || detail.length === 0)) detail.push(tail(outcome.output, TAIL_LINES));
    const text = detail.map((part) => part.replace(/^\n+|\n+$/g, '')).filter(Boolean);
    if (text.length > 0) lines.push(...(live ? [''] : []), indent(text.join('\n\n')));
  }
  if (notStarted.length > 0) {
    lines.push('', `Not started (${notStarted.length}):`);
    lines.push(...notStarted.map((outcome) => `  ${outcome.file}`));
  }

  // What the reasons above mean, a paragraph each.
  const notes = [];
  if (stopping === 'run-deadline') {
    notes.push([
      `The test run had not finished after ${duration(limits.runDeadlineMs)} and was stopped.`,
    ]);
  }
  if (stopping === 'interrupted') notes.push(['The test run was interrupted.']);
  if (shown.some((outcome) => outcome.lingering)) {
    notes.push([
      'A file that kept running had reported all of its tests, and its process did',
      'not end: something it started was still open (a Timeout is a timer; the names',
      'ending in Wrap are sockets, servers, pipes and child processes). Close it in',
      'the test, in a way that also happens when the test fails.',
    ]);
  }
  if (shown.some((outcome) => outcome.lingering && outcome.lingering.open.length === 0)) {
    notes.push([
      'Where node can name nothing, a process that was busy all that time is running',
      'a loop that never ends. On Windows a file watcher (fs.watch) does that once',
      'the folder it watches has been deleted, even a watcher that was unref()ed:',
      'close the watcher before the folder goes.',
    ]);
  }
  if (shown.some((outcome) => outcome.stopped === 'file-deadline')) {
    notes.push([`A test file gets ${duration(limits.fileDeadlineMs)} from start to end.`]);
  }
  if (shown.some((outcome) => /results were reported/.test(outcome.failure))) {
    notes.push([
      'A file that ends before all of its results were reported was ended from',
      'inside (a test or the code under test called process.exit(), or the process',
      'crashed), or has no tests in it.',
    ]);
  }
  // A file that lingered did report every test: only node's own totals are missing.
  if (shown.some((outcome) => !outcome.complete && !outcome.lingering)) {
    notes.push([
      'Of a file that did not get to the end, the totals below hold the results it',
      'had reported until then.',
    ]);
  }
  for (const note of notes) lines.push('', ...note);
  return lines.join('\n');
}

/**
 * Run the test files of `plan` and resolve with the exit code of the run.
 * `settings` is { cwd, nodeArgs, concurrency, lingerMs, fileDeadlineMs,
 * runDeadlineMs, live, write }: `live` lets the one file print as it runs,
 * `write` receives everything this script prints.
 */
function runSuite(plan, settings) {
  const { cwd, concurrency, lingerMs, fileDeadlineMs, runDeadlineMs, live, write } = settings;
  const colour = process.stdout.isTTY === true && process.stdout.hasColors?.() === true;
  const paint = (format, text) => (colour ? styleText(format, text) : text);
  const args = fileArgs(settings.nodeArgs);
  const runFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'showtrak-isolated-'));
  const startedMs = Date.now();
  const total = plan.together.length + plan.alone.length;
  const queue = [...plan.together];
  const queueAlone = [...plan.alone];
  const running = new Map();
  // The `apart` groups that have a file running now.
  const busy = new Set();
  const outcomes = [];
  // Set once the run is being stopped: 'run-deadline' or 'interrupted'.
  let stopping = null;
  let finished = false;
  let serial = 0;

  return new Promise((resolve) => {
    function report(outcome) {
      outcomes.push(outcome);
      const failure = failureOf(outcome, settings);
      const took = `(${outcome.ms}ms)`;
      const lines = [];
      if (!live) {
        lines.push(`${paint('blue', '▶')} ${outcome.file}`);
        if (outcome.output.trim()) lines.push(indent(outcome.output.replace(/\n+$/, '')));
      }
      lines.push(
        failure
          ? paint('red', `✖ ${outcome.file} ${took}: ${failure}`)
          : `${paint('green', '✔')} ${outcome.file} ${paint('gray', took)}`
      );
      write(`${lines.join('\n')}\n`);
    }

    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(runTimer);
      clearInterval(lingerCheck);
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
        process.removeListener(signal, onSignal);
      process.removeListener('exit', stopEverything);
      removeFolder(runFolder);

      const failed = outcomes
        .map((outcome) => ({ ...outcome, failure: failureOf(outcome, settings) }))
        .filter((outcome) => outcome.failure);
      if (failed.length > 0) {
        const text = failedReport(failed, { total, live, stopping, limits: settings, paint });
        if (text) write(`${text}\n`);
      }
      const summary = [
        `files ${total}`,
        ...Object.entries(totalsOf(outcomes)).map(([name, value]) => `${name} ${value}`),
        `duration_ms ${Date.now() - startedMs}`,
      ];
      write(`${summary.map((line) => paint('blue', `ℹ ${line}`)).join('\n')}\n`);
      resolve(failed.length > 0 || stopping ? 1 : 0);
    }

    function next() {
      if (stopping) {
        // Nothing more is started; what is waiting is listed at the end as not run.
        for (const file of [...queue.splice(0), ...queueAlone.splice(0)]) {
          outcomes.push({ file, ms: 0, stopped: 'not-started', output: '', ...noResults() });
        }
      }
      while (running.size < concurrency) {
        // The first file waiting whose group, if it has one, has nothing running.
        const at = queue.findIndex((file) => !busy.has(plan.groupOf.get(file)));
        if (at === -1) break;
        start(queue.splice(at, 1)[0]);
      }
      // The files that run alone: once nothing else is running or waiting.
      if (queue.length === 0 && running.size === 0 && queueAlone.length > 0) {
        start(queueAlone.shift());
      }
      if (queue.length === 0 && queueAlone.length === 0 && running.size === 0) finish();
    }

    function start(file) {
      const id = ++serial;
      // Everything of this file in one folder: its home, its temp folder, what
      // it printed and what it reported.
      const folder = path.join(runFolder, String(id));
      const sandbox = path.join(folder, 'home');
      const temp = path.join(folder, 'tmp');
      const outputPath = path.join(folder, 'output.txt');
      const resultsPath = path.join(folder, 'results.jsonl');
      fs.mkdirSync(sandbox, { recursive: true });
      fs.mkdirSync(temp);
      const began = Date.now();
      const entry = { file, resultsPath, stopped: null, error: null, child: null, timer: null };
      const group = plan.groupOf.get(file);
      running.set(id, entry);
      if (group !== undefined) busy.add(group);

      function ended(code, signal) {
        if (!running.delete(id)) return;
        busy.delete(group);
        clearTimeout(entry.timer);
        let output = '';
        if (!live) {
          try {
            output = fs.readFileSync(outputPath, 'utf8');
          } catch {
            // Nothing was written.
          }
        }
        report({
          file,
          code,
          signal,
          ms: Date.now() - began,
          stopped: entry.stopped,
          error: entry.error,
          output,
          ...readResults(resultsPath),
        });
        removeFolder(folder);
        next();
      }

      // The file's output goes to a file of its own, opened for appending so
      // that what it prints and what it logs as errors stay in the order they
      // were written. A process writes to a file before it carries on, where a
      // pipe is written when there is room: nothing is lost to an exit.
      const output = live ? null : fs.openSync(outputPath, 'a');
      try {
        entry.child = spawn(process.execPath, [...args, file], {
          cwd,
          env: fileEnv(sandbox, { resultsPath, temp, lingerMs, colour }),
          stdio: live ? ['pipe', 'inherit', 'inherit'] : ['pipe', output, output],
          // A process group of its own, so that at a deadline everything the
          // file started can be stopped with it. Windows has taskkill /T for
          // that, and would give a detached process a console window.
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } catch (err) {
        entry.error = err.message;
        // Not from inside next(), which is still handing out files.
        setImmediate(ended, null, null);
        return;
      } finally {
        if (output !== null) fs.closeSync(output);
      }
      entry.child.on('error', (err) => {
        entry.error = err.message;
        ended(null, null);
      });
      entry.child.on('exit', ended);
      if (fileDeadlineMs > 0) {
        entry.timer = setTimeout(() => {
          entry.stopped ??= 'file-deadline';
          stopTree(entry.child);
        }, fileDeadlineMs);
      }
    }

    // A file whose process has stayed too long after its last test says so in
    // its results (scripts/lib/results-recorder.js), with what it has open.
    function stopLingering() {
      for (const entry of running.values()) {
        if (entry.stopped) continue;
        let text;
        try {
          text = fs.readFileSync(entry.resultsPath, 'utf8');
        } catch {
          // Nothing was written yet.
          continue;
        }
        if (!text.includes('"type":"lingering"')) continue;
        entry.stopped = 'lingering';
        stopTree(entry.child);
      }
    }

    function stopEverything(reason) {
      for (const entry of running.values()) {
        entry.stopped ??= typeof reason === 'string' ? reason : 'interrupted';
        stopTree(entry.child);
      }
    }

    function stopRun(reason) {
      if (stopping) return;
      stopping = reason;
      stopEverything(reason);
      next();
    }

    function onSignal() {
      stopRun('interrupted');
    }

    const runTimer =
      runDeadlineMs > 0 ? setTimeout(() => stopRun('run-deadline'), runDeadlineMs) : null;
    const lingerCheck = lingerMs > 0 ? setInterval(stopLingering, LINGER_CHECK_MS) : null;
    // The test files are in process groups of their own (see start), so a
    // Ctrl-C in the terminal reaches only this script: pass it on.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, onSignal);
    // If this script is ended some other way, do not leave test files running.
    process.on('exit', stopEverything);
    next();
  });
}

/**
 * Run the suite in the current folder (the app's root, under npm). Sets
 * process.exitCode: 0 only when every test file ran, reported all of its
 * results and none of them failed.
 *
 *   args         the arguments (see the top of this file)
 *   suite        the glob patterns of the app's suite, used when no file is named
 *   first        files to start first: the longest ones
 *   apart        groups of files; the files of a group never run at the same moment
 *   alone        files to run one at a time after the others, with nothing else running
 *   concurrency  how many files run side by side, unless --test-concurrency is given
 */
async function main({
  args = process.argv.slice(2),
  suite = DEFAULT_SUITE,
  first = [],
  apart = [],
  alone = [],
  concurrency = os.availableParallelism(),
} = {}) {
  const cwd = process.cwd();
  const parsed = parseArgs(args);
  if (parsed.problem) {
    console.error(parsed.problem);
    process.exitCode = 1;
    return;
  }
  // A file the app's settings name must exist. A renamed test file would
  // otherwise drop out of its `apart` group without anyone noticing, and start
  // sharing a port again.
  const unknown = missingFiles([...first, ...apart.flat(), ...alone], cwd);
  if (unknown.length > 0) {
    console.error(
      `The app's scripts/run-isolated-tests.js names test files that do not exist: ${unknown.join(', ')}`
    );
    process.exitCode = 1;
    return;
  }
  const { files, missing } = listFiles(parsed.patterns.length > 0 ? parsed.patterns : suite, cwd);
  if (missing.length > 0 || files.length === 0) {
    console.error(`No test file matches ${missing.map((name) => `'${name}'`).join(', ')}`);
    process.exitCode = 1;
    return;
  }
  const chosen = shardOf(files, parsed.shard);
  const plan = planRun(chosen, {
    first: first.map((file) => suitePath(file, cwd)),
    apart: apart.map((group) => group.map((file) => suitePath(file, cwd))),
    alone: alone.map((file) => suitePath(file, cwd)),
  });
  const { env } = process;
  process.exitCode = await runSuite(plan, {
    cwd,
    nodeArgs: parsed.nodeArgs,
    concurrency: parsed.concurrency ?? Math.max(1, concurrency),
    lingerMs: deadlineMs(env.SHOWTRAK_TEST_LINGER_MS, DEFAULT_LINGER_MS),
    fileDeadlineMs: deadlineMs(env.SHOWTRAK_TEST_FILE_DEADLINE_MS, DEFAULT_FILE_DEADLINE_MS),
    runDeadlineMs: deadlineMs(env.SHOWTRAK_TEST_DEADLINE_MS, DEFAULT_RUN_DEADLINE_MS),
    live: chosen.length === 1,
    write: (text) => process.stdout.write(text),
  });
}

module.exports = {
  main,
  isolatedEnv,
  fileEnv,
  parseArgs,
  listFiles,
  shardOf,
  planRun,
  fileArgs,
  deadlineMs,
  readResults,
  failureOf,
  totalsOf,
  failedReport,
  TEST_TIMEOUT_MS,
};
