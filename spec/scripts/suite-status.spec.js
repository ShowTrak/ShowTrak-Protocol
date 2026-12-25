// The judgement in .github/scripts/suite-status.js: what a workflow's run
// history says about it, when a schedule has stopped, which branch is an app's
// pre-release line, and how a problem reads. The rest asks GitHub and is
// exercised by the hourly Suite status workflow.
const test = require('node:test');
const assert = require('node:assert/strict');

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
