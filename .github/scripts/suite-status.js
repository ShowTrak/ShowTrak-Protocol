// Suite status: is anything red, stuck or switched off that nobody has noticed?
//
// Looks at the GitHub Actions history of every ShowTrak repository and reports
// three things, each of which has gone unnoticed for weeks before now:
//   - a workflow whose latest run on a watched branch failed (the default
//     branch, and for the desktop apps their pre-release line), with how long
//     it has been failing;
//   - a scheduled workflow that has stopped running (GitHub switches schedules
//     off in a repository that has been quiet for 60 days, and says nothing);
//   - a workflow that is disabled.
//
// .github/workflows/suite-status.yml runs this every hour and publishes the
// result (README.md and status.json) on the ci-status branch of this
// repository, so the state of the suite is one page, or one request:
//
//   gh api "repos/ShowTrak/ShowTrak-Protocol/contents/status.json?ref=ci-status" \
//     -H "Accept: application/vnd.github.raw"
//
// It reports and never fails: a red suite must not also mean a failure email
// from this workflow every hour.
//
// Run by hand it uses your own `gh` login, so it also covers the private
// repositories the hourly run cannot see (they are never published):
//
//   node .github/scripts/suite-status.js              # a summary on the terminal
//   node .github/scripts/suite-status.js --json       # the same as JSON
//   node .github/scripts/suite-status.js --out <dir>  # write README.md + status.json
//   node .github/scripts/suite-status.js --public-only
//   node .github/scripts/suite-status.js --exit-code  # exit 1 if there is a problem
//
// One file, no dependencies, so it can also be piped straight from GitHub into
// node without a checkout.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ORG = 'ShowTrak';
// Repositories outside the organisation that are part of the suite.
const ELSEWHERE = ['bitfocus/companion-module-showtrak-server'];
// Not watched: parked, or no code of ours to go red.
const NOT_WATCHED = new Set(['ShowTrak/ShowTrakFlow']);
// The desktop apps have a pre-release line (beta/x.y.z) that is watched as well.
const WITH_BETA_LINE = new Set([
  'ShowTrak/ShowTrakServer',
  'ShowTrak/ShowTrakClient',
  'ShowTrak/ShowTrakTimers',
]);

const RUNS_PER_BRANCH = 100;
// Requests to GitHub in flight at once. Asked one after another the whole check
// takes about 20 seconds, which is too long for something that runs when a
// working session opens; eight at a time is a few seconds, and nowhere near
// what GitHub minds.
const REQUESTS_AT_ONCE = 8;
// A run started by hand (a release build) that failed is only news for a while:
// after this the branch has usually moved on without it.
const MANUAL_FAILURE_DAYS = 14;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// --- GitHub ---------------------------------------------------------------------------

// Runs the tasks it is given, at most `max` at a time, in the order they came.
function limiter(max) {
  let running = 0;
  const waiting = [];
  const next = () => {
    if (running >= max || !waiting.length) return;
    running += 1;
    const { task, resolve, reject } = waiting.shift();
    task()
      .then(resolve, reject)
      .finally(() => {
        running -= 1;
        next();
      });
  };
  return (task) =>
    new Promise((resolve, reject) => {
      waiting.push({ task, resolve, reject });
      next();
    });
}

const queued = limiter(REQUESTS_AT_ONCE);

// One request through `gh`. A failure rejects with an Error that carries gh's
// stderr (as execFileSync's did), which is where GitHub's reason is.
function api(route) {
  return queued(
    () =>
      new Promise((resolve, reject) => {
        const child = execFile(
          'gh',
          ['api', route],
          { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 },
          (error, stdout, stderr) => {
            if (error) {
              error.stderr = stderr;
              reject(error);
              return;
            }
            try {
              resolve(JSON.parse(stdout));
            } catch (parseError) {
              reject(parseError);
            }
          }
        );
        // gh is given nothing to read.
        if (child.stdin) child.stdin.end();
      })
  );
}

// Every page of a list that GitHub returns as a plain array.
async function apiList(route) {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await api(`${route}${route.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

// --- the pure parts (spec/scripts/suite-status.spec.js) --------------------------------

// "3.32.0-beta.4" -> [3, 32, 0]; the pre-release part does not matter here.
function versionKey(version) {
  const nums = String(version)
    .replace(/^v/, '')
    .split('-')[0]
    .split('.')
    .map((n) => Number(n) || 0);
  while (nums.length < 3) nums.push(0);
  return nums;
}

function compareVersions(a, b) {
  const ka = versionKey(a);
  const kb = versionKey(b);
  for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
  return 0;
}

// The branch an app's next pre-release is built from: its newest beta/x.y.z
// branch while that version is still ahead of the newest stable release, or
// null when there is none in progress. (e2e/prepare.js has the same rule.)
function betaLine(branchNames, latestStableTag) {
  const newest = branchNames
    .map((name) => (/^beta\/(\d+\.\d+\.\d+)$/.exec(name) || [])[1])
    .filter(Boolean)
    .sort(compareVersions)
    .pop();
  if (!newest) return null;
  if (latestStableTag && compareVersions(newest, latestStableTag) <= 0) return null;
  return `beta/${newest}`;
}

const PASSED = 'success';
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);

// What a workflow's runs on one branch (newest first) say about it now.
// Cancelled and skipped runs say nothing either way and are looked past.
//   { state: 'passing' | 'failing' | 'none', latest, since, failures, sinceIsOlder, running }
function verdict(runs) {
  const decided = runs.filter(
    (run) => run.status === 'completed' && (run.conclusion === PASSED || FAILED.has(run.conclusion))
  );
  const running = runs.length > 0 && runs[0].status !== 'completed';
  if (!decided.length) return { state: 'none', running };
  const latest = decided[0];
  if (latest.conclusion === PASSED) return { state: 'passing', latest, running };
  // Failing: back to the run after the last one that passed.
  let failures = 0;
  while (failures < decided.length && decided[failures].conclusion !== PASSED) failures += 1;
  return {
    state: 'failing',
    latest,
    running,
    failures,
    since: decided[failures - 1].created_at,
    // No passing run in what was fetched: it has been failing for longer than this shows.
    sinceIsOlder: failures === decided.length,
  };
}

// Whether a failing workflow is worth reporting. Anything that runs by itself
// (push, schedule) is, for as long as it is red. A run somebody started by hand
// is only news for a while.
function isNews(result, now) {
  if (result.state !== 'failing') return false;
  if (result.latest.event !== 'workflow_dispatch') return true;
  return now - Date.parse(result.latest.created_at) < MANUAL_FAILURE_DAYS * DAY;
}

// A scheduled workflow that has stopped: its newest scheduled run is much older
// than the rhythm of the ones before it. Returns the time of that newest run,
// or null when it is on time (or has not run often enough to have a rhythm).
function stalledSchedule(runs, now) {
  const times = runs
    .filter((run) => run.event === 'schedule')
    .map((run) => Date.parse(run.created_at))
    .sort((a, b) => b - a);
  if (times.length < 3) return null;
  const gaps = [];
  for (let i = 0; i + 1 < times.length; i++) gaps.push(times[i] - times[i + 1]);
  gaps.sort((a, b) => a - b);
  const usual = gaps[Math.floor(gaps.length / 2)];
  // GitHub starts scheduled runs late when it is busy, sometimes by hours.
  const allowed = Math.max(2 * usual, usual + 6 * HOUR);
  return now - times[0] > allowed ? new Date(times[0]).toISOString() : null;
}

function ago(iso, now) {
  const ms = now - Date.parse(iso);
  if (ms < 2 * HOUR) return `${Math.max(1, Math.round(ms / 60_000))} minutes`;
  if (ms < 2 * DAY) return `${Math.round(ms / HOUR)} hours`;
  return `${Math.round(ms / DAY)} days`;
}

// One sentence for a problem, the same in every output.
function describe(problem, now) {
  const where =
    `${problem.repo.split('/')[1]} ${problem.branch ? `(${problem.branch})` : ''}`.trim();
  if (problem.kind === 'failing') {
    const runs = problem.failures === 1 ? '1 run' : `${problem.failures} runs`;
    const since = problem.sinceIsOlder
      ? `for at least ${ago(problem.since, now)}`
      : `for ${ago(problem.since, now)}`;
    const retry = problem.running ? '; a new run is in progress' : '';
    return `${where}: ${problem.workflow} has been failing ${since} (${runs})${retry}`;
  }
  if (problem.kind === 'stalled') {
    return `${where}: the scheduled ${problem.workflow} has not run for ${ago(problem.since, now)}`;
  }
  if (problem.kind === 'disabled') {
    return `${where}: the workflow ${problem.workflow} is switched off (${problem.detail})`;
  }
  return `${where}: could not be checked (${problem.detail})`;
}

function renderMarkdown(status) {
  const now = Date.parse(status.generated_at);
  const lines = ['# ShowTrak CI status', ''];
  lines.push(
    `Checked ${status.generated_at.replace('T', ' ').slice(0, 16)} UTC by the hourly ` +
      '[Suite status](../../actions/workflows/suite-status.yml) workflow. ' +
      'Public repositories only. `status.json` beside this file has the same in a form a program can read.',
    ''
  );
  if (!status.problems.length) {
    lines.push('## Nothing is red', '');
  } else {
    lines.push(
      `## ${status.problems.length === 1 ? '1 problem' : `${status.problems.length} problems`}`,
      ''
    );
    for (const problem of status.problems) {
      lines.push(
        `- ${describe(problem, now)}${problem.url ? ` ([latest run](${problem.url}))` : ''}`
      );
    }
    lines.push('');
  }
  lines.push('## Everything that was checked', '');
  lines.push(
    '| Repository | Branch | Workflow | State | Latest run |',
    '| --- | --- | --- | --- | --- |'
  );
  for (const repo of status.repos) {
    for (const branch of repo.branches) {
      for (const workflow of branch.workflows) {
        const state =
          workflow.state === 'failing'
            ? '**failing**'
            : workflow.state === 'none'
              ? 'no result yet'
              : 'passing';
        const latest = workflow.url ? `[${workflow.at.slice(0, 10)}](${workflow.url})` : '';
        lines.push(
          `| ${repo.repo.split('/')[1]} | ${branch.branch} | ${workflow.workflow} | ${state} | ${latest} |`
        );
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

// --- collecting -------------------------------------------------------------------------

// The requests of one repository do not depend on another's, and within a
// repository only the list of runs needs to know the branches first, so
// everything that can be asked for together is. What comes back is put together
// in a fixed order (repositories as listed, branches as watched), so the report
// reads the same from one run to the next however the answers arrived.

async function listRepos(publicOnly) {
  const [ours, elsewhere] = await Promise.all([
    apiList(`orgs/${ORG}/repos?type=all&sort=full_name`),
    Promise.all(ELSEWHERE.map((name) => api(`repos/${name}`))),
  ]);
  const found = ours.map((repo) => ({
    repo: repo.full_name,
    private: !!repo.private,
    archived: !!repo.archived,
    fork: !!repo.fork,
    defaultBranch: repo.default_branch,
  }));
  for (const repo of elsewhere) {
    found.push({
      repo: repo.full_name,
      private: !!repo.private,
      archived: !!repo.archived,
      fork: false,
      defaultBranch: repo.default_branch,
    });
  }
  return found.filter(
    (repo) =>
      !repo.archived && !repo.fork && !NOT_WATCHED.has(repo.repo) && !(publicOnly && repo.private)
  );
}

async function watchedBranches(repo) {
  const branches = [repo.defaultBranch];
  if (WITH_BETA_LINE.has(repo.repo)) {
    const [list, stable] = await Promise.all([
      apiList(`repos/${repo.repo}/branches`),
      api(`repos/${repo.repo}/releases/latest`).then(
        (release) => release.tag_name,
        // No stable release yet: any beta line is ahead of it.
        () => null
      ),
    ]);
    const line = betaLine(
      list.map((branch) => branch.name),
      stable
    );
    if (line) branches.push(line);
  }
  return branches;
}

async function checkRepo(repo, now) {
  const problems = [];
  const [listed, branchNames] = await Promise.all([
    api(`repos/${repo.repo}/actions/workflows?per_page=100`),
    watchedBranches(repo),
  ]);
  const workflows = listed.workflows.filter(
    // "dynamic" workflows are GitHub's own (Dependabot, Copilot), not ours.
    (workflow) => !workflow.path.startsWith('dynamic/')
  );
  if (!workflows.length) return { repo: repo.repo, private: repo.private, branches: [], problems };
  const nameOf = new Map(workflows.map((workflow) => [workflow.path, workflow.name]));
  for (const workflow of workflows) {
    if (workflow.state !== 'active') {
      problems.push({
        kind: 'disabled',
        repo: repo.repo,
        workflow: workflow.name,
        detail: workflow.state.replace(/_/g, ' '),
        url: workflow.html_url,
      });
    }
  }

  const runLists = await Promise.all(
    branchNames.map((branch) =>
      api(
        `repos/${repo.repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=${RUNS_PER_BRANCH}&exclude_pull_requests=true`
      )
    )
  );
  const branches = [];
  for (const [index, branch] of branchNames.entries()) {
    const runs = runLists[index].workflow_runs.filter(
      (run) =>
        nameOf.has(run.path) &&
        run.head_branch === branch &&
        // A pull request's runs belong to the pull request; workflow_run ones
        // (the re-run helper) are about another run, not about the branch.
        !['pull_request', 'pull_request_target', 'workflow_run'].includes(run.event)
    );
    const byWorkflow = new Map();
    for (const run of runs) {
      if (!byWorkflow.has(run.path)) byWorkflow.set(run.path, []);
      byWorkflow.get(run.path).push(run);
    }
    const rows = [];
    for (const [workflowPath, list] of byWorkflow) {
      const workflow = nameOf.get(workflowPath);
      const result = verdict(list);
      rows.push({
        workflow,
        state: result.state,
        at: result.latest ? result.latest.created_at : null,
        url: result.latest ? result.latest.html_url : null,
      });
      if (isNews(result, now)) {
        problems.push({
          kind: 'failing',
          repo: repo.repo,
          branch,
          workflow,
          since: result.since,
          sinceIsOlder: result.sinceIsOlder,
          failures: result.failures,
          running: result.running,
          url: result.latest.html_url,
        });
      }
      const stalledSince = stalledSchedule(list, now);
      if (stalledSince) {
        problems.push({
          kind: 'stalled',
          repo: repo.repo,
          branch,
          workflow,
          since: stalledSince,
          url: list[0].html_url,
        });
      }
    }
    rows.sort((a, b) => a.workflow.localeCompare(b.workflow));
    branches.push({ branch, workflows: rows });
  }
  return { repo: repo.repo, private: repo.private, branches, problems };
}

async function collect({ publicOnly = false, now = Date.now() } = {}) {
  const repos = [];
  const problems = [];
  const watched = await listRepos(publicOnly);
  // A repository that cannot be read is one problem of its own (below), not
  // the end of the whole check.
  const results = await Promise.all(
    watched.map((repo) =>
      checkRepo(repo, now).then(
        (checked) => ({ checked }),
        (error) => ({ error })
      )
    )
  );
  for (const [index, repo] of watched.entries()) {
    const { checked, error } = results[index];
    if (checked) {
      problems.push(...checked.problems);
      if (checked.branches.length) {
        repos.push({ repo: checked.repo, private: checked.private, branches: checked.branches });
      }
    } else {
      const detail = String((error && error.stderr) || (error && error.message) || error)
        .trim()
        .split('\n')[0]
        .slice(0, 200);
      problems.push({ kind: 'unknown', repo: repo.repo, detail });
    }
  }
  const generatedAt = new Date(now).toISOString();
  return {
    generated_at: generatedAt,
    ok: problems.length === 0,
    summary: problems.map((problem) => describe(problem, now)),
    problems,
    repos,
  };
}

// --- command line -----------------------------------------------------------------------

async function main(argv) {
  const flags = new Set(argv.filter((arg) => arg.startsWith('--') && arg !== '--out'));
  const outIndex = argv.indexOf('--out');
  const outDir = outIndex >= 0 ? argv[outIndex + 1] : null;
  const status = await collect({ publicOnly: flags.has('--public-only') });

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'status.json'), `${JSON.stringify(status, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'README.md'), renderMarkdown(status));
  }
  if (flags.has('--json')) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    const checked = status.repos.reduce(
      (count, repo) =>
        count + repo.branches.reduce((sum, branch) => sum + branch.workflows.length, 0),
      0
    );
    console.log(
      status.ok
        ? `Nothing is red: ${checked} workflows on ${status.repos.length} repositories.`
        : `${status.problems.length === 1 ? '1 problem' : `${status.problems.length} problems`} (${checked} workflows on ${status.repos.length} repositories checked):`
    );
    for (const line of status.summary) console.log(`  - ${line}`);
  }
  if (flags.has('--exit-code') && !status.ok) process.exitCode = 1;
}

// Run as a file, or piped into `node -` (which has no main module). When the
// check cannot be made at all (no network, gh not signed in), say why and end
// with an error, as it always has.
if (require.main === module || module.id === '[stdin]') {
  main(process.argv.slice(2)).catch((error) => {
    console.error(String((error && error.stderr) || (error && error.stack) || error).trim());
    process.exitCode = 1;
  });
}

module.exports = { betaLine, verdict, isNews, stalledSchedule, describe, renderMarkdown, collect };
