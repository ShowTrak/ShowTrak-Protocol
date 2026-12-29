'use strict';
// Service monitoring checks for interop.js.
//
//   new Server + new Client    the client's services arrive, one can be monitored,
//                              it raises and clears a fault when it is not what
//                              it should be, and the server can stop, start and
//                              restart it
//   new Server + older Client  no services, and nothing said about them
//   older Server               the client keeps them to itself; nothing to check
//
// Which app has the feature is read from its build: it came in the middle of a
// line of pre-releases, so the version number does not tell.
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const U = require('./util');
const { rendererEval } = require('./cdp');

// A service of our own, of this account's systemd: starting and stopping it
// needs no rights and touches nothing of the machine's.
const UNIT = `st-e2e-check-${process.pid}.service`;

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 10000 }, (err) => resolve(!err));
  });
}
const startOwn = () =>
  run('systemd-run', ['--user', '--collect', '--quiet', `--unit=${UNIT}`, 'sleep', '300']);
const stopOwn = () => run('systemctl', ['--user', 'stop', UNIT]);

// One that is still there once it is stopped, unlike the one above: a unit file in
// the folder systemd forgets at sign-out. The server is asked to control this one.
const CONTROLLED = `st-e2e-control-${process.pid}.service`;
const UNIT_FOLDER = path.join(process.env.XDG_RUNTIME_DIR || '', 'systemd', 'user');
const reload = () => run('systemctl', ['--user', 'daemon-reload']);

async function installControlled() {
  if (!process.env.XDG_RUNTIME_DIR) return false;
  fs.mkdirSync(UNIT_FOLDER, { recursive: true });
  fs.writeFileSync(
    path.join(UNIT_FOLDER, CONTROLLED),
    '[Unit]\nDescription=ShowTrak end-to-end check\n[Service]\nExecStart=/bin/sleep 300\n'
  );
  return (await reload()) && run('systemctl', ['--user', 'start', CONTROLLED]);
}
const controlledPid = () =>
  new Promise((resolve) => {
    execFile(
      'systemctl',
      ['--user', 'show', '-p', 'MainPID', '--value', CONTROLLED],
      { timeout: 10000 },
      (err, stdout) => resolve(err ? 0 : Number(stdout))
    );
  });
async function removeControlled() {
  if (!process.env.XDG_RUNTIME_DIR) return;
  await run('systemctl', ['--user', 'stop', CONTROLLED]);
  fs.rmSync(path.join(UNIT_FOLDER, CONTROLLED), { force: true });
  await reload();
}

async function checkServices({ stack, checks, devtools, result, clientDir }) {
  const has = await rendererEval(
    devtools,
    "typeof window.API === 'object' && typeof window.API.GetClientServices === 'function'"
  ).catch(() => false);
  if (!has) {
    checks.skip('services', `server ${stack.server.version} does not monitor services`);
    return;
  }
  const uuid = JSON.stringify(stack.uuid);
  const call = (code, timeoutMs) => rendererEval(devtools, code, timeoutMs);
  const status = async () => (await call(`window.API.GetClient(${uuid})`))?.ServiceStatus ?? null;

  if (!fs.existsSync(path.join(clientDir, 'dist', 'Modules', 'ServiceMonitor'))) {
    checks.add('an older client has no services', (await status()) === null, await status());
    return;
  }

  const reported = await U.poll(async () => {
    const now = await status();
    return now && now.SampledAt ? now : null;
  }, 45000);
  if (reported && reported.Status.State === 'unsupported') {
    checks.skip('services', 'this machine has no service manager');
    return;
  }
  const list = (await call(`window.API.GetClientServices(${uuid})`)) || [];
  result.services = {
    administrator: reported?.Administrator,
    needAdministrator: reported?.NeedsAdministratorCount,
    count: list.length,
    running: list.filter((s) => s.State === 'running').length,
  };
  checks.add(
    "the client's services arrive",
    !!reported && reported.Status.State === 'ok' && list.length > 5 && result.services.running > 0,
    { status: reported && reported.Status, ...result.services }
  );
  checks.add(
    'the pushed client carries only monitored services',
    !!reported && reported.TotalCount === list.length && reported.Monitored.length === 0,
    { total: reported?.TotalCount, monitored: reported?.Monitored.length }
  );

  const mark = (service, Expected) =>
    call(
      `window.API.MarkClientServiceCritical(${uuid}, ${JSON.stringify({ Name: service.Name, Scope: service.Scope, Expected })})`
    );
  const unmark = (service) =>
    call(`window.API.RemoveClientServiceCritical(${uuid}, ${JSON.stringify(service.Key)})`);
  const monitored = async (service) => {
    const Found = ((await status())?.Monitored || []).find((s) => s.Key === service.Key);
    return Found || null;
  };
  // Null when it never got there; what was seen last goes with the failed check.
  const settles = (service, faulty, timeoutMs) =>
    U.poll(async () => {
      const now = await monitored(service);
      return now && now.Issues.length > 0 === faulty ? now : null;
    }, timeoutMs);

  const running = list.find((s) => s.State === 'running');
  if (running) {
    const [err] = await mark(running, 'running');
    const fine = await settles(running, false, 5000);
    checks.add('a running service can be monitored', !err && !!fine, err || fine);
    await mark(running, 'stopped');
    const faulty = await settles(running, true, 5000);
    checks.add('it is a fault once it should be stopped', !!faulty, faulty || 'no fault');
    await unmark(running);
    checks.add('it is let go again', (await monitored(running)) === null, running.Key);
  }

  if (process.platform !== 'linux' || !(await startOwn())) {
    checks.skip('a service that stops', 'no service of our own can be started here');
    return;
  }
  try {
    const own = await U.poll(async () => {
      const all = (await call(`window.API.GetClientServices(${uuid})`)) || [];
      return all.find((s) => s.Name === UNIT && s.State === 'running') || null;
    }, 45000);
    checks.add('a service that was just started shows up', !!own, UNIT);
    if (!own) return;
    await mark(own, 'running');
    await settles(own, false, 5000);
    await stopOwn();
    const down = await settles(own, true, 45000);
    checks.add('a monitored service that stops is a fault', !!down, down || (await monitored(own)));
    await startOwn();
    const back = await settles(own, false, 45000);
    checks.add('and is no longer once it runs again', !!back, back || (await monitored(own)));
    await unmark(own);
  } finally {
    await stopOwn();
  }
  await checkControl({ checks, call, uuid, clientDir });
}

/** The server stops, starts and restarts a service of our own. */
async function checkControl({ checks, call, uuid, clientDir }) {
  const has =
    (await call("typeof window.API.ControlClientService === 'function'")) &&
    fs.existsSync(path.join(clientDir, 'dist', 'Modules', 'ServiceMonitor', 'control.js'));
  if (!has) {
    checks.skip('controlling a service', 'one of the two apps cannot do it');
    return;
  }
  try {
    if (!(await installControlled())) {
      checks.skip('controlling a service', 'no service of our own can be installed here');
      return;
    }
    const look = async () => {
      const all = (await call(`window.API.GetClientServices(${uuid})`)) || [];
      return all.find((s) => s.Name === CONTROLLED) || null;
    };
    const settles = (test, timeoutMs) =>
      U.poll(async () => {
        const now = await look();
        return now && test(now) ? now : null;
      }, timeoutMs);
    const control = (Action, Name = CONTROLLED) =>
      // As long as the server waits for the client.
      call(
        `window.API.ControlClientService(${uuid}, ${JSON.stringify({ Name, Scope: 'user', Action })})`,
        80000
      );
    const before = await settles((s) => s.State === 'running', 45000);
    if (!before) {
      checks.add('a service of our own shows up to be controlled', false, await look());
      return;
    }
    const steps = [
      ['stop', (s) => s.State === 'stopped'],
      ['start', (s) => s.State === 'running'],
      ['restart', (s) => s.State === 'running'],
    ];
    let pid = null;
    for (const [action, there] of steps) {
      if (action === 'restart') pid = await controlledPid();
      const [err] = await control(action);
      // The state comes along with the answer, not with the next slow read.
      const now = await settles(there, 5000);
      checks.add(`the server can ${action} a service`, !err && !!now, err || now || (await look()));
    }
    const after = await controlledPid();
    checks.add('the restart ran it anew', !!pid && !!after && pid !== after, { pid, after });
    const [refused] = await control('stop', `not-there-${CONTROLLED}`);
    checks.add('a service the client does not have is refused', !!refused, refused);
  } finally {
    await removeControlled();
  }
}

module.exports = { checkServices };
