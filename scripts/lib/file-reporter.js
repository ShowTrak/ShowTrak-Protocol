// The node:test reporter scripts/run-isolated-tests.js gives the process of
// every test file, unless the caller chose a reporter: node's own `spec`
// reporter without the eight totals a file ends with ("tests 12", "pass 12",
// ...). A run prints several hundred files one after another, and one set of
// totals for all of them, which the runner adds up from what
// scripts/lib/results-recorder.js wrote.
const { spec } = require('node:test/reporters');

const TOTALS = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) \d/;

/** True for one of the totals node reports when a file has run. */
function isTotalsLine(event) {
  return (
    event.type === 'test:diagnostic' &&
    event.data.nesting === 0 &&
    TOTALS.test(String(event.data.message))
  );
}

module.exports = async function* fileReporter(source) {
  const reporter = spec();
  reporter.setEncoding('utf8');
  for await (const event of source) {
    if (isTotalsLine(event)) continue;
    reporter.write(event);
    // What `spec` made of the event is printed now, not when the file has finished.
    for (let text = reporter.read(); text !== null; text = reporter.read()) yield text;
  }
  reporter.end();
  // Its closing list of the failed tests, each with its error.
  for await (const text of reporter) yield text;
};

module.exports.isTotalsLine = isTotalsLine;
