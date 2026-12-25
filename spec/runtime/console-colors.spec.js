// src/runtime/console-colors.ts: the colours of a console log line's tags, on
// Node's util.styleText, which took over from the picocolors package in all
// three apps. What is checked is what must not have changed with that: the
// exact escape codes around a tag, and the rule for when a console is coloured
// at all (an operator's terminal, a Windows console, a CI log).
const test = require('node:test');
const assert = require('node:assert/strict');

const { CreateConsoleColors, IsColorSupported } = require('../../dist/runtime/console-colors');

// The codes picocolors wrote: the colour, then "default foreground".
const CODES = { cyan: 36, magenta: 35, red: 31, gray: 90, green: 32 };
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/;

test('each colour wraps its text in the codes picocolors wrote', () => {
  const Colors = CreateConsoleColors(true);
  assert.equal(Colors.Enabled, true);
  for (const [Name, Code] of Object.entries(CODES)) {
    for (const Text of ['INFO             ', 'ShowTrakServer', '', 'two\nlines', 'ünïcode ✓']) {
      assert.equal(Colors[Name](Text), `\x1b[${Code}m${Text}\x1b[39m`, `${Name} ${Text}`);
    }
  }
});

test('switched off, every colour returns its text as it was', () => {
  const Colors = CreateConsoleColors(false);
  assert.equal(Colors.Enabled, false);
  for (const Name of Object.keys(CODES)) {
    assert.equal(Colors[Name]('DATABASE         '), 'DATABASE         ', Name);
  }
});

test('the colours do not look at the environment or the output themselves', (t) => {
  // Whether to colour was decided when they were created. util.styleText would
  // otherwise drop the colour here: NO_COLOR set, and the test runner's stdout
  // is not a terminal.
  const Saved = { NO_COLOR: process.env.NO_COLOR, FORCE_COLOR: process.env.FORCE_COLOR };
  t.after(() => {
    for (const [Key, Value] of Object.entries(Saved)) {
      if (Value === undefined) delete process.env[Key];
      else process.env[Key] = Value;
    }
  });
  process.env.NO_COLOR = '1';
  delete process.env.FORCE_COLOR;
  assert.equal(CreateConsoleColors(true).red('failed'), '\x1b[31mfailed\x1b[39m');
  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
  assert.equal(CreateConsoleColors(false).red('failed'), 'failed');
});

test('a value that is not a string is logged, not thrown on', () => {
  // A logger must never be what takes the app down; util.styleText on its own
  // throws for anything but a string.
  for (const Value of [42, null, undefined, { a: 1 }, new Error('boom')]) {
    assert.equal(CreateConsoleColors(false).red(Value), String(Value));
    assert.equal(CreateConsoleColors(true).red(Value), `\x1b[31m${String(Value)}\x1b[39m`);
  }
});

test('text that already has colour codes in it keeps its colour to the end', () => {
  const Painted = CreateConsoleColors(true).red('before \x1b[36mnested\x1b[39m after');
  assert.ok(Painted.startsWith('\x1b[31mbefore \x1b[36mnested'));
  assert.ok(Painted.endsWith(' after\x1b[39m'));
});

test('whether to colour follows the rule picocolors had', () => {
  const Terminal = { stdout: { isTTY: true } };
  const Cases = [
    // Nothing says so: no colour.
    [{}, false],
    [{ platform: 'darwin', stdout: { isTTY: false }, env: {}, argv: [] }, false],
    // Each of these turns it on.
    [{ ...Terminal, env: {} }, true],
    [{ platform: 'win32' }, true],
    [{ env: { CI: 'true' } }, true],
    [{ env: { FORCE_COLOR: '1' } }, true],
    [{ argv: ['app', '--color'] }, true],
    // Any value of FORCE_COLOR counted, "0" included.
    [{ env: { FORCE_COLOR: '0' } }, true],
    // A "dumb" terminal is not one, unless something else says to colour.
    [{ ...Terminal, env: { TERM: 'dumb' } }, false],
    [{ ...Terminal, env: { TERM: 'dumb', CI: '1' } }, true],
    [{ ...Terminal, env: { TERM: 'xterm-256color' } }, true],
    // NO_COLOR and --no-color win over everything.
    [{ ...Terminal, platform: 'win32', env: { NO_COLOR: '1', FORCE_COLOR: '1', CI: '1' } }, false],
    [{ ...Terminal, platform: 'win32', argv: ['app', '--no-color', '--color'] }, false],
    // An empty NO_COLOR is not set.
    [{ platform: 'win32', env: { NO_COLOR: '' } }, true],
  ];
  for (const [Source, Expected] of Cases) {
    assert.equal(IsColorSupported(Source), Expected, JSON.stringify(Source));
  }
});

test('the output is only looked at when nothing before it decided', () => {
  // A packaged Windows app has no console: nothing should reach for stdout there.
  const Untouchable = {
    get stdout() {
      throw new Error('stdout was read');
    },
  };
  const With = (Extra) =>
    Object.defineProperties({ ...Extra }, Object.getOwnPropertyDescriptors(Untouchable));
  assert.equal(IsColorSupported(With({ platform: 'win32' })), true);
  assert.equal(IsColorSupported(With({ env: { FORCE_COLOR: '1' } })), true);
  assert.equal(IsColorSupported(With({ env: { NO_COLOR: '1' } })), false);
  assert.throws(() => IsColorSupported(With({ platform: 'linux' })), /stdout was read/);
});

test('by default the rule reads this process, and the colours follow the rule', (t) => {
  const Saved = { NO_COLOR: process.env.NO_COLOR, FORCE_COLOR: process.env.FORCE_COLOR };
  t.after(() => {
    for (const [Key, Value] of Object.entries(Saved)) {
      if (Value === undefined) delete process.env[Key];
      else process.env[Key] = Value;
    }
  });
  delete process.env.NO_COLOR;
  process.env.FORCE_COLOR = '1';
  // --no-color on the runner's own command line would still win.
  const Forced = !process.argv.includes('--no-color');
  assert.equal(IsColorSupported(), Forced);
  assert.equal(CreateConsoleColors().Enabled, Forced);

  process.env.NO_COLOR = '1';
  assert.equal(IsColorSupported(), false);
  const Colors = CreateConsoleColors();
  assert.equal(Colors.Enabled, false);
  assert.doesNotMatch(Colors.cyan('ShowTrakTimers'), ANSI);
});
