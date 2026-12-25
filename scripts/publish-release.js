// Cuts a release: dispatches the Build workflow, waits for it, and reports what
// came out the other end.
//
// The build itself runs on GitHub -- the Apple signing certificate and the
// notarization key live in repository secrets, so a release cannot be produced
// from a laptop even if you wanted to. This script is the trigger and the
// verification around that: it checks the things that silently produce a WRONG
// release (including a commit CI has not passed), dispatches the workflow
// against the current branch, streams the run,
// and then confirms the release that appeared is actually published with its
// assets attached.
//
// The checks matter more than the dispatch. The workflow builds from the REMOTE
// ref, not from your working copy, so anything uncommitted or unpushed is
// simply not in the release -- and the submodule check exists because a
// protocol commit left unpushed fails the build minutes later, in CI, for
// reasons that read as a type error rather than a missing push.
//
// Shared by ShowTrak Server, Client and Timers: everything it needs (owner/repo,
// branch, version, submodules) is read from the app's own checkout, whose root
// the app's scripts/publish-release.js passes in:
//   require('../shared/scripts/publish-release').main({ root: path.resolve(__dirname, '..') });
//
// Usage:
//   npm run publish                 # publish the current version
//   npm run publish -- --draft      # build + draft, stop short of publishing
//   npm run publish -- --yes        # no confirmation prompt (for automation)
//   npm run publish -- --variant=unsigned
//   npm run publish -- --no-watch   # dispatch and return immediately
//   npm run publish -- --republish  # rebuild a version that is already published
//
// Bumping the version is deliberately NOT part of this. `npm version <x.y.z>`
// already writes package.json + the lock file, and the release commit is its
// own step; this script refuses to run against a version that is already
// published rather than quietly re-cutting it.
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

// The app's root folder, set by main().
let ROOT = process.cwd();
const WORKFLOW_FILE = 'build-and-draft-release.yml';
const VARIANTS = ['unsigned', 'signed', 'signed-notarized'];
// How long to wait for the dispatched run to appear in the API before giving up
// on finding it. The dispatch itself has already succeeded by then, so this
// only bounds the watching, never the release.
const RUN_LOOKUP_TIMEOUT_MS = 60_000;
const RUN_LOOKUP_INTERVAL_MS = 2_000;
// How long to wait for GitHub to start again a run whose jobs never got a
// runner (the app's rerun-unstarted workflow does it, a minute or so after the
// run ends), and how often a watch that keeps being cut off is taken up again.
const RERUN_WAIT_MS = 5 * 60_000;
const RERUN_POLL_MS = 10_000;
const MAX_WATCH_INTERRUPTIONS = 20;

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim();
}

// Same as run(), but a non-zero exit is an answer rather than a failure.
function tryRun(command, args, options = {}) {
  try {
    return { ok: true, out: run(command, args, options) };
  } catch (error) {
    return { ok: false, out: String((error.stdout || '') + (error.stderr || '')).trim() };
  }
}

function fail(message, detail) {
  console.error(`\n  ✖ ${message}`);
  if (detail) console.error(`    ${String(detail).split('\n').join('\n    ')}`);
  console.error('');
  process.exit(1);
}

function parseArgs(argv) {
  const options = {
    mode: 'publish',
    variant: 'signed-notarized',
    yes: false,
    watch: true,
    allowDirty: false,
    republish: false,
  };

  for (const arg of argv) {
    if (arg === '--draft') options.mode = 'draft';
    else if (arg === '--yes' || arg === '-y') options.yes = true;
    else if (arg === '--no-watch') options.watch = false;
    else if (arg === '--allow-dirty') options.allowDirty = true;
    else if (arg === '--republish') options.republish = true;
    else if (arg.startsWith('--variant=')) options.variant = arg.slice('--variant='.length);
    else
      fail(
        `Unknown option: ${arg}`,
        'See the usage block at the top of shared/scripts/publish-release.js'
      );
  }

  if (!VARIANTS.includes(options.variant)) {
    fail(`Unknown variant: ${options.variant}`, `Expected one of: ${VARIANTS.join(', ')}`);
  }
  return options;
}

// owner/repo from a GitHub remote URL (https or ssh), or null.
function repoFromRemoteUrl(url) {
  const match = String(url || '').match(/github\.com[:/](.+?)(?:\.git)?$/);
  return match ? match[1] : null;
}

// owner/repo from the origin remote, so this script works unchanged in every
// ShowTrak app repository (Server, Client, Timers).
function resolveRepo() {
  const url = tryRun('git', ['remote', 'get-url', 'origin']);
  if (!url.ok) fail('No `origin` remote found.', url.out);
  const repo = repoFromRemoteUrl(url.out);
  if (!repo) fail(`Could not read a GitHub repository from the origin remote: ${url.out}`);
  return repo;
}

function checkGhAvailable() {
  const version = tryRun('gh', ['--version']);
  if (!version.ok) {
    fail('The GitHub CLI (`gh`) is not installed.', 'https://cli.github.com');
  }
  const auth = tryRun('gh', ['auth', 'status']);
  if (!auth.ok) fail('The GitHub CLI is not authenticated.', 'Run: gh auth login');
}

// A dirty tree or an unpushed commit means the release is built from something
// other than what you are looking at, which is the failure worth catching here:
// it produces a plausible release containing the wrong code.
function checkWorkingTreeIsReleasable(branch, options) {
  const status = run('git', ['status', '--porcelain']);
  if (status && !options.allowDirty) {
    fail(
      'Working tree has uncommitted changes.',
      `The build runs from the pushed branch, so these would NOT be in the release:\n${status}\n\nCommit them, or pass --allow-dirty if that is genuinely intended.`
    );
  }

  tryRun('git', ['fetch', '--quiet', 'origin', branch]);
  const local = run('git', ['rev-parse', 'HEAD']);
  const remote = tryRun('git', ['rev-parse', `origin/${branch}`]);
  if (!remote.ok) {
    fail(`Branch ${branch} has not been pushed to origin.`, `Run: git push -u origin ${branch}`);
  }
  if (local !== remote.out) {
    const ahead = tryRun('git', ['rev-list', '--count', `origin/${branch}..HEAD`]);
    const behind = tryRun('git', ['rev-list', '--count', `HEAD..origin/${branch}`]);
    fail(
      `Local ${branch} and origin/${branch} have diverged.`,
      `ahead ${ahead.out || '?'}, behind ${behind.out || '?'}. The workflow builds origin/${branch}; push or pull first.`
    );
  }
}

// A submodule commit that exists only locally is the trap this catches: the
// pointer is committed and pushed, the build checks the submodule out by SHA,
// and the SHA is not there. The failure lands minutes later, in CI, looking
// like a type error rather than a missing push.
function checkSubmodulesArePushed() {
  const listed = tryRun('git', ['submodule', 'status']);
  if (!listed.ok || !listed.out) return;

  for (const line of listed.out.split('\n')) {
    const match = line.trim().match(/^([+\-U]?)([0-9a-f]{40})\s+(\S+)/);
    if (!match) continue;
    const [, marker, sha, submodulePath] = match;

    if (marker === '-') {
      fail(
        `Submodule ${submodulePath} is not initialised.`,
        'Run: git submodule update --init --recursive'
      );
    }
    if (marker === '+') {
      fail(
        `Submodule ${submodulePath} is checked out at a different commit than the one recorded.`,
        'Commit the pointer move (or reset the submodule) before releasing.'
      );
    }

    const cwd = path.join(ROOT, submodulePath);
    tryRun('git', ['fetch', '--quiet', 'origin'], { cwd });
    const contained = tryRun('git', ['branch', '--remotes', '--contains', sha], { cwd });
    if (!contained.ok || !contained.out) {
      fail(
        `Submodule ${submodulePath} points at a commit that is not on its remote.`,
        `${sha.slice(0, 7)} exists only locally, so the build will check out a commit that is not there.\nRun: git -C ${submodulePath} push`
      );
    }
  }
}

// The app's release workflow, as text (it is ours and small; nothing here needs
// a YAML parser). Empty when the file is not there.
function readWorkflow() {
  try {
    return fs.readFileSync(path.join(ROOT, '.github', 'workflows', WORKFLOW_FILE), 'utf8');
  } catch {
    return '';
  }
}

// Whether the workflow declares a workflow_dispatch input of this name. GitHub
// refuses a dispatch that names an input the workflow does not have, and an
// app whose workflow is older than this script does not have `republish`.
function workflowHasInput(workflowText, name) {
  return new RegExp(`^ {6}${name}:\\s*$`, 'm').test(String(workflowText || ''));
}

// Where the CI runs of a commit leave a release:
//   passed   one of them succeeded
//   running  none yet, or one is still going: the build waits for it
//   retry    all finished and none passed, but one is still on its first
//            attempt and the workflow's gate runs its failed jobs once more
//            before it refuses the commit
//   failed   the build would refuse it
function ciVerdict(runs, gateRetries) {
  if (runs.some((r) => r.conclusion === 'success')) return 'passed';
  if (!runs.length || runs.some((r) => r.status !== 'completed')) return 'running';
  return gateRetries && runs.some((r) => r.attempt === 1) ? 'retry' : 'failed';
}

// The Build workflow refuses to run past its ci-gate job unless CI passed on the
// same commit, so this is the early, local answer to the same question: a red
// commit fails here in a second instead of after a dispatch, and a commit whose
// CI is still running is flagged so the wait at the start of the run makes sense.
function readCiState(repo, sha, workflowText) {
  const listed = tryRun('gh', [
    'api',
    `repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=50`,
    '--jq',
    '[.workflow_runs[] | {status, conclusion, attempt: .run_attempt, url: .html_url}]',
  ]);
  if (!listed.ok) fail('Could not read the CI status of this commit.', listed.out);
  let runs = [];
  try {
    runs = JSON.parse(listed.out || '[]');
  } catch {
    fail('Could not read the CI status of this commit.', listed.out);
  }
  // A gate that re-runs a failed CI run calls `gh run rerun`; an older one does not.
  const verdict = ciVerdict(runs, /gh run rerun/.test(String(workflowText || '')));
  if (verdict === 'failed') {
    fail(
      `CI did not pass on ${sha.slice(0, 7)}; the build would refuse it.`,
      runs.map((r) => `${r.conclusion}  ${r.url}`).join('\n')
    );
  }
  return verdict;
}

function readReleaseState(repo, tag) {
  const view = tryRun('gh', [
    'release',
    'view',
    tag,
    '--repo',
    repo,
    '--json',
    'isDraft,name,assets,url',
  ]);
  if (!view.ok) return null;
  try {
    return JSON.parse(view.out);
  } catch {
    return null;
  }
}

async function confirm(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question(question, resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// gh does not return the run it just created, so the run is identified by being
// the newest workflow_dispatch run that started after the dispatch went in.
async function findDispatchedRun(repo, dispatchedAt) {
  const deadline = Date.now() + RUN_LOOKUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const list = tryRun('gh', [
      'run',
      'list',
      '--repo',
      repo,
      '--workflow',
      WORKFLOW_FILE,
      '--event',
      'workflow_dispatch',
      '--limit',
      '5',
      '--json',
      'databaseId,createdAt,url',
    ]);
    if (list.ok) {
      try {
        const runs = JSON.parse(list.out)
          .filter((entry) => new Date(entry.createdAt).getTime() >= dispatchedAt - 5_000)
          .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        if (runs.length) return runs[runs.length - 1];
      } catch {
        /* fall through to retry */
      }
    }
    await wait(RUN_LOOKUP_INTERVAL_MS);
  }
  return null;
}

// Whether every job that did not pass never started: cancelled by GitHub with
// no runner assigned and no step run, which is what a full macOS runner pool
// looks like. The app's rerun-unstarted workflow starts such a run again, once.
function onlyNeverStarted(jobs) {
  const notPassed = jobs.filter((j) => j.conclusion !== 'success' && j.conclusion !== 'skipped');
  return (
    notPassed.length > 0 &&
    notPassed.every((j) => j.conclusion === 'cancelled' && !j.steps && !j.runner)
  );
}

// The run now: { status, conclusion, attempt }, or null when GitHub does not say.
async function readRun(repo, id, lookupMs = RUN_LOOKUP_INTERVAL_MS) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const view = tryRun('gh', [
      'api',
      `repos/${repo}/actions/runs/${id}`,
      '--jq',
      '{status, conclusion, attempt: .run_attempt}',
    ]);
    if (view.ok) {
      try {
        return JSON.parse(view.out);
      } catch {
        /* fall through to retry */
      }
    }
    await wait(lookupMs);
  }
  return null;
}

function readJobs(repo, id, attempt) {
  const listed = tryRun('gh', [
    'api',
    `repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`,
    '--jq',
    '[.jobs[] | {conclusion, steps: ((.steps // []) | length), runner: (.runner_name // "")}]',
  ]);
  if (!listed.ok) return [];
  try {
    return JSON.parse(listed.out || '[]');
  } catch {
    return [];
  }
}

// Watches the run to its real end and says how it went: 'passed', 'failed',
// or 'unknown' when GitHub stopped answering.
//
// `gh run watch` ending is not the run ending. It also stops when GitHub's API
// has a bad moment, which used to be reported as a failed build while the
// build carried on; and a run that failed only because a job never got a
// runner is started again by GitHub a minute later. So after the watch stops,
// the run itself is asked what happened.
//
// That second wait only makes sense in an app that has the workflow which does
// the restarting (.github/workflows/rerun-unstarted.yml); without it a run
// whose jobs never started has simply failed.
//
// The third argument is for the specs: shorter waits, and whether the app
// restarts such runs.
async function watchRun(repo, id, timing = {}) {
  const lookupMs = timing.lookupMs ?? RUN_LOOKUP_INTERVAL_MS;
  const rerunPollMs = timing.rerunPollMs ?? RERUN_POLL_MS;
  const rerunWaitMs = timing.rerunWaitMs ?? RERUN_WAIT_MS;
  const restartsUnstarted =
    timing.restartsUnstarted ??
    fs.existsSync(path.join(ROOT, '.github', 'workflows', 'rerun-unstarted.yml'));
  let interruptions = 0;
  let waitedForRerun = false;
  for (;;) {
    const watched = spawnSync('gh', ['run', 'watch', String(id), '--repo', repo, '--exit-status'], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    if (watched.status === 0) return 'passed';

    const state = await readRun(repo, id, lookupMs);
    if (!state) return 'unknown';
    if (state.status !== 'completed') {
      interruptions += 1;
      if (interruptions > MAX_WATCH_INTERRUPTIONS) return 'unknown';
      console.log('\n  The watch stopped but the run is still going; watching it again.\n');
      await wait(lookupMs);
      continue;
    }
    if (state.conclusion === 'success') return 'passed';
    if (
      !restartsUnstarted ||
      waitedForRerun ||
      state.attempt !== 1 ||
      !onlyNeverStarted(readJobs(repo, id, 1))
    ) {
      return 'failed';
    }

    waitedForRerun = true;
    console.log('\n  The only jobs that did not pass never got a runner (GitHub was out of them).');
    console.log('  Waiting for GitHub to start them again...\n');
    const deadline = Date.now() + rerunWaitMs;
    let restarted = false;
    while (Date.now() < deadline && !restarted) {
      await wait(rerunPollMs);
      const now = await readRun(repo, id, lookupMs);
      restarted = !!now && (now.attempt > 1 || now.status !== 'completed');
    }
    if (!restarted) return 'failed';
  }
}

async function release(argv) {
  const options = parseArgs(argv);
  const pkg = require(path.join(ROOT, 'package.json'));
  const version = pkg.version;
  const productName = pkg.productName || pkg.name;
  const tag = `v${version}`;

  checkGhAvailable();
  const repo = resolveRepo();
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === 'HEAD') fail('Detached HEAD; check out a branch before releasing.');

  checkWorkingTreeIsReleasable(branch, options);
  checkSubmodulesArePushed();
  const workflowText = readWorkflow();
  const ciState = readCiState(repo, run('git', ['rev-parse', 'HEAD']), workflowText);

  const existing = readReleaseState(repo, tag);
  if (existing && !existing.isDraft && !options.republish) {
    fail(
      `${tag} is already published.`,
      `Bump the version first (npm version <x.y.z> && git push), or pass --republish to rebuild ${tag} in place.`
    );
  }

  const action = options.mode === 'publish' ? 'BUILD AND PUBLISH' : 'BUILD AND DRAFT';
  console.log('');
  console.log(`  ${action}`);
  console.log(`    repository  ${repo}`);
  console.log(`    branch      ${branch} @ ${run('git', ['rev-parse', '--short', 'HEAD'])}`);
  console.log(`    release     ${tag} - ${productName}`);
  console.log(`    macOS       ${options.variant}`);
  console.log(
    `    CI          ${
      {
        passed: 'passed',
        retry: 'failed once; the build runs its failed jobs once more and goes on if they pass',
      }[ciState] || 'still running; the build waits for it to pass'
    }`
  );
  if (existing) {
    // Stated exactly, because this is the line somebody reads before agreeing
    // to it: rebuilding a live release is a different act from updating a draft
    // nobody has seen.
    console.log(
      existing.isDraft
        ? `    note        ${tag} already exists as a draft and will be updated`
        : `    note        ${tag} is ALREADY PUBLISHED and will be rebuilt in place`
    );
  }
  if (options.mode === 'publish') {
    console.log('');
    console.log('    This publishes the release publicly and marks it Latest, which is');
    console.log('    what every installed copy checks for updates.');
  }
  console.log('');

  if (!options.yes) {
    if (!process.stdin.isTTY) {
      fail(
        'Refusing to release without confirmation.',
        'Pass --yes when running non-interactively.'
      );
    }
    const proceed = await confirm(`  Continue? [y/N] `);
    if (!proceed) {
      console.log('\n  Cancelled.\n');
      process.exit(1);
    }
  }

  const dispatchedAt = Date.now();
  // A workflow with a `republish` input refuses to rebuild a published version
  // unless it is set, so --republish has to reach it.
  const republishInput =
    options.republish && workflowHasInput(workflowText, 'republish')
      ? ['-f', 'republish=true']
      : [];
  const dispatch = tryRun('gh', [
    'workflow',
    'run',
    WORKFLOW_FILE,
    '--repo',
    repo,
    '--ref',
    branch,
    '-f',
    `macos_variant=${options.variant}`,
    '-f',
    `release=${options.mode}`,
    ...republishInput,
  ]);
  if (!dispatch.ok) fail('Failed to dispatch the workflow.', dispatch.out);
  console.log('  Dispatched.');

  const dispatched = await findDispatchedRun(repo, dispatchedAt);
  if (!dispatched) {
    console.log(`  Could not identify the run; check https://github.com/${repo}/actions`);
    return;
  }
  console.log(`  Run: ${dispatched.url}`);

  if (!options.watch) {
    console.log('\n  Not waiting (--no-watch).\n');
    return;
  }

  console.log('');
  const outcome = await watchRun(repo, dispatched.databaseId);
  if (outcome === 'unknown') {
    fail(
      'Lost sight of the build: GitHub stopped answering. It may well still be running.',
      `gh run watch ${dispatched.databaseId} --repo ${repo}`
    );
  }
  if (outcome !== 'passed') {
    fail('The build failed.', `gh run view ${dispatched.databaseId} --repo ${repo} --log-failed`);
  }

  // The run going green is not the same as the release being right: verify the
  // thing this script exists to produce actually exists, in the state asked for.
  const released = readReleaseState(repo, tag);
  if (!released) {
    fail(
      `The build succeeded but no ${tag} release was found.`,
      `Check https://github.com/${repo}/releases`
    );
  }
  if (options.mode === 'publish' && released.isDraft) {
    fail(
      `${tag} was built but is still a draft.`,
      'The publish step did not run; check the run log.'
    );
  }

  console.log('');
  console.log(`  ✔ ${released.name}`);
  console.log(`    ${released.isDraft ? 'draft' : 'published'}, ${released.assets.length} assets`);
  console.log(`    ${released.url}`);
  console.log('');
}

/**
 * Cut a release of the app at `root` (its checkout's root folder), with the
 * command line's options.
 * @param {{ root: string, argv?: string[] }} options
 */
function main({ root, argv = process.argv.slice(2) }) {
  ROOT = root;
  return release(argv).catch((error) =>
    fail('Unexpected failure.', error && error.stack ? error.stack : error)
  );
}

module.exports = {
  main,
  parseArgs,
  repoFromRemoteUrl,
  workflowHasInput,
  ciVerdict,
  onlyNeverStarted,
  watchRun,
};
