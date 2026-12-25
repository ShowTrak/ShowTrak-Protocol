// The judgement in .github/scripts/suite-status.js: what a workflow's run
// history says about it, when a schedule has stopped, which branch is an app's
// pre-release line, and how a problem reads. The collecting, which asks GitHub
// through `gh`, is run against a stand-in gh at the end of this file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Status = require('../../.github/scripts/suite-status');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-25T12:00:00Z');
const At = (MsAgo) => new Date(NOW - MsAgo).toISOString();
/** A run that many hours ago; newest first is the caller's job, as it is GitHub's. */
const Run = (HoursAgo, Conclusion, Extra = {}) => ({
  status: Conclusion === null ? 'in_progress' : 'completed',
  conclusion: Conclusion,
  event: 'push',
  created_at: At(HoursAgo * HOUR),
  html_url: `https://example.test/runs/${HoursAgo}`,
  ...Extra,
});

test('a workflow whose latest run passed is passing, whatever came before', () => {
  const Result = Status.verdict([Run(1, 'success'), Run(2, 'failure'), Run(3, 'failure')]);
  assert.equal(Result.state, 'passing');
  assert.equal(Result.latest.html_url, 'https://example.test/runs/1');
});

test('a failing workflow is dated from the first failure after the last pass', () => {
  const Result = Status.verdict([
    Run(1, 'failure'),
    Run(5, 'timed_out'),
    Run(30, 'failure'),
    Run(40, 'success'),
    Run(50, 'failure'),
  ]);
  assert.equal(Result.state, 'failing');
  assert.equal(Result.failures, 3);
  assert.equal(Result.since, At(30 * HOUR));
  assert.equal(Result.sinceIsOlder, false);
});

test('with no passing run in sight it has been failing for longer than is known', () => {
  const Result = Status.verdict([Run(1, 'failure'), Run(2, 'failure')]);
  assert.equal(Result.failures, 2);
  assert.equal(Result.since, At(2 * HOUR));
  assert.equal(Result.sinceIsOlder, true);
});

test('cancelled and skipped runs say nothing either way', () => {
  assert.equal(Status.verdict([Run(1, 'cancelled'), Run(2, 'success')]).state, 'passing');
  assert.equal(
    Status.verdict([Run(1, 'skipped'), Run(2, 'failure'), Run(3, 'success')]).state,
    'failing'
  );
  assert.equal(Status.verdict([Run(1, 'cancelled')]).state, 'none');
  assert.equal(Status.verdict([]).state, 'none');
});

test('a run in progress does not hide the failure before it', () => {
  const Result = Status.verdict([Run(0, null), Run(1, 'failure'), Run(2, 'success')]);
  assert.equal(Result.state, 'failing');
  assert.equal(Result.running, true);
  assert.equal(Result.failures, 1);
});

test('a red push or scheduled workflow is news for as long as it is red', () => {
  const Old = Status.verdict([Run(90 * 24, 'failure'), Run(91 * 24, 'success')]);
  assert.equal(Status.isNews(Old, NOW), true);
  const Scheduled = Status.verdict([Run(90 * 24, 'failure', { event: 'schedule' })]);
  assert.equal(Status.isNews(Scheduled, NOW), true);
  assert.equal(Status.isNews(Status.verdict([Run(1, 'success')]), NOW), false);
});

test('a failed run somebody started by hand is news for two weeks', () => {
  const Manual = (DaysAgo) =>
    Status.verdict([Run(DaysAgo * 24, 'failure', { event: 'workflow_dispatch' })]);
  assert.equal(Status.isNews(Manual(1), NOW), true);
  assert.equal(Status.isNews(Manual(13), NOW), true);
  assert.equal(Status.isNews(Manual(15), NOW), false);
});

test('a nightly schedule that has missed two nights has stalled', () => {
  const Nightly = (FirstHoursAgo) =>
    [0, 1, 2, 3, 4].map((N) => Run(FirstHoursAgo + N * 24, 'success', { event: 'schedule' }));
  assert.equal(Status.stalledSchedule(Nightly(2), NOW), null);
  // GitHub starts scheduled runs late; one late night is not a stall.
  assert.equal(Status.stalledSchedule(Nightly(40), NOW), null);
  assert.equal(Status.stalledSchedule(Nightly(49), NOW), At(49 * HOUR));
});

test('an hourly schedule is allowed GitHub’s delays, not a day', () => {
  const Hourly = (FirstHoursAgo) =>
    [0, 1, 2, 3, 4, 5].map((N) => Run(FirstHoursAgo + N, 'success', { event: 'schedule' }));
  assert.equal(Status.stalledSchedule(Hourly(3), NOW), null);
  assert.equal(Status.stalledSchedule(Hourly(8), NOW), At(8 * HOUR));
});

test('a workflow with no schedule, or too few scheduled runs, has no rhythm to miss', () => {
  assert.equal(Status.stalledSchedule([Run(900, 'success'), Run(1900, 'success')], NOW), null);
  const Two = [
    Run(500, 'success', { event: 'schedule' }),
    Run(524, 'success', { event: 'schedule' }),
  ];
  assert.equal(Status.stalledSchedule(Two, NOW), null);
});

test('the pre-release line is the newest beta branch still ahead of the stable release', () => {
  const Branches = [
    'main',
    'beta/3.37.0',
    'beta/3.37.1',
    'beta/3.38.0',
    'dependabot/npm/x',
    'beta/next',
  ];
  assert.equal(Status.betaLine(Branches, 'v3.37.0'), 'beta/3.38.0');
  // Released: the branch is history, the line is main again.
  assert.equal(Status.betaLine(Branches, 'v3.38.0'), null);
  assert.equal(Status.betaLine(Branches, 'v3.38.1'), null);
  // 3.10 is newer than 3.9: versions, not text.
  assert.equal(Status.betaLine(['beta/3.9.0', 'beta/3.10.0'], 'v3.8.0'), 'beta/3.10.0');
  assert.equal(Status.betaLine(['main'], 'v1.0.0'), null);
  assert.equal(Status.betaLine(['beta/1.0.0'], null), 'beta/1.0.0');
});

test('a problem reads as one sentence', () => {
  const Failing = {
    kind: 'failing',
    repo: 'ShowTrak/ShowTrakRemote',
    branch: 'main',
    workflow: 'CI',
    since: At(33 * DAY),
    failures: 12,
    sinceIsOlder: false,
    running: false,
  };
  assert.equal(
    Status.describe(Failing, NOW),
    'ShowTrakRemote (main): CI has been failing for 33 days (12 runs)'
  );
  assert.equal(
    Status.describe(
      { ...Failing, failures: 1, since: At(3 * HOUR), sinceIsOlder: true, running: true },
      NOW
    ),
    'ShowTrakRemote (main): CI has been failing for at least 3 hours (1 run); a new run is in progress'
  );
  assert.equal(
    Status.describe(
      {
        kind: 'stalled',
        repo: 'ShowTrak/ShowTrak-Protocol',
        branch: 'main',
        workflow: 'E2E',
        since: At(4 * DAY),
      },
      NOW
    ),
    'ShowTrak-Protocol (main): the scheduled E2E has not run for 4 days'
  );
  assert.equal(
    Status.describe(
      {
        kind: 'disabled',
        repo: 'ShowTrak/ShowTrak-Protocol',
        workflow: 'E2E',
        detail: 'disabled inactivity',
      },
      NOW
    ),
    'ShowTrak-Protocol: the workflow E2E is switched off (disabled inactivity)'
  );
  assert.equal(
    Status.describe({ kind: 'unknown', repo: 'ShowTrak/ShowTrakServer', detail: 'HTTP 502' }, NOW),
    'ShowTrakServer: could not be checked (HTTP 502)'
  );
});

test('the page lists the problems first, then everything that was checked', () => {
  const Page = Status.renderMarkdown({
    generated_at: '2026-12-25T12:00:00.000Z',
    ok: false,
    problems: [
      {
        kind: 'failing',
        repo: 'ShowTrak/ShowTrakRemote',
        branch: 'main',
        workflow: 'CI',
        since: At(2 * DAY),
        failures: 4,
        url: 'https://example.test/runs/9',
      },
    ],
    repos: [
      {
        repo: 'ShowTrak/ShowTrakRemote',
        branches: [
          {
            branch: 'main',
            workflows: [
              {
                workflow: 'CI',
                state: 'failing',
                at: '2026-12-25T10:00:00Z',
                url: 'https://example.test/runs/9',
              },
            ],
          },
        ],
      },
      {
        repo: 'ShowTrak/ShowTrakServer',
        branches: [
          {
            branch: 'main',
            workflows: [
              {
                workflow: 'CI',
                state: 'passing',
                at: '2026-12-24T09:00:00Z',
                url: 'https://example.test/runs/1',
              },
            ],
          },
          {
            branch: 'beta/3.38.0',
            workflows: [{ workflow: 'Build', state: 'none', at: null, url: null }],
          },
        ],
      },
    ],
  });
  assert.match(Page, /^# ShowTrak CI status\n/);
  assert.match(Page, /Checked 2026-12-25 12:00 UTC/);
  assert.match(
    Page,
    /## 1 problem\n\n- ShowTrakRemote \(main\): CI has been failing for 2 days \(4 runs\) \(\[latest run\]\(https:\/\/example\.test\/runs\/9\)\)/
  );
  assert.match(
    Page,
    /\| ShowTrakRemote \| main \| CI \| \*\*failing\*\* \| \[2026-12-25\]\(https:\/\/example\.test\/runs\/9\) \|/
  );
  assert.match(Page, /\| ShowTrakServer \| beta\/3\.38\.0 \| Build \| no result yet \| {2}\|/);
  assert.ok(Page.indexOf('## 1 problem') < Page.indexOf('## Everything that was checked'));
  assert.ok(!Page.includes('—'), 'no em dashes');

  const Green = Status.renderMarkdown({
    generated_at: '2026-12-25T12:00:00.000Z',
    ok: true,
    problems: [],
    repos: [],
  });
  assert.match(Green, /## Nothing is red/);
});

// collect drives `gh`, so it is run against a stand-in: a script named gh,
// first on the PATH, that answers each route from a table (a route that is not
// in it is a 404, { fail } is that error) and notes when it started and when it
// ended. The notes show how many requests were in flight together.
const GH_TAKES_MS = 300;
function fakeGh(t, Answers) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-fake-gh-status-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(Dir, 'answers.json'), JSON.stringify(Answers));
  fs.writeFileSync(path.join(Dir, 'calls'), '');
  fs.writeFileSync(
    path.join(Dir, 'gh'),
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      'const route = process.argv[3];',
      "const note = (what) => fs.appendFileSync(path.join(__dirname, 'calls'), `${what} ${Date.now()} ${route}\\n`);",
      "const answers = JSON.parse(fs.readFileSync(path.join(__dirname, 'answers.json'), 'utf8'));",
      "note('start');",
      'setTimeout(() => {',
      "  note('end');",
      '  const answer = answers[route];',
      '  if (answer === undefined || (answer && answer.fail)) {',
      "    process.stderr.write(`${answer ? answer.fail : 'gh: Not Found (HTTP 404)'}\\n`);",
      '    process.exit(1);',
      '  }',
      '  process.stdout.write(JSON.stringify(answer));',
      `}, ${GH_TAKES_MS});`,
    ].join('\n'),
    { mode: 0o755 }
  );
  const Before = process.env.PATH;
  process.env.PATH = `${Dir}${path.delimiter}${Before}`;
  t.after(() => {
    process.env.PATH = Before;
  });
  /** Every call as { What, At, Route }, in the order it was noted. */
  return () =>
    fs
      .readFileSync(path.join(Dir, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((Line) => {
        const [What, AtMs, ...Route] = Line.split(' ');
        return { What, At: Number(AtMs), Route: Route.join(' ') };
      });
}
/** The most requests that were running at the same moment. */
function mostAtOnce(Calls) {
  // An end and a start in the same millisecond: the end counts first, so a
  // request that only began because another finished is not counted with it.
  const Ordered = [...Calls].sort(
    (A, B) => A.At - B.At || (A.What === B.What ? 0 : A.What === 'end' ? -1 : 1)
  );
  let Running = 0;
  let Most = 0;
  for (const Call of Ordered) {
    Running += Call.What === 'start' ? 1 : -1;
    Most = Math.max(Most, Running);
  }
  return Most;
}
const POSIX = process.platform === 'win32' ? { skip: 'the stand-in gh is a script file' } : {};

const Repo = (Name, Extra = {}) => ({
  full_name: Name,
  private: false,
  archived: false,
  fork: false,
  default_branch: 'main',
  ...Extra,
});
const Workflow = (Name) => ({
  name: Name,
  path: `.github/workflows/${Name.toLowerCase()}.yml`,
  state: 'active',
  html_url: `https://example.test/${Name}`,
});
const BranchRun = (Name, Branch, HoursAgo, Conclusion) => ({
  ...Run(HoursAgo, Conclusion),
  // The time is the real one, not the fixed NOW above: collect judges age
  // against the clock.
  created_at: new Date(Date.now() - HoursAgo * HOUR).toISOString(),
  path: `.github/workflows/${Name.toLowerCase()}.yml`,
  head_branch: Branch,
});
const RunsRoute = (Name, Branch) =>
  `repos/${Name}/actions/runs?branch=${encodeURIComponent(Branch)}&per_page=100&exclude_pull_requests=true`;

test(
  'collect asks for many things at once, never more than eight, and reports in the listed order',
  POSIX,
  async (t) => {
    const Plain = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((N) => `ShowTrak/Repo0${N}`);
    const Server = 'ShowTrak/ShowTrakServer';
    const Module = 'bitfocus/companion-module-showtrak-server';
    const Answers = {
      'orgs/ShowTrak/repos?type=all&sort=full_name&per_page=100&page=1': [
        ...Plain.map((Name) => Repo(Name)),
        Repo('ShowTrak/Retired', { archived: true }),
        // Parked: listed by GitHub, not watched.
        Repo('ShowTrak/ShowTrakFlow'),
        Repo(Server),
      ],
      [`repos/${Module}`]: Repo(Module),
      [`repos/${Server}/branches?per_page=100&page=1`]: [
        { name: 'main' },
        { name: 'beta/3.37.0' },
        { name: 'beta/3.38.0' },
      ],
      [`repos/${Server}/releases/latest`]: { tag_name: 'v3.37.0' },
      [`repos/${Server}/actions/workflows?per_page=100`]: { workflows: [Workflow('CI')] },
      [RunsRoute(Server, 'main')]: { workflow_runs: [BranchRun('CI', 'main', 1, 'success')] },
      [RunsRoute(Server, 'beta/3.38.0')]: {
        workflow_runs: [BranchRun('CI', 'beta/3.38.0', 1, 'success')],
      },
      [`repos/${Module}/actions/workflows?per_page=100`]: { workflows: [Workflow('CI')] },
      [RunsRoute(Module, 'main')]: { workflow_runs: [BranchRun('CI', 'main', 1, 'success')] },
    };
    for (const Name of Plain) {
      Answers[`repos/${Name}/actions/workflows?per_page=100`] = { workflows: [Workflow('CI')] };
      Answers[RunsRoute(Name, 'main')] = {
        workflow_runs: [BranchRun('CI', 'main', 1, 'success')],
      };
    }
    // One repository cannot be read, one is failing, one has no workflows.
    Answers['repos/ShowTrak/Repo03/actions/workflows?per_page=100'] = {
      fail: 'gh: Server Error (HTTP 502)',
    };
    Answers[RunsRoute('ShowTrak/Repo05', 'main')] = {
      workflow_runs: [
        BranchRun('CI', 'main', 2, 'failure'),
        BranchRun('CI', 'main', 3, 'failure'),
        BranchRun('CI', 'main', 30, 'success'),
      ],
    };
    Answers['repos/ShowTrak/Repo07/actions/workflows?per_page=100'] = { workflows: [] };
    const Calls = fakeGh(t, Answers);

    const Result = await Status.collect();

    assert.deepEqual(
      Result.repos.map((Entry) => Entry.repo),
      [...Plain.filter((Name) => !/Repo0[37]$/.test(Name)), Server, Module]
    );
    assert.deepEqual(
      Result.repos.find((Entry) => Entry.repo === Server).branches.map((Entry) => Entry.branch),
      ['main', 'beta/3.38.0']
    );
    assert.equal(Result.ok, false);
    assert.deepEqual(
      Result.problems.map((Problem) => [Problem.kind, Problem.repo]),
      [
        ['unknown', 'ShowTrak/Repo03'],
        ['failing', 'ShowTrak/Repo05'],
      ]
    );
    assert.equal(Result.problems[0].detail, 'gh: Server Error (HTTP 502)');
    assert.equal(Result.problems[1].failures, 2);
    assert.equal(Result.summary.length, 2);

    const Asked = Calls();
    assert.ok(
      !Asked.some((Call) => /ShowTrakFlow|Retired/.test(Call.Route)),
      'a repository that is not watched is not asked about'
    );
    // 13 requests are ready together once the repositories are known (a list
    // of workflows each, and the Server's branches and latest release).
    const Most = mostAtOnce(Asked);
    assert.ok(Most <= 8, `at most 8 requests at once, saw ${Most}`);
    assert.ok(Most >= 2, `requests overlap, saw ${Most} at once`);
  }
);

test(
  'collect fails, with what gh said, when the repositories cannot be listed',
  POSIX,
  async (t) => {
    fakeGh(t, {
      'orgs/ShowTrak/repos?type=all&sort=full_name&per_page=100&page=1': {
        fail: 'gh: To get started with GitHub CLI, please run:  gh auth login',
      },
      'repos/bitfocus/companion-module-showtrak-server': Repo(
        'bitfocus/companion-module-showtrak-server'
      ),
    });
    await assert.rejects(Status.collect(), (Failure) => {
      assert.match(Failure.stderr, /gh auth login/);
      return true;
    });
  }
);
