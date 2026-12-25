// A node:test reporter that scripts/run-isolated-tests.js adds to the process
// of every test file. It prints nothing. It writes what happens in the file
// into the file named by SHOWTRAK_TEST_RESULTS, one JSON object per line, for
// the runner to read:
//
//   {"type":"test","as":"passed"}                      one per result, as it is reported
//   {"type":"failure","text":"..."}                    a failed test: where it is, its error
//   {"type":"lingering","afterMs":30000,"open":[...],"busyMs":12}  see below
//   {"type":"summary","counts":{...},"success":true}   node's own totals for the file
//   {"type":"end"}                                      every result was seen
//
// The runner treats a file without the "end" line as one that lost results,
// and fails the run. That is the point of this reporter: the totals come from
// what each file is known to have reported in full, never from however much of
// its output happened to arrive.
//
// Every line is written before the next statement runs, so it is there whatever
// happens to the process next (an exit forced by a test, a crash, the runner
// stopping it at a deadline). That is why a failed test is written here with
// its error at once: node's own reporter prints the errors in a list when the
// file has finished, and a file that never finishes would never show them.
//
// "lingering": node reports a file's totals when its process is about to end,
// and a process does not end while anything it started is still open (a timer,
// a socket, a child process). When every test of the file has reported and the
// process is still there SHOWTRAK_TEST_LINGER_MS later, this reporter writes
// what is keeping it open, and the runner stops the file and fails it. Not
// everything that keeps a process is something node can name, so the line also
// says how much processor time the process used meanwhile: one that was busy
// all that time is running a loop that never ends.
//
// The runner also has node load this module before the test file itself
// (--require), and everything it uses is taken from node right then: a test
// file may replace process.env, fake the timers, or mock a function of `fs`,
// and none of that may change what is recorded.
const { openSync, writeSync } = require('node:fs');
const { Socket } = require('node:net');
const { Transform } = require('node:stream');
const { spec } = require('node:test/reporters');
const { setTimeout: startTimer, clearTimeout: stopTimer } = require('node:timers');

const target = process.env.SHOWTRAK_TEST_RESULTS;
const lingerMs = Number(process.env.SHOWTRAK_TEST_LINGER_MS);
const activeResources = process.getActiveResourcesInfo.bind(process);
const cpuUsage = process.cpuUsage.bind(process);
const { stdout, stderr } = process;

// A test that was stopped rather than failed: node counts these as cancelled.
const CANCELLED = new Set(['testTimeoutFailure', 'cancelledByParent', 'testAborted']);

let file = null;
function record(entry) {
  if (!target) return;
  // Opened once and kept open: one write per line.
  file ??= openSync(target, 'a');
  writeSync(file, `${JSON.stringify(entry)}\n`);
}

/** What node counts a reported test as: the name of one of its totals. */
function countedAs({ type, data }) {
  if (data.details?.type === 'suite') return 'suites';
  if (data.skip !== undefined) return 'skipped';
  if (data.todo !== undefined) return 'todo';
  if (type === 'test:pass') return 'passed';
  return CANCELLED.has(data.details?.error?.failureType) ? 'cancelled' : 'failed';
}

/**
 * One failed test the way node's `spec` reporter lists it when a file has
 * finished: where the test is, its name, its error. A reporter of its own is
 * given the one event and ended, and what it closes with is that list. Empty
 * for a test that failed only because a test inside it did.
 */
async function failureText(event) {
  const reporter = spec();
  reporter.setEncoding('utf8');
  reporter.write(event);
  // The line the test is printed with as it finishes: not wanted here.
  reporter.read();
  reporter.end();
  let text = '';
  for await (const part of reporter) text += part;
  // Without the heading of the list ("failing tests:"), when it has one.
  const lines = text.split('\n');
  const heading = lines.findIndex((line) => line.includes('failing tests:'));
  return lines
    .slice(heading + 1)
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
}

/**
 * What is keeping the process open, as node names it ("Timeout",
 * "TCPServerWrap", ...). Without the process's own two output streams: node
 * lists those as well when they are a terminal or a pipe (they are files when
 * the runner collects a file's output, and a file is not listed), and they are
 * not something the test file left open.
 */
function leftOpen() {
  const open = activeResources();
  for (const stream of [stdout, stderr]) {
    const name = stream.isTTY ? 'TTYWrap' : stream instanceof Socket ? 'PipeWrap' : null;
    const at = open.indexOf(name);
    if (at !== -1) open.splice(at, 1);
  }
  return open;
}

// Tests at the top level of the file that node has taken on, and how many of
// them have reported. Equal means that nothing is running or waiting: the
// moment `--test-force-exit` would end the process.
let enqueued = 0;
let reported = 0;
let lingerTimer = null;

function watchForLingering() {
  stopTimer(lingerTimer);
  if (!(lingerMs > 0)) return;
  const before = cpuUsage();
  lingerTimer = startTimer(() => {
    const used = cpuUsage(before);
    record({
      type: 'lingering',
      afterMs: lingerMs,
      open: leftOpen(),
      busyMs: Math.round((used.user + used.system) / 1000),
    });
  }, lingerMs);
  // Not one of the things that keep the process open.
  lingerTimer.unref();
}

async function onEvent(event) {
  const { type, data } = event;
  if (type === 'test:enqueue' && data.nesting === 0) {
    enqueued++;
    stopTimer(lingerTimer);
  } else if (type === 'test:pass' || type === 'test:fail') {
    // A failure node reports for the file itself (a hook) has no type.
    if (data.details?.type) record({ type: 'test', as: countedAs(event) });
    if (type === 'test:fail') {
      const text = await failureText(event);
      if (text) record({ type: 'failure', text });
    }
    if (data.nesting === 0 && ++reported >= enqueued) watchForLingering();
  } else if (type === 'test:summary') {
    stopTimer(lingerTimer);
    record({ type: 'summary', counts: data.counts, success: data.success });
  }
}

// A stream of its own for every process that loads this module: node loads a
// reporter once, in the process of the test file it reports on.
module.exports = new Transform({
  writableObjectMode: true,
  transform(event, _encoding, callback) {
    // Recording must never be what breaks a test file: a line that could not
    // be written is a line the runner will miss, and it fails the file for it.
    onEvent(event).then(
      () => callback(),
      () => callback()
    );
  },
  // The last event has been through transform(): nothing was lost on the way.
  flush(callback) {
    stopTimer(lingerTimer);
    try {
      record({ type: 'end' });
    } catch {
      // As above.
    }
    callback();
  },
});

module.exports.countedAs = countedAs;
