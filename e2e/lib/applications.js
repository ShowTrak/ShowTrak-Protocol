'use strict';
// Checks for starting and stopping applications, for interop.js.
//
//   new Server + new Client    a program made for the check is seen, stopped,
//                              started again, left open when it ignores that it is
//                              asked to close, and then force stopped
//   new Server + older Client  the server asks nothing of it
//   older Server               nothing to check
//
// As for services, which app has the feature is read from its build.
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const U = require('./util');
const { rendererEval } = require('./cdp');

// The name of a process is cut at 15 characters on Linux. A process number has up to 7.
const NAME = `st-e2e-${process.pid}`;

// Asked to close it does, within a second, unless the file beside it says not to.
const PROGRAM = `#!/bin/sh
trap '[ -e "$0.stubborn" ] || exit 0' TERM
while :; do sleep 1; done
`;

/** The processes under our name, by number: nothing of the machine's has it. */
function pids() {
  return new Promise((resolve) => {
    execFile('ps', ['-e', '-o', 'pid=,comm='], { timeout: 10000 }, (_err, stdout) => {
      const Lines = String(stdout || '').split('\n');
      resolve(
        Lines.map((line) => /^\s*(\d+)\s+(.*?)\s*$/.exec(line))
          .filter((found) => found && found[2] === NAME)
          .map((found) => Number(found[1]))
      );
    });
  });
}

async function checkApplications({ stack, checks, devtools, clientDir, work }) {
  const call = (code, timeoutMs) => rendererEval(devtools, code, timeoutMs);
  const has = await call(
    "typeof window.API === 'object' && typeof window.API.ControlClientApplication === 'function'"
  ).catch(() => false);
  if (!has) {
    checks.skip('controlling an application', `server ${stack.server.version} cannot do it`);
    return;
  }
  const uuid = JSON.stringify(stack.uuid);
  // As long as the server waits for the client, and a little.
  const control = (Action, Name = NAME) =>
    call(
      `window.API.ControlClientApplication(${uuid}, ${JSON.stringify({ Name, Action })})`,
      40000
    );
  const view = async () => (await call(`window.API.GetClient(${uuid})`))?.RunningApplications;

  if (!fs.existsSync(path.join(clientDir, 'dist', 'Modules', 'ProcessMonitor', 'control.js'))) {
    const now = await view();
    const [err] = await control('stop', now?.Items?.[0]?.Name ?? NAME);
    checks.add(
      'an older client is not asked to stop anything',
      !!err && !now?.Capabilities?.Control,
      err
    );
    return;
  }
  if (process.platform !== 'linux') {
    checks.skip('controlling an application', 'the program for this check is a Linux one');
    return;
  }

  const file = path.join(work, NAME);
  const stubborn = `${file}.stubborn`;
  fs.writeFileSync(file, PROGRAM, { mode: 0o755 });
  spawn(file, [], { cwd: work, detached: true, stdio: 'ignore' }).unref();
  const look = async () => (await view())?.Items?.find((app) => app.Name === NAME) ?? null;
  const settles = (test, timeoutMs) =>
    U.poll(async () => {
      const now = await look();
      return now && test(now) ? now : null;
    }, timeoutMs);
  try {
    const seen = await settles((app) => app.IsRunning, 45000);
    checks.add('a program that was just started shows up', !!seen, seen || NAME);
    if (!seen) return;
    // Monitored, or it would leave the list when it stops, with nothing to start.
    await call(
      `window.API.MarkClientApplicationCritical(${uuid}, ${JSON.stringify({ Name: NAME })})`
    );

    // The state comes along with the answer, not with the next slow read.
    const step = async (what, action, there) => {
      const [err, result] = await control(action);
      const now = await settles(there, 5000);
      const running = (await pids()).length;
      checks.add(what, !err && !!result?.Success && !!now && running > 0 === now.IsRunning, {
        err,
        result,
        now: now || (await look()),
        running,
      });
    };
    await step('the server can stop an application', 'stop', (app) => !app.IsRunning);
    await step('the server can start it again', 'start', (app) => app.IsRunning);
    const before = await pids();
    await step('the server can restart it', 'restart', (app) => app.IsRunning);
    const after = await pids();
    checks.add('the restart ran it anew', !after.some((pid) => before.includes(pid)), {
      before,
      after,
    });

    fs.writeFileSync(stubborn, '');
    for (const action of ['stop', 'restart']) {
      const [err, result] = await control(action);
      const still = await pids();
      checks.add(
        `one that ignores it is left open (${action})`,
        !err && result?.Success === false && result.StillRunning === true && still.length > 0,
        { err, result, still }
      );
    }
    await step('the server can force stop it', 'force-stop', (app) => !app.IsRunning);

    const [refused] = await control('stop', `not-there-${NAME}`);
    checks.add('an application the client does not have is refused', !!refused, refused);
    await call(`window.API.RemoveClientApplicationCritical(${uuid}, ${JSON.stringify(NAME)})`);
  } finally {
    for (const pid of await pids()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
}

module.exports = { checkApplications };
