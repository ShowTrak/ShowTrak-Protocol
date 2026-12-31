// .github/workflows/electron-release.yml, the build and release pipeline that
// ShowTrak Server, Client and Timers call. A mistake in it ships a wrong
// release of three apps, or changes one that is already out, so it is checked
// three ways:
//   - as text: what it is called with, its jobs and what each waits for, what
//     each may do, and that nothing in it can touch a published release;
//   - its conditions, evaluated: when the release job runs, and which apps the
//     end-to-end checks are paired with;
//   - its scripts, run for real against a stand-in for the GitHub CLI
//     (spec/helpers/release-workflow.js), so that creating, finishing and
//     publishing a release are exercised without one ever being created.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const Helper = require('../helpers/release-workflow');

const Workflow = Helper.readWorkflow();
const Jobs = Helper.jobs(Workflow);
const Job = (Name) => Jobs.get(Name);
/** Text without its comment lines: what GitHub and the shell act on. */
const NoComments = (Text) =>
  Text.split('\n')
    .filter((Line) => !/^\s*#/.test(Line))
    .join('\n');
const Code = NoComments(Workflow);
const Trigger = Code.slice(Code.indexOf('\non:\n'), Code.indexOf('\npermissions:\n'));

const APPLE_SECRETS = [
  'MACOS_CERT_P12_BASE64',
  'MACOS_CERT_PASSWORD',
  'APPLE_SIGN_IDENTITY',
  'APPLE_API_KEY_ID',
  'APPLE_API_ISSUER_ID',
  'APPLE_API_PRIVATE_KEY',
];

// Why a script cannot be run on this machine (a reason skips the spec): for
// the scripts any bash runs, and for the release job's, which need bash 4 as
// the runner has (mapfile, an associative array, and a case inside $( ), which
// the bash 3.2 that macOS ships cannot read).
const CANNOT_RUN = Helper.cannotRunSteps() || false;
const CANNOT_RELEASE = Helper.cannotRunSteps({ bash4: true }) || false;

// --- scratch folders and git --------------------------------------------------------

function TempDir(t) {
  const Dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-release-spec-')));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return Dir;
}

// git, cut off from this machine's own settings (signing, hooks, URL rewrites)
// and unable to ask for a password.
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Spec',
  GIT_AUTHOR_EMAIL: 'spec@example.invalid',
  GIT_COMMITTER_NAME: 'Spec',
  GIT_COMMITTER_EMAIL: 'spec@example.invalid',
};

function Git(Cwd, ...Args) {
  const Result = spawnSync('git', Args, {
    cwd: Cwd,
    encoding: 'utf8',
    env: { ...process.env, ...GIT_ENV },
  });
  assert.equal(Result.status, 0, `git ${Args.join(' ')}: ${Result.stderr}`);
  return Result.stdout.trim();
}

// The steps call node; it is the one running this spec, wherever that is.
const NODE_ON_PATH = {
  PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
};

// The repository the runs below pretend to be. Nothing is ever sent to it:
// gh is the stand-in, and git is pointed at the scratch repository instead.
const REPO = 'Example/App';
const APPS = [
  { Product: 'ShowTrak Server', Package: 'showtrak-server' },
  { Product: 'ShowTrak Client', Package: 'showtrak-client' },
  { Product: 'ShowTrak Timers', Package: 'showtrak-timers' },
];

// What the tests below can share is made once, in here, and removed at the end.
// This file starts a few hundred processes; the less it does, the less it
// slows the specs that run beside it, some of which are timed.
let SharedRoot = null;
function Shared(Name) {
  SharedRoot ??= fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-release-spec-shared-')));
  const Dir = path.join(SharedRoot, Name);
  fs.mkdirSync(Dir, { recursive: true });
  return Dir;
}
test.after(() => {
  if (SharedRoot) fs.rmSync(SharedRoot, { recursive: true, force: true, maxRetries: 5 });
});

// Making the scratch repository below takes some twenty git commands, and most
// tests want the same one: each different repository is made once, and a test
// gets its own copy of it.
const REPO_TEMPLATES = new Map();

/**
 * A small app repository checked out as the runner would have it: a history
 * with the tags of two earlier releases (v1.1.0 and v1.2.0-beta.1), and
 * package.json at the version about to be released. `Pinned` adds a shared/
 * submodule entry. Returns the head commit.
 */
function AppRepo(
  Dir,
  Version,
  { Product = APPS[0].Product, Package = APPS[0].Package, Pinned = false } = {}
) {
  const Key = JSON.stringify([Version, Product, Package, Pinned]);
  if (!REPO_TEMPLATES.has(Key)) {
    const Template = Shared(path.join('repos', String(REPO_TEMPLATES.size)));
    const Head = MakeAppRepo(Template, Version, { Product, Package, Pinned });
    REPO_TEMPLATES.set(Key, { Template, Head });
  }
  const { Template, Head } = REPO_TEMPLATES.get(Key);
  fs.cpSync(Template, Dir, { recursive: true });
  return Head;
}

function MakeAppRepo(Dir, Version, { Product, Package, Pinned }) {
  Git(Dir, 'init', '--quiet', '--initial-branch=main');
  const Commit = (Subject, PackageVersion) => {
    if (PackageVersion) {
      fs.writeFileSync(
        path.join(Dir, 'package.json'),
        `${JSON.stringify({ name: Package, productName: Product, version: PackageVersion }, null, 2)}\n`
      );
    }
    fs.appendFileSync(path.join(Dir, 'history.txt'), `${Subject}\n`);
    Git(Dir, 'add', 'package.json', 'history.txt');
    Git(Dir, 'commit', '--quiet', '-m', Subject);
  };
  Commit('Start the project', '1.0.0');
  Commit('Release 1.1.0', '1.1.0');
  Git(Dir, 'tag', 'v1.1.0');
  Commit('Add the first thing');
  Commit('Release 1.2.0-beta.1', '1.2.0-beta.1');
  Git(Dir, 'tag', 'v1.2.0-beta.1');
  Commit('Fix the first thing');
  Commit('Add the second thing');
  if (Pinned) {
    Git(Dir, 'update-index', '--add', '--cacheinfo', `160000,${'c'.repeat(40)},shared`);
  }
  Commit(`Release ${Version}`, Version);
  return Git(Dir, 'rev-parse', 'HEAD');
}

/** What the runner sets for every step, for a run on `Head` of the scratch repository. */
function RunnerEnv(Dir, Head, Gh) {
  const Temp = path.join(Dir, '.runner');
  fs.mkdirSync(Temp, { recursive: true });
  return {
    ...GIT_ENV,
    ...Gh.env,
    // "https://github.com/Example/App" is the scratch repository itself.
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${Dir}.insteadOf`,
    GIT_CONFIG_VALUE_0: `https://github.com/${REPO}`,
    GITHUB_SHA: Head,
    GITHUB_REPOSITORY: REPO,
    GITHUB_OUTPUT: path.join(Temp, 'output'),
    RUNNER_TEMP: Temp,
  };
}

/** The `name=value` lines a step wrote to $GITHUB_OUTPUT. */
function Outputs(Env) {
  if (!fs.existsSync(Env.GITHUB_OUTPUT)) return {};
  return Object.fromEntries(
    fs
      .readFileSync(Env.GITHUB_OUTPUT, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((Line) => [Line.slice(0, Line.indexOf('=')), Line.slice(Line.indexOf('=') + 1)])
  );
}

/** The names of a job's or step's `env:` entries. */
function EnvNames(Text, Indent) {
  const Pad = ' '.repeat(Indent);
  const Block = new RegExp(`^${Pad}env:\\n((?:${Pad} {2}.*\\n)+)`, 'm').exec(NoComments(Text));
  return Block
    ? Block[1]
        .split('\n')
        .filter(Boolean)
        .map((Line) => Line.trim().split(':')[0])
    : [];
}

// --- what it is called with ---------------------------------------------------------

test('the release workflow is only ever called, never started by itself', () => {
  const Events = [...Trigger.matchAll(/^ {2}([a-z_]+):/gm)].map((Match) => Match[1]);
  assert.deepEqual(Events, ['workflow_call']);
});

test('it takes what the maintainer chooses and the three things that differ between the apps', () => {
  const [Inputs, Secrets] = Trigger.split(/^ {4}secrets:$/m);
  const Names = (Text) => [...Text.matchAll(/^ {6}([A-Za-z0-9_]+):$/gm)].map((Match) => Match[1]);
  assert.deepEqual(Names(Inputs), [
    'macos_variant',
    'release',
    'linux_packages',
    'rust_toolchain',
    'e2e',
  ]);
  const Input = (Name) => new RegExp(`^ {6}${Name}:\\n((?: {8}.*\\n)+)`, 'm').exec(Inputs)[1];
  for (const Name of ['macos_variant', 'release', 'e2e']) {
    assert.match(Input(Name), /^ {8}required: true$/m, Name);
    // No default: a caller that forgets one is stopped, not given a guess.
    assert.doesNotMatch(Input(Name), /^ {8}default:/m, Name);
  }
  for (const Name of ['linux_packages', 'rust_toolchain']) {
    assert.match(Input(Name), /^ {8}required: false$/m, Name);
    assert.match(Input(Name), /^ {8}default: ''$/m, Name);
  }

  // The Apple secrets, by name, and none of them required: an unsigned build
  // has to work in a repository (or a fork) that has none.
  assert.deepEqual(Names(Secrets), APPLE_SECRETS);
  assert.equal((Secrets.match(/^ {8}required: false$/gm) || []).length, APPLE_SECRETS.length);
  assert.doesNotMatch(Secrets, /required: true/);
});

test('the only secrets it reads are the six it declares, and only where the build signs', () => {
  const Read = new Set([...Code.matchAll(/\bsecrets\.([A-Za-z0-9_]+)/g)].map((Match) => Match[1]));
  assert.deepEqual([...Read].sort(), [...APPLE_SECRETS].sort());
  assert.doesNotMatch(Code, /secrets: inherit/);
  for (const [Name, Text] of Jobs) {
    if (Name !== 'make') assert.doesNotMatch(NoComments(Text), /\bsecrets\./, Name);
  }
});

test('there is no way left to rebuild a published release in place', () => {
  assert.doesNotMatch(Workflow, /republish/i);
});

test('no script has an input pasted into it', () => {
  // An input reaches a script through its environment. Written into the
  // script's text it would be run as code, whatever it says.
  let Scripts = 0;
  for (const [Name, Text] of Jobs) {
    for (const Step of Helper.steps(Text)) {
      const Script = Helper.runScript(Step);
      if (Script === null) continue;
      Scripts += 1;
      assert.doesNotMatch(Script, /\$\{\{\s*(inputs|github\.event|needs)\b/, `${Name}: ${Step}`);
    }
  }
  assert.ok(Scripts > 15, 'the steps were not found');
});

// --- the jobs -----------------------------------------------------------------------

test('the jobs are the ones the apps had, under the same names', () => {
  // The names show up as "<calling job> / <name>" in a run and are what the
  // maintainer and the tooling know them by.
  assert.deepEqual(
    [...Jobs.keys()],
    ['ci-gate', 'preflight', 'release-meta', 'make', 'e2e', 'release']
  );
  for (const [Name, Text] of Jobs) assert.doesNotMatch(Text, /^ {4}name:/m, Name);
});

test('there is a CI gate and a preflight, and every other job waits for both', () => {
  const Checks = ['ci-gate', 'preflight'];
  const Reaches = (Target, Name, Seen = new Set()) => {
    if (Name === Target) return true;
    if (Seen.has(Name)) return false;
    Seen.add(Name);
    return Helper.needs(Job(Name) || '').some((Dep) => Reaches(Target, Dep, Seen));
  };
  for (const Check of Checks) {
    // The two checks run side by side and wait for nothing.
    assert.deepEqual(Helper.needs(Job(Check)), [], Check);
    for (const Name of Jobs.keys()) {
      if (!Checks.includes(Name)) {
        assert.ok(Reaches(Check, Name), `${Name} does not wait for ${Check}`);
      }
    }
  }
  assert.deepEqual(Helper.needs(Job('release-meta')), Checks);
  assert.deepEqual(Helper.needs(Job('make')), ['release-meta']);
  assert.deepEqual(Helper.needs(Job('e2e')), Checks);
  assert.deepEqual(Helper.needs(Job('release')), ['release-meta', 'make', 'e2e']);
});

test('each job can do what it could in the apps, and no more', () => {
  // Without this block a job with none of its own would get everything the
  // calling job grants, which has to include actions: write for the CI gate.
  assert.match(Code, /^permissions:\n {2}contents: write\n\njobs:$/m);
  const Permissions = (Name) => {
    const Match = /^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(NoComments(Job(Name)));
    return Match
      ? Match[1]
          .trim()
          .split('\n')
          .map((Line) => Line.trim())
      : null;
  };
  // Re-running a failed CI run is a write, and the gate needs nothing else.
  assert.deepEqual(Permissions('ci-gate'), ['actions: write']);
  assert.deepEqual(Permissions('preflight'), ['contents: read']);
  assert.deepEqual(Permissions('e2e'), ['contents: read']);
  // The build runs the code of every package the app is built with, so it can
  // only read, and its token is not left on disk.
  assert.deepEqual(Permissions('make'), ['contents: read']);
  assert.match(NoComments(Job('make')), /^ {10}persist-credentials: false$/m);
  // The release job creates the release: it takes the workflow's contents: write.
  for (const Name of ['release-meta', 'release']) {
    assert.equal(Permissions(Name), null, Name);
  }
  // The token is used by the three jobs that talk to GitHub, and by no build step.
  for (const [Name, Text] of Jobs) {
    const Uses = /github\.token|GITHUB_TOKEN/.test(NoComments(Text));
    assert.equal(Uses, ['ci-gate', 'preflight', 'release'].includes(Name), Name);
  }
});

test('a hung build or release is ended in minutes, not after six hours', () => {
  const Limit = (Name) => {
    const Value = Helper.scalar(Job(Name), 4, 'timeout-minutes');
    return Value === null ? null : Number(Value);
  };
  assert.equal(Limit('make'), 30);
  assert.equal(Limit('release'), 15);
  assert.equal(Limit('preflight'), 5);
  assert.equal(Limit('release-meta'), 5);
  // The gate has to outlast a CI run that fails and runs again, and its script
  // must give up, with its message, before the job is killed.
  const Deadline = Number(/deadline=\$\(\(SECONDS \+ (\d+) \* 60\)\)/.exec(Job('ci-gate'))[1]);
  assert.ok(Deadline < Limit('ci-gate'));
});

// --- the CI gate --------------------------------------------------------------------

test('the CI gate waits for a successful run of ci.yml on this exact commit', () => {
  const Gate = Job('ci-gate');
  assert.match(Gate, /actions\/workflows\/ci\.yml\/runs\?head_sha=\$SHA/);
  assert.match(Gate, /SHA: \$\{\{ github\.sha \}\}/);
  assert.match(Gate, /\.conclusion == "success"/);
  assert.match(Gate, /exit 1/);
});

test('the CI gate gives a failed CI run one more try before it refuses the release', () => {
  const Gate = Job('ci-gate');
  // Only the failed jobs, in the same run, so it is that run that turns green.
  assert.match(Gate, /gh run rerun "\$first_try" --failed --repo "\$GITHUB_REPOSITORY"/);
  // Once: a run that is past its first attempt is not started again.
  assert.match(Gate, /select\(\.run_attempt == 1\)/);
  assert.match(Gate, /if \[ -z "\$retried" \] && \[ -n "\$first_try" \]; then/);
});

// --- the build ----------------------------------------------------------------------

test('the build checks out the shared submodule and builds on every platform', () => {
  const Make = Job('make');
  const Checkout = Helper.steps(Make).find((Step) => /uses: actions\/checkout@/.test(Step));
  assert.match(Checkout, /submodules: recursive/);
  assert.match(
    Make,
    /^ {8}os: \[ubuntu-24\.04, ubuntu-24\.04-arm, macos-latest, windows-latest\]$/m
  );
  assert.match(Make, /^ {4}runs-on: \$\{\{ matrix\.os \}\}$/m);
  // One platform failing must not cancel the builds of the others.
  assert.match(Make, /^ {6}fail-fast: false$/m);
  assert.match(Make, /run: npm run make$/m);
});

test('the ARM64 Linux packages are built in an Ubuntu 22.04 container', () => {
  // The native addon takes its glibc floor from the image it is compiled on,
  // and Raspberry Pi OS 12 has glibc 2.36: older than the hosted ARM runner's.
  const Make = Job('make');
  assert.match(
    Make,
    /^ {8}include:\n(?: {10}#[^\n]*\n)* {10}- os: ubuntu-24\.04-arm\n {12}container: ubuntu:22\.04$/m
  );
  assert.match(Make, /^ {4}container: \$\{\{ matrix\.container \}\}$/m);
  const Steps = Helper.steps(Make);
  const Prepare = Steps.findIndex((Step) => /name: Prepare the build container/.test(Step));
  const Checkout = Steps.findIndex((Step) => /uses: actions\/checkout@/.test(Step));
  assert.ok(Prepare >= 0, 'no step prepares the container');
  assert.ok(Prepare < Checkout, 'git has to be installed before the checkout');
  assert.match(Steps[Prepare], /if: matrix\.container/);
  assert.match(Steps[Prepare], /apt-get install -y [^\n]*\\\n[^\n]*\bgit\b/);
});

test("the build uses the app's own Node version", () => {
  const Setup = Helper.steps(Job('make')).find((Step) => /uses: actions\/setup-node@/.test(Step));
  assert.match(Setup, /^ {10}node-version-file: \.nvmrc$/m);
  assert.doesNotMatch(Setup, /node-version:/);
});

test('the Linux packages are checked, on each Linux runner, before they are uploaded', () => {
  const Steps = Helper.steps(Job('make'));
  const Check = Steps.findIndex((Step) =>
    /run: bash scripts\/check-linux-packages\.sh\s*$/m.test(Step)
  );
  const Upload = Steps.findIndex((Step) => /uses: actions\/upload-artifact@/.test(Step));
  assert.ok(Check >= 0, 'no step runs scripts/check-linux-packages.sh');
  assert.match(Steps[Check], /if: runner\.os == 'Linux'/);
  assert.ok(Check < Upload, 'the check must pass before anything is uploaded');
});

test('the build artifacts keep the names the release job and the installer checks look for', () => {
  const Upload = Helper.steps(Job('make')).find((Step) =>
    /uses: actions\/upload-artifact@/.test(Step)
  );
  assert.match(
    Upload,
    /^ {10}name: make-\$\{\{ matrix\.os \}\}-\$\{\{ runner\.os == 'macOS' && env\.MACOS_VARIANT \|\| 'standard' \}\}$/m
  );
  assert.match(Upload, /^ {10}path: out\/make\/\*\*$/m);
  assert.match(Upload, /^ {10}if-no-files-found: error$/m);
  const Download = Helper.steps(Job('release')).find((Step) =>
    /uses: actions\/download-artifact@/.test(Step)
  );
  assert.match(Download, /^ {10}pattern: make-\*$/m);
  assert.match(Download, /^ {10}merge-multiple: true$/m);
});

/** A folder with a sudo that only takes notes, in the file $SUDO_NOTES names. */
function FakeSudo() {
  const Dir = Shared('sudo');
  const File = path.join(Dir, 'sudo');
  if (!fs.existsSync(File)) {
    fs.writeFileSync(
      File,
      '#!/bin/sh\nfor arg in "$@"; do printf \'[%s]\' "$arg" >> "$SUDO_NOTES"; done\necho >> "$SUDO_NOTES"\n',
      { mode: 0o755 }
    );
  }
  return Dir;
}

/** Runs the step that installs the Linux packages, with that sudo. */
function InstallLinuxPackages(t, Packages) {
  const Dir = TempDir(t);
  const Notes = path.join(Dir, 'sudo.log');
  const Result = Helper.runJobStep(Job('make'), 'Install Linux packaging tools', {
    cwd: Dir,
    env: {
      PATH: `${FakeSudo()}${path.delimiter}${process.env.PATH}`,
      SUDO_NOTES: Notes,
      APP_PACKAGES: Packages,
    },
  });
  assert.equal(Result.status, 0, Result.output);
  return { Dir, Commands: fs.readFileSync(Notes, 'utf8').trim().split('\n') };
}

test(
  "the Linux runners get the packaging tools, and the packages the app's own build asks for",
  { skip: CANNOT_RUN },
  (t) => {
    // readelf (binutils) for the package check, zip for the zip maker, rpm for
    // the rpm maker: needed by this workflow's own steps, whatever the app.
    assert.deepEqual(InstallLinuxPackages(t, '').Commands, [
      '[apt-get][update]',
      '[apt-get][install][-y][rpm][zip][binutils]',
    ]);
    assert.deepEqual(InstallLinuxPackages(t, 'libudev-dev build-essential  python3').Commands, [
      '[apt-get][update]',
      '[apt-get][install][-y][rpm][zip][binutils][libudev-dev][build-essential][python3]',
    ]);
  }
);

test('the package list is only ever a list of words', { skip: CANNOT_RUN }, (t) => {
  const { Dir, Commands } = InstallLinuxPackages(t, 'a; touch made-by-the-input $(touch another)');
  assert.equal(
    Commands[1],
    '[apt-get][install][-y][rpm][zip][binutils][a;][touch][made-by-the-input][$(touch][another)]'
  );
  // Nothing but the notes was made: neither touch ran.
  assert.deepEqual(fs.readdirSync(Dir), ['sudo.log']);
  // The step runs in the ARM64 build container too, where a step that names
  // no shell gets sh, which has no arrays.
  assert.match(
    Helper.stepNamed(Job('make'), 'Install Linux packaging tools'),
    /^ {8}shell: bash$/m
  );
});

/**
 * Runs the step that installs Rust, with programs of these names that only take
 * notes, first on the PATH or (`Only`) with nothing but the system's own after them.
 */
function InstallRust(t, Toolchain, Names, { Only = false, Env = {} } = {}) {
  const Dir = TempDir(t);
  const Bin = path.join(Dir, 'bin');
  fs.mkdirSync(Bin);
  const Notes = path.join(Dir, 'notes.log');
  fs.writeFileSync(Notes, '');
  for (const Name of Names) {
    // curl leaves a program where it was told to that says it was run.
    const Leave = `for last; do [ "$before" = -o ] && printf '#!/bin/sh\\necho ran >> "$NOTES"\\n' > "$last"; before=$last; done`;
    fs.writeFileSync(
      path.join(Bin, Name),
      `#!/bin/sh\necho "${Name} $*" >> "$NOTES"\n${Name === 'curl' ? Leave : ''}\n`,
      { mode: 0o755 }
    );
  }
  const Step = Helper.stepNamed(Job('make'), 'Install Rust');
  const Fixed = Object.fromEntries(
    [...Step.matchAll(/^ {10}(RUSTUP_\w+): (\S+)$/gm)].map(([, Name, Value]) => [Name, Value])
  );
  const Result = Helper.runJobStep(Job('make'), 'Install Rust', {
    cwd: Dir,
    env: {
      ...Fixed,
      PATH: [Bin, Only ? '/usr/bin:/bin' : process.env.PATH].join(path.delimiter),
      NOTES: Notes,
      RUST_TOOLCHAIN: Toolchain,
      RUNNER_TEMP: Dir,
      GITHUB_ENV: path.join(Dir, 'env'),
      GITHUB_PATH: path.join(Dir, 'path'),
      ...Env,
    },
  });
  return { ...Result, Commands: fs.readFileSync(Notes, 'utf8').trim().split('\n') };
}

test('an app that names a Rust version gets it, and no other does', { skip: CANNOT_RUN }, (t) => {
  const Step = Helper.stepNamed(Job('make'), 'Install Rust');
  const When = Helper.scalar(Step, 8, 'if');
  assert.equal(Helper.evaluate(When, { inputs: { rust_toolchain: '' } }), false);
  assert.equal(Helper.evaluate(When, { inputs: { rust_toolchain: '1.101.0' } }), true);
  assert.match(Step, /^ {8}shell: bash$/m);

  const { status, output, Commands } = InstallRust(t, '1.101.0', ['rustup', 'cargo']);
  assert.equal(status, 0, output);
  assert.deepEqual(Commands, [
    'rustup toolchain install 1.101.0 --profile minimal --no-self-update',
    'rustup default 1.101.0',
    'cargo --version',
  ]);
  // Anything else would be another compiler next month.
  for (const Loose of ['stable', '1.101', '1.101.0; touch made']) {
    const Refused = InstallRust(t, Loose, ['rustup', 'cargo']);
    assert.equal(Refused.status, 1, Loose);
    assert.deepEqual(Refused.Commands, [''], Loose);
  }
});

test(
  'where there is no rustup, what was downloaded is only run when it is the one expected',
  { skip: CANNOT_RUN || (process.platform !== 'linux' && 'the build container is Linux') },
  (t) => {
    if (fs.existsSync('/usr/bin/rustup')) return t.skip('this machine has one of its own');
    const Options = { Only: true, Env: { RUNNER_OS: 'Linux' } };
    const { status, Commands } = InstallRust(t, '1.101.0', ['curl', 'cargo'], Options);
    assert.notEqual(status, 0);
    assert.equal(Commands.length, 1);
    assert.match(
      Commands[0],
      /^curl .*https:\/\/static\.rust-lang\.org\/rustup\/archive\/\d+\.\d+\.\d+\/\w+-unknown-linux-gnu\/rustup-init$/
    );
    return undefined;
  }
);

test(
  'rpmbuild is told to leave its build id links out, before anything is packaged',
  { skip: CANNOT_RUN },
  (t) => {
    const Name = 'Leave the build id links out of the rpm packages';
    const Steps = Helper.steps(Job('make'));
    const Position = (Text) => Steps.findIndex((Step) => Step.includes(Text));
    assert.ok(Position(`name: ${Name}`) > Position('name: Install Linux packaging tools'));
    assert.ok(Position(`name: ${Name}`) < Position('run: npm run make'));
    assert.match(Helper.stepNamed(Job('make'), Name), /if: runner\.os == 'Linux'/);

    const Dir = TempDir(t);
    const Notes = path.join(Dir, 'sudo.log');
    const Result = Helper.runJobStep(Job('make'), Name, {
      cwd: Dir,
      env: { PATH: `${FakeSudo()}${path.delimiter}${process.env.PATH}`, SUDO_NOTES: Notes },
    });
    assert.equal(Result.status, 0, Result.output);
    assert.deepEqual(fs.readFileSync(Notes, 'utf8').trim().split('\n'), [
      '[mkdir][-p][/etc/rpm]',
      "[sh][-c][echo '%_build_id_links none' > /etc/rpm/macros.showtrak]",
    ]);
  }
);

/** Runs the check on an rpm with these files in it. */
function CheckRpmFiles(t, Files) {
  const Dir = TempDir(t);
  const Bin = path.join(Dir, 'bin');
  const Out = path.join(Dir, 'out', 'make', 'rpm', 'x64');
  fs.mkdirSync(Bin);
  fs.mkdirSync(Out, { recursive: true });
  fs.writeFileSync(path.join(Out, 'showtrak-client-1.0.0-1.x86_64.rpm'), Files.join('\n'));
  // rpm -qp --qf %{NAME} <file>, and rpm -qlp <file>.
  fs.writeFileSync(
    path.join(Bin, 'rpm'),
    '#!/bin/sh\ncase "$1" in -qp) printf showtrak-client ;; -qlp) cat "$2" ;; *) exit 9 ;; esac\n',
    { mode: 0o755 }
  );
  return Helper.runJobStep(
    Job('make'),
    'Check that the rpm can be installed beside another ShowTrak app',
    { cwd: Dir, env: { PATH: `${Bin}${path.delimiter}${process.env.PATH}` } }
  );
}

test(
  "an rpm with a file another app's package can have too is not released",
  { skip: CANNOT_RUN },
  (t) => {
    const Own = [
      '/usr/bin/showtrak-client',
      '/usr/lib/showtrak-client',
      '/usr/lib/showtrak-client/chrome-sandbox',
      '/usr/share/applications/showtrak-client.desktop',
      '/usr/share/doc/showtrak-client/copyright',
      '/usr/share/pixmaps/showtrak-client.png',
    ];
    const Good = CheckRpmFiles(t, Own);
    assert.equal(Good.status, 0, Good.output);
    assert.match(Good.output, /all 6 files are named after showtrak-client/);

    // What every app's rpm had before the links were left out.
    const Link = '/usr/lib/.build-id/d7/5095aac149fb10902c66d496f9c2ec06b3794d';
    const Bad = CheckRpmFiles(t, [...Own, '/usr/lib/.build-id', Link]);
    assert.equal(Bad.status, 1, Bad.output);
    assert.match(
      Bad.output,
      /::error::showtrak-client-1\.0\.0-1\.x86_64\.rpm has files that are not/
    );
    assert.ok(Bad.output.includes(Link), Bad.output);

    const Steps = Helper.steps(Job('make'));
    const Check = Steps.findIndex((Step) => Step.includes('installed beside another ShowTrak app'));
    const Upload = Steps.findIndex((Step) => /uses: actions\/upload-artifact@/.test(Step));
    assert.ok(Check >= 0 && Check < Upload, 'the check must pass before anything is uploaded');
  }
);

// --- the end-to-end checks ----------------------------------------------------------

/** The e2e job's `if`, and the two refs it passes on, for a calling app and version. */
function E2e(Part, Prerelease) {
  const Text = Job('e2e');
  const Context = {
    inputs: { e2e: Part },
    github: { sha: 'the-commit-being-built' },
    needs: { preflight: { outputs: { prerelease: String(Prerelease) } } },
  };
  return {
    Runs: Helper.evaluate(Helper.scalar(Text, 4, 'if'), Context),
    Server: Helper.evaluate(Helper.scalar(Text, 6, 'server_ref'), Context),
    Client: Helper.evaluate(Helper.scalar(Text, 6, 'client_ref'), Context),
  };
}

test('a Server release is tested at its commit, with the Client it will be used with', () => {
  assert.deepEqual(E2e('server', true), {
    Runs: true,
    Server: 'the-commit-being-built',
    Client: 'beta',
  });
  assert.deepEqual(E2e('server', false), {
    Runs: true,
    Server: 'the-commit-being-built',
    Client: 'main',
  });
});

test('a Client release is tested at its commit, with the Server it will be used with', () => {
  assert.deepEqual(E2e('client', true), {
    Runs: true,
    Server: 'beta',
    Client: 'the-commit-being-built',
  });
  assert.deepEqual(E2e('client', false), {
    Runs: true,
    Server: 'main',
    Client: 'the-commit-being-built',
  });
});

test('an app that takes no part in the end-to-end checks skips them', () => {
  assert.equal(E2e('none', true).Runs, false);
  assert.equal(E2e('none', false).Runs, false);
});

test('the end-to-end checks are the workflow beside this one, which takes both refs', () => {
  const Text = Job('e2e');
  assert.match(Text, /^ {4}uses: \.\/\.github\/workflows\/e2e\.yml$/m);
  const Called = fs.readFileSync(path.join(path.dirname(Helper.WORKFLOW_FILE), 'e2e.yml'), 'utf8');
  const Call = Called.slice(
    Called.indexOf('\n  workflow_call:\n'),
    Called.indexOf('\npermissions:')
  );
  assert.match(Call, /^ {6}server_ref:$/m);
  assert.match(Call, /^ {6}client_ref:$/m);
});

// --- when the release job runs ------------------------------------------------------

/** Whether the release job runs, given how the jobs before it ended. */
function ReleaseRuns({
  Meta = 'success',
  Make = 'success',
  Checks = 'success',
  Part = 'server',
  Asked = 'true',
  Cancelled = false,
} = {}) {
  return Helper.evaluate(Helper.scalar(Job('release'), 4, 'if'), {
    needs: {
      'release-meta': { result: Meta, outputs: { should_release: Asked } },
      make: { result: Make },
      e2e: { result: Checks },
    },
    inputs: { e2e: Part },
    cancelled: Cancelled,
  });
}

test('a release is made when it was asked for and everything before it passed', () => {
  assert.equal(ReleaseRuns(), true);
  assert.equal(ReleaseRuns({ Part: 'client' }), true);
  // A build-only run stops after the build.
  assert.equal(ReleaseRuns({ Asked: 'false' }), false);
});

test('nothing is released when the build, the checks or the run itself did not pass', () => {
  for (const Result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(ReleaseRuns({ Make: Result }), false, `make ${Result}`);
    assert.equal(ReleaseRuns({ Meta: Result }), false, `release-meta ${Result}`);
    assert.equal(ReleaseRuns({ Checks: Result }), false, `e2e ${Result}`);
    assert.equal(ReleaseRuns({ Checks: Result, Part: 'client' }), false, `e2e ${Result}`);
  }
  assert.equal(ReleaseRuns({ Cancelled: true }), false);
});

test('skipped end-to-end checks are accepted only from an app that takes no part in them', () => {
  assert.equal(ReleaseRuns({ Checks: 'skipped', Part: 'none' }), true);
  assert.equal(ReleaseRuns({ Checks: 'skipped', Part: 'none', Make: 'failure' }), false);
  assert.equal(ReleaseRuns({ Checks: 'skipped', Part: 'none', Asked: 'false' }), false);
  assert.equal(ReleaseRuns({ Checks: 'skipped', Part: 'none', Cancelled: true }), false);
  // Checks that ran for such an app and failed still stop it.
  assert.equal(ReleaseRuns({ Checks: 'failure', Part: 'none' }), false);
});

// --- nothing touches a published release, as text -----------------------------------

test('only the release job writes to a release, and only ever to a draft', () => {
  for (const [Name, Text] of Jobs) {
    if (Name !== 'release') assert.doesNotMatch(NoComments(Text), /gh release /, Name);
  }
  const Release = NoComments(Job('release'));
  // Nothing deletes a release, an asset or a tag, pushes, or goes round the
  // CLI with a hand-made API call.
  assert.doesNotMatch(
    Code,
    /gh release delete|git push|git tag (?!--list)|gh api [^\n]*(-X|--method|-f |-F )/
  );
  assert.deepEqual(
    [...new Set([...Release.matchAll(/gh release ([a-z-]+)/g)].map((Match) => Match[1]))].sort(),
    ['create', 'edit', 'upload', 'view']
  );

  // A new release is always created as a draft...
  const Creates = [...Release.matchAll(/gh release create [^\n]*/g)].map((Match) => Match[0]);
  assert.equal(Creates.length, 2);
  for (const Create of Creates) assert.match(Create, / --draft \$PRERELEASE_FLAG /, Create);

  // ...the step that takes up an existing draft does not set the draft state
  // at all (--draft would pull a published release back to a draft)...
  const Steps = Helper.steps(Job('release'));
  const Draft = NoComments(Helper.stepNamed(Job('release'), 'Create or update draft release'));
  const Edits = [...Draft.matchAll(/gh release edit [^\n]*/g)].map((Match) => Match[0]);
  assert.equal(Edits.length, 1);
  assert.doesNotMatch(Edits[0], /--draft/);
  assert.ok(
    Draft.indexOf('"$IS_DRAFT" != "true"') < Draft.indexOf('gh release edit'),
    'the draft is edited before it is known to be one'
  );

  // ...the upload asks once more that it is a draft, right before it uploads...
  const Upload = NoComments(
    Helper.runScript(Helper.stepNamed(Job('release'), 'Upload release assets'))
  );
  const Asked = Upload.indexOf('--json isDraft');
  assert.ok(Asked >= 0 && Asked < Upload.indexOf('gh release upload'));

  // ...and publishing is the last step, and the only place a draft stops being one.
  const Publishing = Steps.filter((Step) => /--draft=false/.test(NoComments(Step)));
  assert.equal(Publishing.length, 1);
  assert.equal(Publishing[0], Steps.at(-1));
  assert.match(Steps.at(-1), /^ {6}- name: Publish release$/m);
  assert.match(Steps.at(-1), /^ {8}if: \$\{\{ env\.RELEASE_MODE == 'publish' \}\}$/m);
});

test('a pre-release is published without becoming "latest"; a stable release becomes it', () => {
  const Publish = Helper.stepNamed(Job('release'), 'Publish release');
  assert.match(Publish, /\*-\*\) gh release edit [^\n]*--draft=false --prerelease --latest=false/);
  assert.match(Publish, /\*\) gh release edit [^\n]*--draft=false --latest\b(?!=)/);
});

// --- release-meta -------------------------------------------------------------------

/** The outputs of "Resolve macOS variant" for what the calling workflow passed. */
function Resolve(t, Variant, Release) {
  const Dir = TempDir(t);
  const Env = {
    GITHUB_OUTPUT: path.join(Dir, 'output'),
    INPUT_VARIANT: Variant,
    INPUT_RELEASE: Release,
  };
  const Result = Helper.runJobStep(Job('release-meta'), 'Resolve macOS variant', {
    cwd: Dir,
    env: Env,
  });
  assert.equal(Result.status, 0, Result.output);
  return Outputs(Env);
}

test(
  'a release is made only for "draft" or "publish"; anything else only builds',
  { skip: CANNOT_RUN },
  (t) => {
    assert.deepEqual(EnvNames(Helper.stepNamed(Job('release-meta'), 'Resolve macOS variant'), 8), [
      'INPUT_VARIANT',
      'INPUT_RELEASE',
    ]);
    for (const [Asked, Mode, Releases] of [
      ['publish', 'publish', 'true'],
      ['draft', 'draft', 'true'],
      ['none', 'none', 'false'],
      // The inputs arrive as plain text, so a caller can pass anything.
      ['', 'none', 'false'],
      ['Publish', 'none', 'false'],
      ['publish ', 'none', 'false'],
    ]) {
      const Out = Resolve(t, 'unsigned', Asked);
      assert.equal(Out.release_mode, Mode, JSON.stringify(Asked));
      assert.equal(Out.should_release, Releases, JSON.stringify(Asked));
    }
  }
);

test(
  'a macOS build that is not the notarised one says so in the release notes',
  { skip: CANNOT_RUN },
  (t) => {
    assert.match(Resolve(t, 'unsigned', 'draft').variant_label, /^Unsigned build: /);
    assert.equal(Resolve(t, 'unsigned', 'draft').macos_variant, 'unsigned');
    assert.match(Resolve(t, 'signed', 'draft').variant_label, /^Signed but NOT notarized: /);
    assert.equal(Resolve(t, 'signed', 'draft').macos_variant, 'signed');
    // The usual build has nothing to say, and is also what an unknown variant becomes.
    for (const Variant of ['signed-notarized', '', 'notarized']) {
      const Out = Resolve(t, Variant, 'draft');
      assert.equal(Out.macos_variant, 'signed-notarized', JSON.stringify(Variant));
      assert.equal(Out.variant_label, '', JSON.stringify(Variant));
    }
  }
);

test(
  "the version, the tag and the product name come from the app's package.json",
  { skip: CANNOT_RUN },
  (t) => {
    for (const { Product, Package } of APPS) {
      const Dir = TempDir(t);
      fs.writeFileSync(
        path.join(Dir, 'package.json'),
        JSON.stringify({ name: Package, productName: Product, version: '3.2.1-beta.4' })
      );
      const Env = { ...NODE_ON_PATH, GITHUB_OUTPUT: path.join(Dir, 'output') };
      const Result = Helper.runJobStep(
        Job('release-meta'),
        'Read version and product name from package.json',
        {
          cwd: Dir,
          env: Env,
        }
      );
      assert.equal(Result.status, 0, Result.output);
      assert.deepEqual(Outputs(Env), {
        version: '3.2.1-beta.4',
        tag: 'v3.2.1-beta.4',
        product_name: Product,
      });
    }
  }
);

// --- preflight ----------------------------------------------------------------------

/**
 * Runs the preflight check in a scratch app repository at `Version`, against a
 * GitHub in the given state. `Tag: 'here'` or `'elsewhere'` puts the version's
 * tag on this commit or on another one. `Says` is what the checked-out
 * package.json says instead, for a version that needs no history of its own.
 * `Requirements` is the text of its update-requirements.json, if it has one.
 */
function Preflight(
  t,
  {
    Version = '1.2.0-beta.2',
    Says = null,
    Mode = 'publish',
    Part = 'server',
    Tag = null,
    Github = {},
    Pinned = false,
    Extra = {},
    Requirements = null,
  } = {}
) {
  const Dir = TempDir(t);
  const Head = AppRepo(Dir, Version, { Pinned });
  if (Requirements !== null) {
    fs.writeFileSync(path.join(Dir, 'update-requirements.json'), Requirements);
  }
  if (Says) {
    const File = path.join(Dir, 'package.json');
    const Package = JSON.parse(fs.readFileSync(File, 'utf8'));
    fs.writeFileSync(File, `${JSON.stringify({ ...Package, version: Says }, null, 2)}\n`);
  }
  const Sha = { here: Head, elsewhere: 'b'.repeat(40) }[Tag];
  const Gh = Helper.fakeGh(path.join(Dir, '.gh'), {
    tag: Sha ? { name: `v${Version}`, sha: Sha } : null,
    ...Github,
  });
  const Env = { ...RunnerEnv(Dir, Head, Gh), RELEASE_MODE: Mode, E2E: Part, ...Extra };
  const Result = Helper.runJobStep(
    Job('preflight'),
    'Check that this version can be released from this commit',
    {
      cwd: Dir,
      env: Env,
    }
  );
  return { ...Result, Gh, Head, Outputs: Outputs(Env) };
}

/** A release of that version as GitHub has it once it is out. */
const Published = (Version) => ({
  tag: `v${Version}`,
  draft: false,
  prerelease: Version.includes('-'),
  assets: [],
});

test("the preflight step is given the release mode and the app's part in the checks", () => {
  const Step = Helper.stepNamed(
    Job('preflight'),
    'Check that this version can be released from this commit'
  );
  assert.deepEqual(EnvNames(Step, 8), ['GH_TOKEN', 'RELEASE_MODE', 'E2E']);
  assert.match(Step, /^ {10}RELEASE_MODE: \$\{\{ inputs\.release \}\}$/m);
  assert.match(Step, /^ {10}E2E: \$\{\{ inputs\.e2e \}\}$/m);
});

test('a build-only run asks GitHub nothing and passes', { skip: CANNOT_RUN }, (t) => {
  for (const Mode of ['none', '']) {
    const Run = Preflight(t, { Mode, Tag: 'here', Github: { release: Published('1.2.0-beta.2') } });
    assert.equal(Run.status, 0, Run.output);
    assert.match(Run.output, /Build only: nothing is released/);
    assert.deepEqual(Run.Gh.calls(), []);
    assert.deepEqual(Run.Outputs, { prerelease: 'true' });
  }
  assert.deepEqual(Preflight(t, { Mode: 'none', Version: '1.2.0' }).Outputs, {
    prerelease: 'false',
  });
});

test('a version that is not out yet may be released', { skip: CANNOT_RUN }, (t) => {
  for (const Mode of ['draft', 'publish']) {
    const Run = Preflight(t, { Mode });
    assert.equal(Run.status, 0, Run.output);
    assert.match(Run.output, /v1\.2\.0-beta\.2 is not published yet\./);
    assert.deepEqual(Run.Gh.calls(), [
      `api repos/${REPO}/commits/tags/v1.2.0-beta.2`,
      `api repos/${REPO}/releases/tags/v1.2.0-beta.2`,
      `api repos/${REPO}/git/matching-refs/tags/v1.2.0-?per_page=100`,
    ]);
  }
});

test(
  'a version that is already published is refused, with what to do instead',
  { skip: CANNOT_RUN },
  (t) => {
    for (const Mode of ['draft', 'publish']) {
      const Run = Preflight(t, {
        Mode,
        Tag: 'here',
        Github: { release: Published('1.2.0-beta.2') },
      });
      assert.equal(Run.status, 1, Run.output);
      assert.match(
        Run.output,
        /^::error::v1\.2\.0-beta\.2 is already published, and a published release is never built again/m
      );
      assert.match(
        Run.output,
        /publish a new version: give this commit a new version number \(npm version <new> --no-git-tag-version, commit, push\) and run this again\./
      );
    }
  }
);

test('nothing passed to the run gets a published version through', { skip: CANNOT_RUN }, (t) => {
  // There used to be a "republish" input that did. Its old spellings are tried
  // here as what they are now: settings the script does not read.
  const Run = Preflight(t, {
    Tag: 'here',
    Github: { release: Published('1.2.0-beta.2') },
    Extra: { REPUBLISH: 'true', INPUT_REPUBLISH: 'true' },
  });
  assert.equal(Run.status, 1, Run.output);
  assert.match(Run.output, /already published/);
});

test(
  'a draft left by an earlier attempt does not stop the run that finishes it',
  { skip: CANNOT_RUN },
  (t) => {
    const Draft = { ...Published('1.2.0-beta.2'), draft: true };
    const Run = Preflight(t, { Github: { release: Draft } });
    assert.equal(Run.status, 0, Run.output);
    assert.match(Run.output, /is not published yet/);
    // The same when the tag was pushed by hand and is on this commit.
    assert.equal(Preflight(t, { Tag: 'here', Github: { release: Draft } }).status, 0);
    assert.equal(Preflight(t, { Tag: 'here' }).status, 0);
  }
);

test(
  'one version is one commit: a tag on another commit stops the release',
  { skip: CANNOT_RUN },
  (t) => {
    const Run = Preflight(t, { Tag: 'elsewhere' });
    assert.equal(Run.status, 1, Run.output);
    assert.match(
      Run.output,
      new RegExp(
        `^::error::Tag v1\\.2\\.0-beta\\.2 already exists at bbbbbbb, and this run would build ${Run.Head.slice(0, 7)}\\. One version is one commit: give this commit a new version number`,
        'm'
      )
    );
    // Whether or not a release was made from that other commit.
    const Out = Preflight(t, { Tag: 'elsewhere', Github: { release: Published('1.2.0-beta.2') } });
    assert.equal(Out.status, 1, Out.output);
    assert.match(Out.output, /Tag v1\.2\.0-beta\.2 already exists at bbbbbbb/);
  }
);

test('a question GitHub did not answer is not taken for a yes', { skip: CANNOT_RUN }, (t) => {
  const Down = Preflight(t, { Github: { failNext: 99 } });
  assert.equal(Down.status, 1, Down.output);
  assert.match(
    Down.output,
    /^::error::GitHub did not answer for repos\/Example\/App\/commits\/tags\/v1\.2\.0-beta\.2: /m
  );
  assert.doesNotMatch(Down.output, /is not published yet/);
  // One that answers at the third try is fine.
  const Slow = Preflight(t, { Github: { failNext: 2 } });
  assert.equal(Slow.status, 0, Slow.output);
  assert.match(Slow.output, /is not published yet/);
});

test(
  'a stable release is refused while shared/ is pinned off ShowTrak-Protocol main',
  { skip: CANNOT_RUN },
  (t) => {
    for (const Status of ['ahead', 'diverged']) {
      const Stable = Preflight(t, {
        Version: '1.2.0',
        Pinned: true,
        Github: { pinStatus: Status },
      });
      assert.equal(Stable.status, 1, Stable.output);
      assert.match(
        Stable.output,
        /^::error::shared\/ is pinned to ccccccc, which is not on ShowTrak-Protocol main\./m
      );
      // A pre-release may ship from a Protocol branch, and says that it does.
      const Beta = Preflight(t, { Pinned: true, Github: { pinStatus: Status } });
      assert.equal(Beta.status, 0, Beta.output);
      assert.match(
        Beta.output,
        /^::warning::shared\/ is pinned to ccccccc, which is not on ShowTrak-Protocol main\./m
      );
    }
    for (const Status of ['behind', 'identical']) {
      const Stable = Preflight(t, {
        Version: '1.2.0',
        Pinned: true,
        Github: { pinStatus: Status },
      });
      assert.equal(Stable.status, 0, Stable.output);
      assert.match(Stable.output, /shared\/ is at ccccccc, which is on ShowTrak-Protocol main\./);
      assert.equal(
        Stable.Gh.calls()[0],
        `api repos/ShowTrak/ShowTrak-Protocol/compare/main...${'c'.repeat(40)}`
      );
    }
  }
);

test(
  "a calling workflow that does not say the app's part in the checks is stopped",
  { skip: CANNOT_RUN },
  (t) => {
    // Every run, build-only ones too: the mistake would otherwise show up as
    // checks quietly skipped, or run against the wrong pair of apps.
    for (const Part of ['', 'timers', 'Server', 'server client']) {
      for (const Mode of ['none', 'publish']) {
        const Run = Preflight(t, { Part, Mode });
        assert.equal(Run.status, 1, `${JSON.stringify(Part)} ${Mode}: ${Run.output}`);
        assert.match(Run.output, /^::error::The calling workflow passed e2e: /m);
        assert.match(Run.output, /It has to be server, client or none/);
        assert.deepEqual(Run.Gh.calls(), []);
      }
    }
    for (const Part of ['server', 'client', 'none']) {
      assert.equal(Preflight(t, { Part, Mode: 'none' }).status, 0, Part);
    }
  }
);

// --- pre-release numbers ---------------------------------------------------------------
//
// Squirrel's launcher, which is what the Windows shortcuts run, starts the
// app-<version> folder that sorts last, and it compares the pre-release part
// as text with the dots taken out: "beta10" comes before "beta9", but after
// "beta09". So a pre-release is numbered beta01, beta02 ... beta99, and has to
// come after the earlier ones of its version in that order. The chains marked
// "measured" were installed and updated on Windows in December 2026.

const SPELLING = /number a pre-release with two digits and no dot, for example (\S+)\. /;
const ORDER =
  /would not come after (\S+) on Windows, .* or move to the next version number, for example (\S+)\.\n/;

/** Preflight for a version, in an app that has released these versions before. */
const AfterReleases = (t, Version, Released, Mode = 'publish') =>
  Preflight(t, {
    Says: Version,
    Mode,
    Github: { tags: Released.map((Earlier) => `v${Earlier}`) },
  });

test('pre-releases counted with two digits are released, in order', { skip: CANNOT_RUN }, (t) => {
  // Measured: every update was installed, and the shortcut started it.
  const Chain = [
    '3.38.0-beta.8',
    '3.39.0-beta01',
    '3.39.0-beta02',
    '3.39.0-beta09',
    '3.39.0-beta10',
    '3.39.0-beta99',
    '3.39.0',
    '3.40.0-beta01',
  ];
  // (The first one is what was already out.)
  Chain.slice(1).forEach((Version, Index) => {
    const Run = AfterReleases(t, Version, Chain.slice(0, Index + 1));
    assert.equal(Run.status, 0, `${Version}: ${Run.output}`);
    assert.ok(Run.output.includes(`v${Version} is not published yet.`), Run.output);
  });
  for (const Version of ['3.39.0-rc01', '3.39.0-alpha12', '10.0.0-beta01', '3.38.10-beta01']) {
    assert.equal(AfterReleases(t, Version, ['3.38.0']).status, 0, Version);
  }
  // Another word follows when it comes later as text, which rc after beta does.
  assert.equal(AfterReleases(t, '3.39.0-rc01', ['3.39.0-beta10']).status, 0);
});

test(
  'a pre-release in another spelling is refused, with the right one',
  { skip: CANNOT_RUN },
  (t) => {
    const Cases = [
      ['3.39.0-beta.1', '3.39.0-beta01'],
      ['3.39.0-beta.10', '3.39.0-beta10'],
      // Not a valid version. npm would publish it as beta.1.
      ['3.39.0-beta.01', '3.39.0-beta01'],
      ['3.39.0-beta1', '3.39.0-beta01'],
      ['3.39.0-rc.12', '3.39.0-rc12'],
      ['3.39.0-beta', '3.39.0-beta01'],
      ['3.39.0-beta00', '3.39.0-beta01'],
      ['3.39.0-beta100', '3.39.0-beta01'],
      ['3.39.0-beta01.2', '3.39.0-beta01'],
      // No word to carry over: the example says beta.
      ['3.39.0-10', '3.39.0-beta01'],
      // Build metadata is not part of the pre-release, and does not hide it.
      ['3.39.0-beta.2+build.11', '3.39.0-beta02'],
    ];
    for (const [Version, Right] of Cases) {
      for (const Mode of ['draft', 'publish']) {
        const Run = AfterReleases(t, Version, ['3.38.0', '3.38.0-beta.9'], Mode);
        assert.equal(Run.status, 1, `${Version} ${Mode}: ${Run.output}`);
        assert.equal(SPELLING.exec(Run.output)?.[1], Right, `${Version}: ${Run.output}`);
        assert.doesNotMatch(Run.output, ORDER);
      }
    }
    // The old spelling does not come back once a version has used the new one.
    const Mixed = AfterReleases(t, '3.39.0-rc.1', ['3.39.0-beta01']);
    assert.equal(Mixed.status, 1, Mixed.output);
    assert.equal(SPELLING.exec(Mixed.output)?.[1], '3.39.0-rc01', Mixed.output);
  }
);

test(
  'a version that began with beta.1 keeps that spelling, up to beta.9',
  { skip: CANNOT_RUN },
  (t) => {
    const Eight = [1, 2, 3, 4, 5, 6, 7, 8].map((Number) => `3.38.0-beta.${Number}`);
    const Nine = [...Eight, '3.38.0-beta.9'];
    assert.equal(AfterReleases(t, '3.38.0-beta.9', Eight).status, 0);
    assert.equal(AfterReleases(t, '3.38.0', Nine).status, 0);
    // Measured: 90 and 91 do come after 9 on Windows.
    assert.equal(AfterReleases(t, '3.38.0-beta.90', Nine).status, 0);

    const Cases = [
      // Measured: the update went in, and the shortcut kept starting beta.9.
      ['3.38.0-beta.10', Nine, '3.38.0-beta.9'],
      // Measured: Windows did not install it at all.
      ['3.38.0-beta01', Nine, '3.38.0-beta.9'],
      ['3.38.0-beta09', Eight, '3.38.0-beta.8'],
    ];
    for (const [Version, Released, Newer] of Cases) {
      const Run = AfterReleases(t, Version, Released);
      assert.equal(Run.status, 1, `${Version}: ${Run.output}`);
      assert.deepEqual(ORDER.exec(Run.output)?.slice(1), [Newer, '3.38.1-beta01'], Run.output);
      assert.doesNotMatch(Run.output, SPELLING);
    }
  }
);

test('a pre-release number does not go back', { skip: CANNOT_RUN }, (t) => {
  const Released = ['3.39.9-beta01', '3.39.9-beta03', '3.39.9-beta02'];
  const Run = AfterReleases(t, '3.39.9-beta02', ['3.39.9-beta01', '3.39.9-beta03']);
  assert.equal(Run.status, 1, Run.output);
  assert.deepEqual(ORDER.exec(Run.output)?.slice(1), ['3.39.9-beta03', '3.39.10-beta01']);
  // Its own tag is not an earlier release. Another version's are not looked at.
  assert.equal(AfterReleases(t, '3.39.9-beta03', Released).status, 0);
  assert.equal(AfterReleases(t, '3.39.10-beta01', Released).status, 0);

  // Said along with whatever else is wrong, not instead of it.
  const Both = Preflight(t, {
    Says: '3.38.0-beta.10',
    Github: { release: Published('3.38.0-beta.10'), tags: ['v3.38.0-beta.9'] },
  });
  assert.equal(Both.status, 1, Both.output);
  assert.match(Both.output, ORDER);
  assert.match(Both.output, /v3\.38\.0-beta\.10 is already published/);
});

test('a stable version has no pre-release number to check', { skip: CANNOT_RUN }, (t) => {
  for (const Version of ['3.38.0', '3.38.10', '10.20.30', '3.38.0+20261225', '3.38.0+build-12']) {
    const Run = AfterReleases(t, Version, ['3.38.0-beta.9']);
    assert.equal(Run.status, 0, `${Version}: ${Run.output}`);
    assert.ok(!Run.Gh.calls().some((Call) => Call.includes('matching-refs')), Version);
  }
});

test('a build-only run is not held to the pre-release number', { skip: CANNOT_RUN }, (t) => {
  for (const Mode of ['none', '']) {
    const Run = AfterReleases(t, '3.38.0-beta.10', ['3.38.0-beta.9'], Mode);
    assert.equal(Run.status, 0, Run.output);
    assert.match(Run.output, /Build only: nothing is released/);
    assert.doesNotMatch(Run.output, /::error::/);
    assert.deepEqual(Run.Gh.calls(), []);
  }
});

// --- the macOS updater manifest -----------------------------------------------------

/** Runs the manifest step over a fake artifact tree; `Files` is relative path -> content. */
function Manifest(t, Files, { Version = '2.0.0-beta.1', Product = 'ShowTrak Timers' } = {}) {
  const Dir = TempDir(t);
  const Artifacts = path.join(Dir, 'release-artifacts');
  fs.mkdirSync(Artifacts);
  for (const [Relative, Content] of Object.entries(Files)) {
    const Full = path.join(Artifacts, ...Relative.split('/'));
    fs.mkdirSync(path.dirname(Full), { recursive: true });
    fs.writeFileSync(Full, Content);
  }
  const Result = Helper.runJobStep(Job('release'), 'Generate macOS updater manifest', {
    cwd: Dir,
    env: { ...NODE_ON_PATH, RELEASE_VERSION: Version, RELEASE_PRODUCT_NAME: Product },
  });
  const Written = path.join(Artifacts, 'latest-mac.yml');
  return {
    ...Result,
    Artifacts,
    Text: fs.existsSync(Written) ? fs.readFileSync(Written, 'utf8') : null,
  };
}

test(
  "the manifest points at forge's macOS zip, renamed after the product and kept once",
  { skip: CANNOT_RUN },
  (t) => {
    for (const { Product } of APPS) {
      const Zip = `pretend zip bytes of ${Product}`;
      const Run = Manifest(
        t,
        {
          [`zip/darwin/arm64/${Product}-darwin-arm64-2.0.0-beta.1.zip`]: Zip,
          'squirrel.windows/x64/RELEASES': 'x',
        },
        { Product }
      );
      assert.equal(Run.status, 0, Run.output);

      // The name the updater downloads: a hyphen for the space, which GitHub
      // stores as it is. Forge's own name is gone: uploaded, GitHub would make
      // a dotted one of it, a second copy of the same zip on the release.
      const Canonical = `${Product.replace(' ', '-')}-darwin-arm64-2.0.0-beta.1.zip`;
      const Folder = path.join(Run.Artifacts, 'zip', 'darwin', 'arm64');
      assert.equal(fs.readFileSync(path.join(Folder, Canonical), 'utf8'), Zip);
      assert.deepEqual(fs.readdirSync(Folder), [Canonical]);

      const Sha = crypto.createHash('sha512').update(Zip).digest('base64');
      const Lines = Run.Text.split('\n');
      assert.deepEqual(Lines.slice(0, 7), [
        'version: 2.0.0-beta.1',
        'files:',
        `  - url: ${Canonical}`,
        `    sha512: ${Sha}`,
        `    size: ${Buffer.byteLength(Zip)}`,
        `path: ${Canonical}`,
        `sha512: ${Sha}`,
      ]);
      assert.match(Lines[7], /^releaseDate: '\d{4}-\d\d-\d\dT[\d:.]+Z'$/);
    }
  }
);

test(
  'the manifest prefers the Apple silicon zip when both architectures are built',
  { skip: CANNOT_RUN },
  (t) => {
    const Run = Manifest(
      t,
      {
        'zip/darwin/x64/ShowTrak Timers-darwin-x64-2.1.0.zip': 'intel',
        'zip/darwin/arm64/ShowTrak Timers-darwin-arm64-2.1.0.zip': 'apple',
      },
      { Version: '2.1.0' }
    );
    assert.equal(Run.status, 0, Run.output);
    assert.match(Run.Text, /url: ShowTrak-Timers-darwin-arm64-2\.1\.0\.zip/);
    assert.ok(Run.Text.includes(crypto.createHash('sha512').update('apple').digest('base64')));
    // The Intel zip is renamed the same way, so neither is stored under a dotted name.
    assert.deepEqual(fs.readdirSync(path.join(Run.Artifacts, 'zip', 'darwin', 'x64')), [
      'ShowTrak-Timers-darwin-x64-2.1.0.zip',
    ]);
    assert.deepEqual(fs.readdirSync(path.join(Run.Artifacts, 'zip', 'darwin', 'arm64')), [
      'ShowTrak-Timers-darwin-arm64-2.1.0.zip',
    ]);
  }
);

test('no manifest is written when there is no macOS build', { skip: CANNOT_RUN }, (t) => {
  const Run = Manifest(t, { 'squirrel.windows/x64/RELEASES': 'x' });
  assert.equal(Run.status, 0, Run.output);
  assert.equal(Run.Text, null);
});

test('the manifest step stops when it is not told the product name', { skip: CANNOT_RUN }, (t) => {
  const Run = Manifest(
    t,
    { 'zip/darwin/arm64/App-darwin-arm64-2.0.0.zip': 'zip' },
    { Product: '' }
  );
  assert.notEqual(Run.status, 0);
  assert.match(Run.output, /RELEASE_VERSION and RELEASE_PRODUCT_NAME env vars are required/);
  assert.equal(Run.Text, null);
});

// --- which Clients a Server supports ------------------------------------------------

/** The Client's releases as GitHub lists them: 'v3.31.0' or, a pre-release, 'v3.32.0-beta01'. */
const ClientReleases = (...Tags) =>
  Tags.map((Tag) => ({ tag_name: Tag, draft: false, prerelease: Tag.includes('-') }));
const CLIENTS = ClientReleases(
  'v3.33.0-beta01',
  'v3.32.1',
  'v3.32.0',
  'v3.31.0',
  'v3.31.0-beta.3',
  'v3.30.0',
  'v3.29.1',
  'v3.9.0'
);
const Minimum = (Version) => JSON.stringify({ minimumClientVersion: Version });

/** A preflight of a Server that says which Clients it supports. */
function ServerSupporting(t, Requirements, { Version = '1.2.0', ...Rest } = {}) {
  return Preflight(t, {
    Version,
    Requirements,
    Github: { clientReleases: CLIENTS },
    ...Rest,
  });
}

test(
  'a Server supports the newest three minor versions of the Client, no older ones',
  { skip: CANNOT_RUN },
  (t) => {
    const Right = ServerSupporting(t, Minimum('3.30.0'));
    assert.equal(Right.status, 0, Right.output);
    assert.match(
      Right.output,
      /Supports Clients from 3\.30\.0 \(published: 3\.32\.0, 3\.31\.0, 3\.30\.0\)/
    );

    const Old = ServerSupporting(t, Minimum('3.29.0'));
    assert.equal(Old.status, 1, Old.output);
    assert.match(Old.output, /^::error::.*Raise minimumClientVersion to 3\.30\.0 /m);
    // Compared as numbers: 3.9 is older than 3.30.
    assert.equal(ServerSupporting(t, Minimum('3.9.0')).status, 1);
  }
);

test(
  'a pre-release Server counts the pre-releases of the Client, a stable one does not',
  { skip: CANNOT_RUN },
  (t) => {
    const Beta = ServerSupporting(t, Minimum('3.30.0'), { Version: '1.2.0-beta.2' });
    assert.equal(Beta.status, 1, Beta.output);
    assert.match(Beta.output, /Raise minimumClientVersion to 3\.31\.0 /);
    assert.equal(ServerSupporting(t, Minimum('3.31.0'), { Version: '1.2.0-beta.2' }).status, 0);
  }
);

test('a Server cannot need a Client that is not out yet', { skip: CANNOT_RUN }, (t) => {
  const Run = ServerSupporting(t, Minimum('3.33.0'));
  assert.equal(Run.status, 1, Run.output);
  assert.match(Run.output, /the newest published one is 3\.32: /);
});

test('a minimum that does not say a minor version is refused', { skip: CANNOT_RUN }, (t) => {
  for (const Text of [Minimum('3.30'), Minimum('3.30.2'), Minimum('v3.30.0'), '{}', 'not json']) {
    const Run = ServerSupporting(t, Text);
    assert.equal(Run.status, 1, `${Text}: ${Run.output}`);
    assert.match(Run.output, /::error::update-requirements\.json has to name the oldest Client/);
  }
});

test('Client releases that cannot be read stop the release', { skip: CANNOT_RUN }, (t) => {
  const None = ServerSupporting(t, Minimum('3.30.0'), { Github: { clientReleases: [] } });
  assert.equal(None.status, 1, None.output);
  assert.match(None.output, /No published ShowTrak Client release was found/);
});

test('an app that supports no Clients of its own is asked nothing', { skip: CANNOT_RUN }, (t) => {
  // A Server from before the rule has no file; the file means nothing elsewhere.
  for (const Options of [{ Requirements: null }, { Part: 'none' }, { Part: 'client' }]) {
    const Run = ServerSupporting(t, Minimum('3.1.0'), Options);
    assert.equal(Run.status, 0, Run.output);
    assert.ok(!Run.Gh.calls().some((Call) => Call.includes('ShowTrakClient')));
  }
});

// --- the release job, run -----------------------------------------------------------

/** What `npm run make` leaves on the four runners, as the release job downloads it. */
function Artifacts(Workspace, Version, { Product, Package }) {
  const Underscored = Package.replace('-', '_');
  const Files = [
    `zip/darwin/arm64/${Product}-darwin-arm64-${Version}.zip`,
    `zip/linux/x64/${Product}-linux-x64-${Version}.zip`,
    `zip/linux/arm64/${Product}-linux-arm64-${Version}.zip`,
    `deb/x64/${Package}_${Version.replace('-', '~')}_amd64.deb`,
    `deb/arm64/${Package}_${Version.replace('-', '~')}_arm64.deb`,
    `rpm/x64/${Package}-${Version.replace('-', '.')}-1.x86_64.rpm`,
    `rpm/arm64/${Package}-${Version.replace('-', '.')}-1.arm64.rpm`,
    'squirrel.windows/x64/RELEASES',
    `squirrel.windows/x64/${Product}-${Version} Setup.exe`,
    `squirrel.windows/x64/${Underscored}-${Version.replace(/-([a-z]+)\./, '-$1')}-full.nupkg`,
    // A Finder leftover is not part of a release.
    'zip/darwin/.DS_Store',
  ];
  for (const Relative of Files) {
    const Full = path.join(Workspace, 'release-artifacts', ...Relative.split('/'));
    fs.mkdirSync(path.dirname(Full), { recursive: true });
    fs.writeFileSync(Full, `built: ${Relative}`);
  }
}

/** The assets a release of that version has on GitHub: the eleven the apps' releases have. */
function AssetNames(Version, { Product, Package }) {
  const Dotted = Product.replace(' ', '.');
  const Flat = Version.replace('-', '.');
  return [
    'RELEASES',
    `${Product.replace(' ', '-')}-darwin-arm64-${Version}.zip`,
    `${Dotted}-${Version}.Setup.exe`,
    `${Dotted}-linux-arm64-${Version}.zip`,
    `${Dotted}-linux-x64-${Version}.zip`,
    'latest-mac.yml',
    `${Package}-${Flat}-1.arm64.rpm`,
    `${Package}-${Flat}-1.x86_64.rpm`,
    `${Package}_${Flat}_amd64.deb`,
    `${Package}_${Flat}_arm64.deb`,
    `${Package.replace('-', '_')}-${Version.replace(/-([a-z]+)\./, '-$1')}-full.nupkg`,
  ].sort();
}

/**
 * The release job of a run for `Version`: a scratch workspace with the
 * checkout and the downloaded artifacts in it, a GitHub in the given state,
 * and `Run()`, which runs the job's steps in order the way the runner does and
 * stops at the first one that fails. `Before` maps a step's name to something
 * that happens on GitHub just before that step.
 */
function ReleaseJob(
  t,
  {
    Version = '1.2.0-beta.2',
    Mode = 'publish',
    App = APPS[0],
    Label = '',
    Github = {},
    TagPushed = false,
    Before = {},
  } = {}
) {
  const Dir = TempDir(t);
  const Head = AppRepo(Dir, Version, App);
  if (TagPushed) Git(Dir, 'tag', `v${Version}`);
  Artifacts(Dir, Version, App);
  const Gh = Helper.fakeGh(path.join(Dir, '.gh'), {
    tag: TagPushed ? { name: `v${Version}`, sha: Head } : null,
    ...Github,
  });
  const Text = Job('release');
  const Env = {
    ...RunnerEnv(Dir, Head, Gh),
    RELEASE_TAG: `v${Version}`,
    RELEASE_VERSION: Version,
    RELEASE_PRODUCT_NAME: App.Product,
    RELEASE_VARIANT_LABEL: Label,
    RELEASE_MODE: Mode,
    RELEASE_REPO: REPO,
  };
  // The job's own env block is what the steps get: a name added there and not
  // here would make these runs differ from the real one.
  assert.deepEqual(
    EnvNames(Text, 4).sort(),
    ['GH_TOKEN', ...Object.keys(Env).filter((Name) => Name.startsWith('RELEASE_'))].sort()
  );
  const Run = () => {
    const Log = [];
    for (const Step of Helper.steps(Text)) {
      const Name = /^ {6}- name: (.+)$/m.exec(Step)[1];
      // Checkout and download are actions: the workspace above is their result.
      if (Helper.runScript(Step) === null) continue;
      const Condition = Helper.scalar(Step, 8, 'if');
      if (Condition && !Helper.evaluate(Condition, { env: Env })) {
        Log.push({ Name, Skipped: true });
        continue;
      }
      if (Before[Name]) Before[Name](Gh);
      const Result = Helper.runJobStep(Text, Name, { cwd: Dir, env: Env });
      Log.push({ Name, ...Result });
      if (Result.status !== 0) break;
    }
    return Log;
  };
  return { Dir, Head, Gh, Run, Version, App };
}

const Passed = (Log) => {
  for (const Step of Log) {
    if (!Step.Skipped) assert.equal(Step.status, 0, `${Step.Name}:\n${Step.output}`);
  }
};
/** The gh commands a run made, as "release view", "release create" and so on. */
const Commands = (Gh) => Gh.calls().map((Call) => Call.split(' ').slice(0, 2).join(' '));
const NOTES_BETA = [
  '## Changes',
  '',
  '- Add the second thing',
  '- Fix the first thing',
  '',
  `**Full changelog**: https://github.com/${REPO}/compare/v1.2.0-beta.1...v1.2.0-beta.2`,
  '',
].join('\n');

test(
  'a new version is drafted, filled with every file and only then published',
  { skip: CANNOT_RELEASE },
  (t) => {
    for (const App of APPS) {
      const Trial = ReleaseJob(t, { App });
      const Log = Trial.Run();
      Passed(Log);
      assert.deepEqual(
        Log.map((Step) => Step.Name),
        [
          'Generate macOS updater manifest',
          'Add what the update needs',
          'Build release notes',
          'Create or update draft release',
          'Upload release assets',
          'Publish release',
        ]
      );
      assert.deepEqual(Commands(Trial.Gh), [
        'release view',
        'release create',
        'release view',
        'release upload',
        'release edit',
      ]);
      const Calls = Trial.Gh.calls();
      assert.equal(
        Calls[1],
        `release create v1.2.0-beta.2 --repo ${REPO} --draft --prerelease --target ${Trial.Head} --title v1.2.0-beta.2 - ${App.Product} --notes-file release-notes.md`
      );
      assert.match(Calls[3], / --repo Example\/App --clobber$/);
      assert.equal(
        Calls[4],
        `release edit v1.2.0-beta.2 --repo ${REPO} --draft=false --prerelease --latest=false`
      );

      const { release: Release, tag: Tag, changedPublished: Changed } = Trial.Gh.state();
      assert.equal(Release.draft, false);
      assert.equal(Release.published, 1);
      assert.equal(Release.prerelease, true);
      assert.equal(Release.latest, false);
      assert.equal(Release.title, `v1.2.0-beta.2 - ${App.Product}`);
      assert.equal(Release.notes, NOTES_BETA);
      assert.deepEqual(
        Release.assets.map((Asset) => Asset.name).sort(),
        AssetNames('1.2.0-beta.2', App)
      );
      // Publishing is what creates the tag, on the commit that was built.
      assert.deepEqual(Tag, { name: 'v1.2.0-beta.2', sha: Trial.Head });
      assert.deepEqual(Changed, []);
    }
  }
);

test(
  'what the update needs is published with it, as it is in the repository',
  { skip: CANNOT_RELEASE },
  (t) => {
    const Trial = ReleaseJob(t);
    const Text = '{ "minimumClientVersion": "3.30.0" }\n';
    fs.writeFileSync(path.join(Trial.Dir, 'update-requirements.json'), Text);
    Passed(Trial.Run());
    const Asset = Trial.Gh.state().release.assets.find(
      ({ name: Name }) => Name === 'update-requirements.json'
    );
    assert.equal(fs.readFileSync(path.resolve(Trial.Dir, Asset.from), 'utf8'), Text);
  }
);

test(
  'a requirements file that is not JSON stops the release before it is drafted',
  { skip: CANNOT_RELEASE },
  (t) => {
    const Trial = ReleaseJob(t);
    fs.writeFileSync(path.join(Trial.Dir, 'update-requirements.json'), 'not json');
    assert.notEqual(Trial.Run().at(-1).status, 0);
    assert.deepEqual(Commands(Trial.Gh), []);
  }
);

test(
  'with "draft" the release is left a draft and no tag is made',
  { skip: CANNOT_RELEASE },
  (t) => {
    const Trial = ReleaseJob(t, { Mode: 'draft' });
    const Log = Trial.Run();
    Passed(Log);
    assert.deepEqual(Log.at(-1), { Name: 'Publish release', Skipped: true });
    assert.deepEqual(Commands(Trial.Gh), [
      'release view',
      'release create',
      'release view',
      'release upload',
    ]);
    const { release: Release, tag: Tag } = Trial.Gh.state();
    assert.equal(Release.draft, true);
    assert.equal(Tag, null);
    assert.deepEqual(
      Release.assets.map((Asset) => Asset.name).sort(),
      AssetNames('1.2.0-beta.2', APPS[0])
    );
  }
);

test(
  'a draft left by an earlier attempt is taken up and finished',
  { skip: CANNOT_RELEASE },
  (t) => {
    // The earlier attempt was of another commit, and stopped half way through
    // its upload.
    const Earlier = {
      tag: 'v1.2.0-beta.2',
      draft: true,
      prerelease: true,
      target: 'a'.repeat(40),
      title: 'v1.2.0-beta.2 - ShowTrak Server',
      notes: 'the notes of the earlier attempt',
      assets: [
        { name: 'RELEASES', size: 1 },
        { name: 'ShowTrak.Server-1.2.0-beta.2.Setup.exe', size: 2 },
        { name: 'showtrak-server_1.2.0.beta.2_amd64.deb', size: 3 },
        { name: 'ShowTrak-Server-darwin-arm64-1.2.0-beta.2.zip', size: 4 },
      ],
    };
    const Trial = ReleaseJob(t, { Github: { release: Earlier } });
    Passed(Trial.Run());
    assert.deepEqual(Commands(Trial.Gh), [
      'release view',
      'release view',
      'release edit',
      'release view',
      'release upload',
      'release edit',
    ]);
    // The draft is pointed at this commit and given this run's notes, and its
    // draft state is not mentioned: there is no second release, and nothing
    // that could turn a published one back into a draft.
    assert.equal(
      Trial.Gh.calls()[2],
      `release edit v1.2.0-beta.2 --repo ${REPO} --prerelease --target ${Trial.Head} --title v1.2.0-beta.2 - ShowTrak Server --notes-file release-notes.md`
    );
    const { release: Release, tag: Tag, changedPublished: Changed } = Trial.Gh.state();
    assert.equal(Release.draft, false);
    assert.equal(Release.published, 1);
    assert.equal(Release.target, Trial.Head);
    assert.equal(Release.notes, NOTES_BETA);
    assert.deepEqual(Tag, { name: 'v1.2.0-beta.2', sha: Trial.Head });
    // Every file is this run's: the four that were there have been replaced.
    assert.deepEqual(
      Release.assets.map((Asset) => Asset.name).sort(),
      AssetNames('1.2.0-beta.2', APPS[0])
    );
    for (const Asset of Release.assets)
      assert.ok(Asset.from, `${Asset.name} is the earlier attempt's`);
    assert.deepEqual(Changed, []);
  }
);

test(
  'a version that is already published is left exactly as it is',
  { skip: CANNOT_RELEASE },
  (t) => {
    // The preflight job refuses this run. If the release job is reached all the
    // same (the version went out while this run was building), it stops before
    // it writes anything.
    const Out = {
      ...Published('1.2.0-beta.2'),
      target: 'a'.repeat(40),
      title: 'v1.2.0-beta.2 - ShowTrak Server',
      notes: 'the notes it went out with',
      assets: [{ name: 'RELEASES', size: 1 }],
    };
    for (const Mode of ['draft', 'publish']) {
      const Trial = ReleaseJob(t, {
        Mode,
        Github: { release: Out, tag: { name: 'v1.2.0-beta.2', sha: 'a'.repeat(40) } },
      });
      const Log = Trial.Run();
      assert.equal(Log.at(-1).Name, 'Create or update draft release');
      assert.equal(Log.at(-1).status, 1, Log.at(-1).output);
      assert.match(
        Log.at(-1).output,
        /^::error::Release v1\.2\.0-beta\.2 is already published, and a published release is never changed\. Nothing was uploaded\./m
      );
      assert.match(
        Log.at(-1).output,
        /give the commit a new version number and run this again\.$/m
      );
      assert.deepEqual(Commands(Trial.Gh), ['release view', 'release view']);
      const State = Trial.Gh.state();
      assert.deepEqual(State.release, Out);
      assert.deepEqual(State.changedPublished, []);
    }
  }
);

test(
  'a release published while its files were being prepared gets none of them',
  { skip: CANNOT_RELEASE },
  (t) => {
    const Trial = ReleaseJob(t, {
      Before: {
        // Somebody presses "Publish" on the draft between the two steps.
        'Upload release assets': (Gh) =>
          Gh.update((State) => {
            State.release.draft = false;
          }),
      },
    });
    const Log = Trial.Run();
    assert.equal(Log.at(-1).Name, 'Upload release assets');
    assert.equal(Log.at(-1).status, 1, Log.at(-1).output);
    assert.match(
      Log.at(-1).output,
      /^::error::Release v1\.2\.0-beta\.2 is not a draft \(any more\), and a published release is never changed\. Nothing was uploaded\.$/m
    );
    assert.deepEqual(Commands(Trial.Gh), ['release view', 'release create', 'release view']);
    const State = Trial.Gh.state();
    assert.deepEqual(State.release.assets, []);
    assert.deepEqual(State.changedPublished, []);
  }
);

test(
  'a stable version is published as the latest release, with notes since the last stable one',
  { skip: CANNOT_RELEASE },
  (t) => {
    const Trial = ReleaseJob(t, { Version: '1.2.0' });
    Passed(Trial.Run());
    const Calls = Trial.Gh.calls();
    assert.equal(
      Calls[1],
      `release create v1.2.0 --repo ${REPO} --draft --target ${Trial.Head} --title v1.2.0 - ShowTrak Server --notes-file release-notes.md`
    );
    assert.equal(Calls.at(-1), `release edit v1.2.0 --repo ${REPO} --draft=false --latest`);
    const { release: Release } = Trial.Gh.state();
    assert.equal(Release.prerelease, false);
    assert.equal(Release.latest, true);
    // Everything since v1.1.0, not since its own last beta, and without the
    // version-bump commits.
    assert.equal(
      Release.notes,
      [
        '## Changes',
        '',
        '- Add the second thing',
        '- Fix the first thing',
        '- Add the first thing',
        '',
        `**Full changelog**: https://github.com/${REPO}/compare/v1.1.0...v1.2.0`,
        '',
      ].join('\n')
    );
    assert.deepEqual(
      Release.assets.map((Asset) => Asset.name).sort(),
      AssetNames('1.2.0', APPS[0])
    );
  }
);

test('a tag pushed by hand is used as it is, and never moved', { skip: CANNOT_RELEASE }, (t) => {
  const Trial = ReleaseJob(t, { TagPushed: true });
  Passed(Trial.Run());
  // --verify-tag and no --target: the release is made for the tag that exists.
  assert.equal(
    Trial.Gh.calls()[1],
    `release create v1.2.0-beta.2 --repo ${REPO} --verify-tag --draft --prerelease --title v1.2.0-beta.2 - ShowTrak Server --notes-file release-notes.md`
  );
  assert.deepEqual(Trial.Gh.state().tag, { name: 'v1.2.0-beta.2', sha: Trial.Head });
  // The notes are the same as without the tag: it is left out of the search
  // for the previous release.
  assert.equal(Trial.Gh.state().release.notes, NOTES_BETA);
});

test(
  'a build that is not the notarised one is called out at the top of the notes',
  { skip: CANNOT_RELEASE },
  (t) => {
    const Label =
      'Unsigned build: macOS will refuse to open this without an explicit Gatekeeper override.';
    const Trial = ReleaseJob(t, { Mode: 'draft', Label });
    Passed(Trial.Run());
    assert.equal(Trial.Gh.state().release.notes, `> [!WARNING]\n> ${Label}\n\n${NOTES_BETA}`);
  }
);

test(
  'in a repository with immutable releases the same steps work, and a second run changes nothing',
  { skip: CANNOT_RELEASE },
  (t) => {
    // With the setting on, GitHub locks the files and the tag of a release at
    // the moment it is published (the stand-in refuses what GitHub refuses).
    // Everything the job does to a release happens before that moment.
    const Trial = ReleaseJob(t, { Github: { immutable: true } });
    Passed(Trial.Run());
    const First = Trial.Gh.state();
    assert.equal(First.release.draft, false);
    assert.deepEqual(
      First.release.assets.map((Asset) => Asset.name).sort(),
      AssetNames('1.2.0-beta.2', APPS[0])
    );

    // The job again, as a re-run of it would be: it stops at its first look.
    const Log = Trial.Run();
    assert.equal(Log.at(-1).Name, 'Create or update draft release');
    assert.equal(Log.at(-1).status, 1);
    assert.match(
      Log.at(-1).output,
      /is already published, and a published release is never changed/
    );
    const Second = Trial.Gh.state();
    assert.deepEqual(Second.release, First.release);
    assert.deepEqual(Second.tag, First.tag);
    assert.deepEqual(Second.changedPublished, []);
  }
);
