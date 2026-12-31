// Spec helper for .github/workflows/electron-release.yml, the release pipeline
// the desktop apps call. Three things:
//
//   - the workflow read as text: its jobs, their steps and each step's script.
//     Parsed crudely, by indentation: the file is ours and Prettier-formatted,
//     so that is enough and no YAML dependency is needed;
//   - a small evaluator for the `${{ }}` conditions that decide whether a job
//     runs, so a spec can ask "does the release job run when e2e failed?"
//     instead of matching the condition's text;
//   - a way to run a step's script for real, the way the runner does, against a
//     stand-in for the GitHub CLI: a program named gh, first on the PATH, that
//     records what it is asked to do and answers from a state file like GitHub
//     would. Nothing is ever sent to GitHub, so the steps that create, fill and
//     publish a release can be run as often as the specs like.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const WORKFLOW_FILE = path.join(
  __dirname,
  '..',
  '..',
  '.github',
  'workflows',
  'electron-release.yml'
);

function readWorkflow(file = WORKFLOW_FILE) {
  return fs.readFileSync(file, 'utf8');
}

// --- the workflow as text ---------------------------------------------------------------

/** Job id -> the job's text, for the jobs under `jobs:` (two-space indent). */
function jobs(workflow) {
  const body = workflow.slice(workflow.indexOf('\njobs:\n') + 7);
  const out = new Map();
  let name = null;
  for (const line of body.split('\n')) {
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      name = header[1];
      out.set(name, '');
    } else if (name) {
      out.set(name, `${out.get(name)}${line}\n`);
    }
  }
  return out;
}

/** A job's steps, each as its own text. */
function steps(jobText) {
  return jobText.split(/\n(?= {6}- )/).filter((step) => /^ {6}- /.test(step.replace(/^\n/, '')));
}

/** The step of a job with this name. */
function stepNamed(jobText, name) {
  return steps(jobText).find((step) =>
    new RegExp(`^ {6}- name: ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(step)
  );
}

/** The `needs:` of a job, as a list. */
function needs(jobText) {
  const match = /^ {4}needs:\s*(\[[^\]]*\]|\S+)\s*$/m.exec(jobText);
  if (!match) return [];
  return match[1]
    .replace(/[[\]]/g, '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
}

/** A step's script: the block under `run: |`, or the command after `run:`. */
function runScript(stepText) {
  const block = /^( {8})run: \|\n((?:\1 {2}.*\n|\s*\n)*)/m.exec(`${stepText}\n`);
  if (block) {
    return block[2]
      .split('\n')
      .map((line) => line.replace(/^ {10}/, ''))
      .join('\n');
  }
  const single = /^ {8}run: (.+)$/m.exec(stepText);
  return single ? `${single[1]}\n` : null;
}

/** The value of a one-line or folded (`>-`) key of a job or step, as one line. */
function scalar(text, indent, key) {
  const pad = ' '.repeat(indent);
  const folded = new RegExp(`^${pad}${key}: >-\\n((?:${pad} +.*\\n)+)`, 'm').exec(`${text}\n`);
  if (folded) {
    return folded[1]
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join(' ');
  }
  const single = new RegExp(`^${pad}${key}: (.+)$`, 'm').exec(text);
  return single ? single[1].trim() : null;
}

// --- conditions -------------------------------------------------------------------------

/**
 * Evaluates a GitHub Actions expression (with or without its `${{ }}`) for the
 * small part of the language these workflows use: `&&`, `||`, `!`, `==`, `!=`,
 * brackets, strings, and the contexts given. A hyphenated name such as
 * `needs.release-meta.result` is read as a property path, not a subtraction.
 * @param {string} expression
 * @param {{ needs?: object, inputs?: object, github?: object, env?: object, cancelled?: boolean }} context
 */
function evaluate(expression, context = {}) {
  const source = String(expression)
    .trim()
    .replace(/^\$\{\{/, '')
    .replace(/\}\}$/, '')
    // Strings first, so nothing inside one is taken for a name.
    .split(/('(?:[^']|'')*')/)
    .map((part, index) =>
      index % 2
        ? JSON.stringify(part.slice(1, -1).replace(/''/g, "'"))
        : part
            .replace(/\b(needs|inputs|github|env)((?:\.[A-Za-z0-9_-]+)+)/g, (_, root, rest) =>
              rest
                .slice(1)
                .split('.')
                .reduce((code, name) => `${code}?.[${JSON.stringify(name)}]`, root)
            )
            .replace(/\bcancelled\(\)/g, '__cancelled')
    )
    .join('');
  if (
    /[^\s\w.?[\]"'()!&|=,-]|\b(?:success|failure|always)\(\)/.test(source.replace(/"[^"]*"/g, ''))
  ) {
    throw new Error(`release-workflow helper cannot evaluate: ${expression}`);
  }
  return vm.runInNewContext(source, {
    needs: context.needs || {},
    inputs: context.inputs || {},
    github: context.github || {},
    env: context.env || {},
    __cancelled: Boolean(context.cancelled),
  });
}

// --- running a step ---------------------------------------------------------------------

/** The major version of the bash the scripts would run under here, or 0. */
function bashMajor() {
  const probe = spawnSync('bash', ['-c', 'echo "${BASH_VERSINFO[0]}"'], { encoding: 'utf8' });
  return probe.status === 0 ? Number(probe.stdout.trim()) || 0 : 0;
}

function has(command) {
  return spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).status === 0;
}

/**
 * Why a step's script cannot be run on this machine, or null when it can. The
 * runner has bash 5, git and jq. Most of the scripts are happy with any bash;
 * the release job's are not: they use mapfile, an associative array, and a
 * `case` inside `$( )`, none of which the bash 3.2 that macOS ships can run.
 * Pass `bash4` for a spec that runs them.
 * @param {{ bash4?: boolean }} [needs]
 */
function cannotRunSteps({ bash4 = false } = {}) {
  if (process.platform === 'win32') return 'the release steps are bash scripts for a Linux runner';
  const major = bashMajor();
  if (major === 0) return 'the release steps need bash, which is not installed here';
  if (bash4 && major < 4) {
    return `the release job's scripts need bash 4 or newer, as on the runner (this machine has ${major})`;
  }
  for (const command of ['git', 'jq']) {
    if (!has(command)) return `the release steps need ${command}, which is not installed here`;
  }
  return null;
}

// The stand-in for the GitHub CLI. It keeps one release and one tag in a JSON
// state file and answers the few commands the workflow uses the way GitHub
// does, including the refusals: no second release for a tag, no upload over a
// file of the same name without --clobber, two files of one name in one upload,
// and (with `immutable` set) no change to the files or the tag of a release
// that has been published. Anything it does not know fails the step.
const FAKE_GH = String.raw`
const fs = require('node:fs');
const path = require('node:path');

const stateFile = process.env.FAKE_GH_STATE;
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const args = process.argv.slice(2);
state.calls.push(args);
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
const die = (message, code = 1) => {
  save();
  process.stderr.write(message + '\n');
  process.exit(code);
};
const done = (text) => {
  save();
  if (text !== undefined) process.stdout.write(text + '\n');
  process.exit(0);
};

// Flags with a value, flags without, and what is left (positional).
const VALUED = new Set(['--repo', '--json', '-q', '--jq', '--target', '--title', '--notes-file']);
const flags = {};
const rest = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (VALUED.has(arg)) flags[arg] = args[++i];
  else if (arg.startsWith('--')) {
    const [name, value] = arg.split('=');
    flags[name] = value === undefined ? true : value;
  } else rest.push(arg);
}
const bool = (name) => (flags[name] === undefined ? undefined : flags[name] !== 'false');

if (state.failNext > 0) {
  state.failNext -= 1;
  die('gh: Server Error (HTTP 502)');
}

const [group, verb, tag] = rest;
if (group === 'api') {
  const route = rest[1];
  let match;
  if ((match = /^repos\/[^/]+\/[^/]+\/compare\/main\.\.\.([0-9a-f]+)$/.exec(route))) {
    done(JSON.stringify({ status: state.pinStatus || 'behind' }));
  }
  if ((match = /^repos\/[^/]+\/[^/]+\/commits\/tags\/(.+)$/.exec(route))) {
    if (state.tag && state.tag.name === match[1]) done(JSON.stringify({ sha: state.tag.sha }));
    die('gh: No commit found for the ref ' + match[1] + ' (HTTP 422)');
  }
  if ((match = /^repos\/[^/]+\/[^/]+\/git\/matching-refs\/tags\/(.+)\?per_page=100$/.exec(route))) {
    // Every tag that starts with that text, and an empty list when none does.
    const names = [...state.tags, ...(state.tag ? [state.tag.name] : [])];
    const found = [...new Set(names)].filter((name) => name.startsWith(match[1]));
    done(JSON.stringify(found.map((name) => ({ ref: 'refs/tags/' + name }))));
  }
  if (route === 'repos/ShowTrak/ShowTrakClient/releases?per_page=100') {
    done(JSON.stringify(state.clientReleases || []));
  }
  if ((match = /^repos\/[^/]+\/[^/]+\/releases\/tags\/(.+)$/.exec(route))) {
    // Only a published release is found by its tag: a draft is not visible here.
    const release = state.release;
    if (release && !release.draft && release.tag === match[1]) {
      done(JSON.stringify({ tag_name: release.tag, draft: false, prerelease: release.prerelease }));
    }
    die('gh: Not Found (HTTP 404)');
  }
  die('fake gh: unexpected api call: ' + route, 97);
}

if (group !== 'release') die('fake gh: unexpected command: ' + args.join(' '), 97);
const release = state.release && state.release.tag === tag ? state.release : null;
const locked = () => release && !release.draft && state.immutable;

if (verb === 'view') {
  if (!release) die('release not found');
  if (flags['--json'] === 'isDraft') done(String(release.draft));
  done(release.title + '\n' + (release.draft ? 'Draft' : 'Published'));
}

if (verb === 'create') {
  if (release && !release.draft) die('HTTP 422: Validation Failed\nRelease.tag_name already exists');
  // GitHub would accept this and keep two drafts for one tag, which is never
  // what the workflow means to do, so the stand-in refuses it loudly.
  if (release) die('fake gh: there is already a draft for ' + tag + '; a second one is a mistake', 97);
  if (flags['--verify-tag'] && !(state.tag && state.tag.name === tag)) {
    die('tag ' + tag + " doesn't exist in the repo; aborting due to --verify-tag flag");
  }
  state.release = {
    tag,
    draft: bool('--draft') === true,
    prerelease: bool('--prerelease') === true,
    latest: undefined,
    target: flags['--target'] || null,
    title: flags['--title'],
    notes: flags['--notes-file'] ? fs.readFileSync(flags['--notes-file'], 'utf8') : '',
    assets: [],
  };
  if (!state.release.draft) publish(state.release);
  done('https://github.com/' + flags['--repo'] + '/releases/tag/' + tag);
}

// The name GitHub gives an uploaded file, as the GitHub CLI works it out for
// --clobber (sanitizeFileName in its release upload command): every run of
// characters other than letters, digits, '-', '_', '+' and '@' becomes one dot.
// It is what the apps' releases show: the space in forge's zip and Setup.exe
// names and the '~' in a .deb's pre-release version both come back as dots.
function storedName(name) {
  return name
    .replace(/[^A-Za-z0-9\-_+@]+/g, '.')
    .replace(/\.{2,}/g, '.')
    .replace(/^\.+|\.+$/g, '');
}

function publish(target) {
  // Publishing is what creates the tag, at the commit the draft points to.
  if (!state.tag) state.tag = { name: target.tag, sha: target.target };
  target.draft = false;
  target.published = (target.published || 0) + 1;
}

if (verb === 'edit') {
  if (!release) die('release not found');
  const wasPublished = !release.draft;
  if (wasPublished) state.changedPublished.push(args);
  if (locked() && (bool('--draft') === true || flags['--target'] !== undefined)) {
    die('HTTP 422: Validation Failed\nCannot change the tag or state of an immutable release');
  }
  if (flags['--target'] !== undefined) release.target = flags['--target'];
  if (flags['--title'] !== undefined) release.title = flags['--title'];
  if (flags['--notes-file'] !== undefined) {
    release.notes = fs.readFileSync(flags['--notes-file'], 'utf8');
  }
  if (bool('--prerelease') !== undefined) release.prerelease = bool('--prerelease');
  if (bool('--latest') !== undefined) release.latest = bool('--latest');
  if (bool('--draft') === true) release.draft = true;
  if (bool('--draft') === false && !wasPublished) publish(release);
  done('https://github.com/' + flags['--repo'] + '/releases/tag/' + tag);
}

if (verb === 'upload') {
  if (!release) die('release not found');
  if (!release.draft) state.changedPublished.push(args);
  if (locked()) die('HTTP 422: Validation Failed\nCannot upload assets to an immutable release');
  const seen = new Set();
  for (const file of rest.slice(3)) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) die('open ' + file + ': no such file');
    const name = storedName(path.basename(file));
    if (seen.has(name)) die('HTTP 422: Validation Failed\nReleaseAsset.name already exists: ' + name);
    seen.add(name);
    const existing = release.assets.findIndex((asset) => asset.name === name);
    if (existing >= 0 && !flags['--clobber']) {
      die('asset under the same name already exists: [' + name + ']');
    }
    if (existing >= 0) release.assets.splice(existing, 1);
    release.assets.push({ name, size: fs.statSync(file).size, from: file });
  }
  done('Successfully uploaded ' + seen.size + ' assets to ' + tag);
}

die('fake gh: unexpected command: ' + args.join(' '), 97);
`;

// The stand-in's programs are written once for the whole process, and each
// caller has only a state file of its own. macOS inspects a new executable
// file the first time it is run, which takes about a third of a second: with a
// set of files for every test, that was most of the time these specs took.
let fakeBin = null;
function fakeBinDir() {
  if (fakeBin) return fakeBin;
  const bin = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'st-release-fake-bin-')));
  process.on('exit', () => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'fake-gh.js'), FAKE_GH);
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, 'fake-gh.js')}" "$@"\n`,
    { mode: 0o755 }
  );
  // The preflight waits five seconds between tries of a call GitHub refused.
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fakeBin = bin;
  return bin;
}

/**
 * Puts the stand-in gh (and a sleep that does not wait) first on the PATH of
 * the steps run through the returned `env`.
 * @param {string} dir a scratch folder of the caller's, for the stand-in's state
 * @param {object} [initial] the state to start from: `release` (tag, draft,
 *   prerelease, target, title, notes, assets), `tag` ({ name, sha }),
 *   `immutable`, `pinStatus`, `failNext` (the next so many calls fail),
 *   `clientReleases` (the published releases of ShowTrak Client)
 */
function fakeGh(dir, initial = {}) {
  const bin = fakeBinDir();
  const stateFile = path.join(dir, 'fake-gh-state.json');
  fs.mkdirSync(dir, { recursive: true });
  const write = (state) => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
  write({
    release: null,
    tag: null,
    // The tags of earlier releases, as the app's repository in the specs has them.
    tags: ['v1.1.0', 'v1.2.0-beta.1'],
    immutable: false,
    pinStatus: 'behind',
    failNext: 0,
    ...initial,
    calls: [],
    // Every edit of, or upload to, a release that was already published.
    changedPublished: [],
  });
  const read = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  return {
    env: {
      PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}`,
      FAKE_GH_STATE: stateFile,
      GH_TOKEN: 'not-a-token',
    },
    state: read,
    /** Changes the state between two steps, as something else on GitHub would. */
    update(change) {
      const state = read();
      change(state);
      write(state);
    },
    /** What gh was asked to do, one line per call. */
    calls: () => read().calls.map((call) => call.join(' ')),
  };
}

/**
 * Runs a step's script the way the runner does: written to a file and handed
 * to bash, in the workspace, with the step's environment. `bash -e` is what a
 * step gets when it names no shell; one that says `shell: bash` gets pipefail
 * as well, which `pipefail: true` stands for here.
 */
function runStep(script, { cwd, env = {}, name = 'step', pipefail = false }) {
  const file = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'st-release-step-')),
    `${name.replace(/[^A-Za-z0-9]+/g, '-')}.sh`
  );
  fs.writeFileSync(file, script);
  const flags = pipefail ? ['--noprofile', '--norc', '-eo', 'pipefail'] : ['-e'];
  const result = spawnSync('bash', [...flags, file], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    output: `${result.stdout || ''}${result.stderr || ''}`,
  };
}

/**
 * Runs the named step of a job (its text, from `jobs()`), with the shell the
 * step asks for.
 */
function runJobStep(jobText, stepName, options) {
  const step = stepNamed(jobText, stepName);
  if (!step) throw new Error(`no step named "${stepName}"`);
  const script = runScript(step);
  if (script === null) throw new Error(`the step "${stepName}" has no script`);
  return runStep(script, {
    name: stepName,
    pipefail: /^ {8}shell: bash$/m.test(step),
    ...options,
  });
}

module.exports = {
  WORKFLOW_FILE,
  readWorkflow,
  jobs,
  steps,
  stepNamed,
  needs,
  runScript,
  scalar,
  evaluate,
  cannotRunSteps,
  fakeGh,
  runStep,
  runJobStep,
};
