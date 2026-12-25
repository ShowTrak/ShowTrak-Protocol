'use strict';
// Run-as-administrator checks for interop.js (Server 3.38.0+, Client 3.32.0+).
//
// Run after the Live Terminal checks, which leave client encryption on
// Preferred and a client that can encrypt on an encrypted connection.
//
//   new Server + new Client    the client says whether it can run a script as
//                              administrator; a script set to is then run that
//                              way (or refused with the reason, never run
//                              without), an ordinary one is not, and the
//                              setting is changed from the Script Manager's own
//                              API. None of it over a plain connection.
//   new Server + older Client  a script set to run as administrator is not
//                              sent at all, and the execution says why
//   older Server               nothing to check
//
// What "can run as administrator" means depends on the machine the run is on:
//
//   passwordless sudo (CI, a dev box)   real root, through the helper
//   --elevation direct                  the helper is started as this account
//                                       (SHOWTRAK_ELEVATION_TEST=direct, source
//                                       runs only): everything but the rights
//   the helper installed by hand        real rights, through the helper
//   anything else                       the client says it cannot, and why
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const U = require('./util');
const A = require('./apps');
const { rendererEval } = require('./cdp');
const { SERVER_SINCE, CLIENT_SINCE } = require('./encryption');

const WINDOWS = process.platform === 'win32';
const SCRIPT_ID = 'Admin_Check';

// Prints who it runs as, the same two lines on every platform:
//   ADMIN-LEVEL-high-END     root, or an elevated Windows process (medium otherwise)
//   ADMIN-HELPER-1-END       started by the administrator helper (0 otherwise)
const ADMIN_SCRIPT = {
  name: 'Admin Check',
  elevated: true,
  sh: [
    '#!/bin/sh',
    'if [ "$(id -u)" = "0" ]; then echo "ADMIN-LEVEL-high-END"; else echo "ADMIN-LEVEL-medium-END"; fi',
    'echo "ADMIN-HELPER-${SHOWTRAK_ELEVATED:-0}-END"',
    'echo "ADMIN-HOME-$HOME-END"',
    '',
  ].join('\n'),
  bat: [
    '@echo off',
    'whoami /groups | find "S-1-16-12288" >nul && (echo ADMIN-LEVEL-high-END) || (echo ADMIN-LEVEL-medium-END)',
    'if defined SHOWTRAK_ELEVATED (echo ADMIN-HELPER-%SHOWTRAK_ELEVATED%-END) else (echo ADMIN-HELPER-0-END)',
    '',
  ].join('\r\n'),
};

// Whether sudo lets this account in without asking. -n never prompts.
function sudoNeedsNoPassword() {
  if (WINDOWS) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('sudo', ['-n', 'true'], { timeout: 10000 }, (err) => resolve(!err));
  });
}

// Files under dir that belong to root: what a helper running as root must
// never leave in the folders of the account it works for.
function rootOwned(dir, limit = 10) {
  const found = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= limit) return;
      const p = path.join(d, entry.name);
      try {
        if (fs.lstatSync(p).uid === 0) found.push(path.relative(dir, p));
      } catch {
        /* gone */
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(p);
    }
  };
  walk(dir);
  return found;
}

/**
 * @param {object} o
 * @param {object} o.stack
 * @param {object} o.checks    U.Checks
 * @param {number} o.devtools  DevTools port of the server renderer
 * @param {object} o.result    run result, for extra detail
 * @param {Function|null} o.run  async (scriptId) => { ack, exec }, or
 *   { ack, missing } when the server never said how the run ended
 * @param {object} o.executions  lib/executions.js: every execution the server pushed
 * @param {string} [o.mode]    'direct' when the client was started in test mode
 */
async function checkElevation({ stack, checks, devtools, result, run, executions, mode = '' }) {
  const serverHas = U.atLeast(stack.server.version, SERVER_SINCE);
  const clientHas = U.atLeast(stack.client.version, CLIENT_SINCE);
  if (!serverHas) {
    checks.skip('run as administrator', `server ${stack.server.version} has none`);
    return;
  }
  if (!run) {
    checks.skip('run as administrator', 'no way to run a script on this server');
    return;
  }

  const uuid = JSON.stringify(stack.uuid);
  const evaluate = (expression, timeoutMs) => rendererEval(devtools, expression, timeoutMs);
  const view = async () => {
    const client = await evaluate(`window.API.GetClient(${uuid})`);
    return client
      ? { Online: client.Online, Encrypted: client.Encrypted, ...(client.Elevation || {}) }
      : null;
  };
  const untilView = (predicate, timeoutMs) =>
    U.poll(
      async () => {
        const now = await view();
        return now && predicate(now) ? now : null;
      },
      timeoutMs,
      500
    );
  const setSetting = async (key, value) => {
    const reply = await evaluate(
      `window.API.SetSetting(${JSON.stringify(key)}, ${JSON.stringify(value)})`
    ).catch((err) => [String(err.message)]);
    return Array.isArray(reply) ? reply[0] : null;
  };
  const listed = async () => {
    const list = await evaluate(`window.API.GetScriptManagerList()`);
    return Array.isArray(list) ? list.find((entry) => entry.id === SCRIPT_ID) || null : null;
  };
  const consoleOf = async (exec) => {
    if (!exec) return '';
    const reply = await evaluate(
      `window.API.GetScriptExecutionOutput(${JSON.stringify(exec.RequestID)}, 0)`
    ).catch(() => null);
    const entries = Array.isArray(reply) && reply[1] ? reply[1].Entries : null;
    return Array.isArray(entries) ? entries.map((e) => `${e.Kind}: ${e.Text}`).join('\n') : '';
  };
  // The first run after a change can race the client fetching it.
  const runSettled = async (wanted) => {
    let last = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      last = await run(SCRIPT_ID);
      if (!last.ack || !last.ack.ok) return last;
      if (last.exec && wanted(last.exec)) return last;
      await U.sleep(3000);
    }
    return last;
  };
  const brief = (ran) =>
    ran && ran.exec
      ? { Status: ran.exec.Status, Error: ran.exec.Error }
      : ran && (ran.missing || ran.ack);

  const entry = await listed();
  checks.add(
    'the script set to run as administrator is listed as one',
    !!entry && entry.elevated === true,
    entry ? { id: entry.id, elevated: entry.elevated, valid: entry.valid } : 'not listed'
  );

  // --- An older client: never sent, and told why ------------------------------------
  if (!clientHas) {
    const now = await view();
    checks.add(
      'an older client says nothing about administrator rights',
      !!now && now.Available === undefined,
      now || 'no client'
    );
    const refused = await run(SCRIPT_ID);
    checks.add(
      'a script set to run as administrator is not sent to an older client, and says why',
      !!refused.exec &&
        refused.exec.Status === 'Failed' &&
        /Cannot run as administrator: .*3\.32\.0 or newer/.test(String(refused.exec.Error)),
      brief(refused)
    );
    return;
  }

  // --- What the client says it can do --------------------------------------------------
  const said = await untilView(
    (v) => v.Online && v.Encrypted === true && typeof v.Available === 'boolean',
    30000
  );
  checks.add(
    'client says whether it can run scripts as administrator',
    !!said &&
      (said.Available
        ? said.Reason === null && ['native', 'helper'].includes(said.Mode)
        : ['not-installed', 'unsupported'].includes(said.Reason) && said.Mode === null),
    said || (await view())
  );
  if (!said) return;
  result.elevation = { available: said.Available, mode: said.Mode, reason: said.Reason };

  const passwordless = await sudoNeedsNoPassword();
  if (mode === 'direct' || passwordless) {
    // The harness knows this machine can: so must the client.
    checks.add(
      mode === 'direct'
        ? 'in test mode the client offers its helper'
        : 'with sudo needing no password, the client offers its helper without installing anything',
      said.Available === true && said.Mode === 'helper',
      said
    );
  }
  // Real rights are expected unless the helper is only being tried out.
  const realRights = said.Available && (said.Mode === 'native' || mode !== 'direct');

  if (said.Available) {
    // --- Run as administrator ------------------------------------------------------------
    const ran = await runSettled((exec) => exec.Status === 'Completed');
    checks.add(
      'a script set to run as administrator runs to Completed',
      !!ran.exec && ran.exec.Status === 'Completed',
      brief(ran)
    );
    const text = await consoleOf(ran.exec);
    result.elevation.console = text;
    checks.add(
      'the execution says it was sent to run as administrator',
      /to run as administrator/.test(text),
      text
    );
    if (said.Mode === 'helper') {
      checks.add(
        'it was started by the administrator helper',
        /ADMIN-HELPER-1-END/.test(text),
        text
      );
    }
    if (realRights) {
      checks.add('it ran with administrator rights', /ADMIN-LEVEL-high-END/.test(text), text);
    } else {
      checks.skip('it ran with administrator rights', 'the helper is only being tried out here');
    }
    if (!WINDOWS && realRights && said.Mode === 'helper') {
      // Root's own home, not that of the account the client runs as: a program
      // told it is root while HOME names somebody else's folder leaves
      // root-owned files there.
      const home = /ADMIN-HOME-(.*)-END/.exec(text);
      checks.add(
        'as root, HOME is not the home of the account the client runs as',
        !!home && home[1] !== stack.clientSandbox.home && home[1].length > 0,
        home ? home[1] : text
      );
      const left = rootOwned(stack.clientSandbox.dir);
      checks.add('nothing owned by root is left in the client’s folders', left.length === 0, left);
    }
  } else {
    // --- Cannot: refused with the reason, and nothing is run ------------------------------
    const refused = await run(SCRIPT_ID);
    checks.add(
      'a client that cannot run as administrator is not sent the script, and the execution says why',
      !!refused.exec &&
        refused.exec.Status === 'Failed' &&
        /^Cannot run as administrator: /.test(String(refused.exec.Error)),
      brief(refused)
    );
    const text = await consoleOf(refused.exec);
    checks.add('nothing of the script ran', !/ADMIN-LEVEL/.test(text), text);
  }

  // --- Changing the setting, the way the Script Manager does ---------------------------
  const save = async (elevated) => {
    const reply = await evaluate(
      `(async () => {
        const [err, fields] = await window.API.GetScriptConfig(${JSON.stringify(SCRIPT_ID)});
        if (err) return [err, null];
        return window.API.SaveScriptConfig(${JSON.stringify(SCRIPT_ID)}, {
          ...fields, elevated: ${elevated ? 'true' : 'false'},
        });
      })()`,
      20000
    ).catch((err) => [String(err.message), null]);
    return Array.isArray(reply) ? reply[0] : 'unexpected reply';
  };
  const manifest = () =>
    U.readJson(path.join(stack.serverData, 'Scripts', SCRIPT_ID, 'Script.json'), null);
  // A changed script is deployed to the client again by the server itself, about
  // half a second after the change, and a deployment clears every finished row
  // from the server's list of executions. A run asked for in that half second
  // can finish and be cleared before the server has pushed its row once (a
  // refused run finishes the moment it is queued): the run then has no result
  // anybody could have seen. So after a change nothing is asked for until that
  // deployment has finished.
  const deployed = async (since) => {
    const row = await executions.untilDeployed(stack.uuid, since);
    if (!row) U.log('the changed script was not deployed again within 20 s; carrying on');
  };

  let changed = Date.now();
  let err = await save(false);
  let now = await listed();
  checks.add(
    'switching "Run as Administrator" off is saved',
    !err && !!now && now.elevated === false && !('Elevated' in (manifest() || { Elevated: 1 })),
    err || { listed: now && now.elevated, manifest: manifest() }
  );
  await deployed(changed);
  // Sent as an ordinary script now, whatever the client could do.
  const plain = await runSettled((exec) => exec.Status === 'Completed');
  const plainText = await consoleOf(plain.exec);
  checks.add(
    'switched off, the script runs as an ordinary one',
    !!plain.exec &&
      plain.exec.Status === 'Completed' &&
      /ADMIN-HELPER-0-END/.test(plainText) &&
      !/to run as administrator/.test(plainText),
    plain.exec ? plainText || brief(plain) : brief(plain)
  );
  const harnessIsAdmin = !WINDOWS && typeof process.getuid === 'function' && process.getuid() === 0;
  if (!WINDOWS && !harnessIsAdmin) {
    checks.add(
      'an ordinary run has no administrator rights',
      /ADMIN-LEVEL-medium-END/.test(plainText),
      plainText
    );
  }

  changed = Date.now();
  err = await save(true);
  now = await listed();
  checks.add(
    'switching "Run as Administrator" back on is saved',
    !err && !!now && now.elevated === true && (manifest() || {}).Elevated === true,
    err || { listed: now && now.elevated, manifest: manifest() }
  );
  await deployed(changed);
  if (said.Available) {
    // The change reaches the client (its copy of Script.json is fetched again)
    // before a run with those rights is let through.
    const again = await runSettled((exec) => exec.Status === 'Completed');
    const againText = await consoleOf(again.exec);
    checks.add(
      'switched back on, it runs as administrator again',
      !!again.exec &&
        again.exec.Status === 'Completed' &&
        /to run as administrator/.test(againText) &&
        (said.Mode !== 'helper' || /ADMIN-HELPER-1-END/.test(againText)),
      again.exec ? againText || brief(again) : brief(again)
    );
  }

  // --- Only ever over an encrypted connection ---------------------------------------------
  err = await setSetting('CLIENT_ENCRYPTION', 'Off');
  const unencrypted = await untilView(
    (v) => v.Online && v.Encrypted === false && v.Available === false,
    40000
  );
  checks.add(
    'an unencrypted client cannot be asked to run as administrator',
    !err && !!unencrypted && unencrypted.Reason === 'unencrypted',
    err || unencrypted || (await view())
  );
  const refusedPlain = await run(SCRIPT_ID);
  const refusedText = await consoleOf(refusedPlain.exec);
  checks.add(
    'over an unencrypted connection the script is refused, not run without',
    !!refusedPlain.exec &&
      refusedPlain.exec.Status === 'Failed' &&
      /encrypted connection/.test(String(refusedPlain.exec.Error)) &&
      !/ADMIN-LEVEL/.test(refusedText),
    brief(refusedPlain)
  );
  err = await setSetting('CLIENT_ENCRYPTION', 'Preferred');
  const back = await untilView(
    (v) => v.Online && v.Encrypted === true && v.Available === said.Available,
    40000
  );
  checks.add(
    'what the client can do is known again once the connection is encrypted',
    !err && !!back,
    err || back || (await view())
  );

  // The helper stops by itself once it has nothing to do; it must not have
  // taken the client with it, nor left anything in the client's log.
  const helperLog = A.scanLogs(
    stack.clientSandbox.dir,
    /administrator helper.*(crash|TypeError)/i,
    5
  );
  checks.add('the helper left no errors in the client log', helperLog.length === 0, helperLog);
}

module.exports = { checkElevation, ADMIN_SCRIPT, SCRIPT_ID };
