'use strict';
// Interop check with REAL apps: one ShowTrak Client adopted by one ShowTrak
// Server, both sandboxed. Any server/client version pair can be tested, which is
// how the matrix proves a new server still works with older clients and the
// other way round.
//
//   node interop.js --server <built server dir> --client <built client dir> [--label name] [--secs 30] [--out result.json]
//
// Exit code 0 when every check passes, 1 when one fails, 2 when the run broke.
// Results are written to <work>/result.json.
const fs = require('node:fs');
const path = require('node:path');
const U = require('./lib/util');
const A = require('./lib/apps');
const { startStack, waitClientOnline, logProblems, CLIENT_SLUG } = require('./lib/stack');
const { Executions } = require('./lib/executions');
const { rendererEval } = require('./lib/cdp');
const { checkEncryption } = require('./lib/encryption');
const { checkTerminal } = require('./lib/terminal');
const { checkElevation } = require('./lib/elevation');
const { checkFilesTab } = require('./lib/files');
const { checkBetweenClients } = require('./lib/files-between-clients');
const { checkRemoteDesktop } = require('./lib/remote-desktop');
const { checkServices } = require('./lib/services');
const { checkApplications } = require('./lib/applications');
const { minimumClientVersion, checkOutdated } = require('./lib/outdated');

const opts = U.parseArgs(process.argv.slice(2), {
  server: null,
  client: null,
  label: 'interop',
  secs: 30,
  out: null,
  // For a client older than the server supports: the built client that takes its
  // place once the rest was checked, as an update would.
  updateTo: '',
  // A packaged Client's executable to run instead of `electron <client dir>`.
  clientExe: '',
  // 'direct': start the client so that its administrator helper runs as this
  // account (source runs only). Everything about running as administrator is
  // then checked except the rights themselves, on a machine where nobody can
  // type an administrator's password.
  elevation: '',
  // A work folder of your choosing instead of a fresh one under work/. It is
  // emptied first. For a run whose paths must be the same as the last one's:
  // an administrator helper installed for the client of one run (Windows
  // names its task after where the client keeps its files) is then still the
  // helper of the next.
  work: '',
});
if (!opts.server || !opts.client) {
  console.error(
    'usage: node interop.js --server <dir> --client <dir> [--client-exe <packaged app>] [--elevation direct] [--update-to <newer client dir>] [--work <dir>] [--label name] [--secs 30]'
  );
  process.exit(2);
}

// Fields every supported client fills in on every platform.
const REQUIRED_TELEMETRY = [
  'Hostname',
  'IP',
  'OperatingSystem',
  'Vitals',
  'NetworkInterfaces',
  'StorageStatus',
];

async function main() {
  let work;
  if (opts.work) {
    work = path.resolve(String(opts.work));
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true });
  } else {
    work = U.workDir(`interop-${opts.label}`);
  }
  const checks = new U.Checks(opts.label);
  const devtools = await U.freePort();
  const stack = await startStack({
    server: opts.server,
    client: opts.client,
    clientExe: opts.clientExe ? path.resolve(String(opts.clientExe)) : '',
    work,
    devtools,
    clientDevtools: await U.freePort(),
    ownDisplay: true,
    clientEnv: opts.elevation === 'direct' ? { SHOWTRAK_ELEVATION_TEST: 'direct' } : null,
  });
  const result = {
    label: opts.label,
    server: stack.server.version,
    client: stack.client.version,
    work,
  };
  const finish = () => {
    result.checks = checks.list;
    result.passed = checks.failed.length === 0;
    fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(result, null, 2));
    if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(result, null, 2));
    U.log(
      `${opts.label}: ${checks.summary()} (server ${result.server}, client ${result.client}); details in ${work}`
    );
    return result.passed ? 0 : 1;
  };
  let sdk;
  try {
    // An /sdk subscriber with the integration API key: what Companion and other
    // integrations see.
    const { io } = require('socket.io-client');
    sdk = io(`${stack.url}/sdk`, {
      transports: ['websocket'],
      forceNew: true,
      auth: { apiKey: stack.apiKey },
    });
    const seen = { updates: 0, last: null, events: {} };
    const executions = new Executions();
    sdk.onAny((event, payload) => {
      seen.events[event] = (seen.events[event] || 0) + 1;
      if (event === 'ClientUpdated' && payload && payload.UUID === stack.uuid) {
        seen.updates++;
        seen.last = payload;
      }
      if (event === 'UpdateScriptExecutions') executions.record(payload);
    });
    const command = (name, args) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, detail: 'no ack within 10 s' }), 10000);
        sdk.emit('command', name, args, (res) => {
          clearTimeout(timer);
          resolve(res || { ok: false, detail: 'empty ack' });
        });
      });

    // --- Adoption and liveness -------------------------------------------------
    let online = null;
    try {
      online = await waitClientOnline(stack, 90000);
    } catch (err) {
      checks.add('client comes online', false, String(err.message));
      throw new Error('client never came online; nothing else can be checked', { cause: err });
    }
    result.secondsToOnline = (Date.now() - stack.clientStartedAt) / 1000;
    checks.add('client comes online', !!online, `${result.secondsToOnline}s`);
    checks.add('server reports the client version', online.Version === stack.client.version, {
      reported: online.Version,
      expected: stack.client.version,
    });

    // --- A client the server only updates (Server 3.38.1+) ------------------------
    const minimum = minimumClientVersion(opts.server);
    if (minimum && !U.atLeast(stack.client.version, minimum)) {
      const updateTo = opts.updateTo ? path.resolve(String(opts.updateTo)) : '';
      await checkOutdated({ stack, checks, devtools, result, command, minimum, updateTo });
      // Everything else is for clients the server works with, this one included
      // from now on, if it was updated.
      if (!updateTo) return finish();
    }

    // --- Telemetry reaches an /sdk subscriber ----------------------------------
    await U.sleep(Number(opts.secs) * 1000);
    const last = seen.last || {};
    result.sdkUpdates = seen.updates;
    checks.add(
      '/sdk receives ClientUpdated for the client',
      seen.updates >= 3,
      `${seen.updates} updates`
    );
    checks.add('/sdk sees the client online', last.Online === true, { Online: last.Online });
    const nonEmpty = (v) =>
      Array.isArray(v)
        ? v.length > 0
        : v && typeof v === 'object'
          ? Object.keys(v).length > 0
          : !!v;
    const missing = REQUIRED_TELEMETRY.filter((k) => !nonEmpty(last[k]));
    checks.add('telemetry fields are filled in', missing.length === 0, { missing });
    result.telemetry = Object.fromEntries(
      Object.keys(last)
        .sort()
        .map((k) => [k, nonEmpty(last[k])])
    );

    // --- Scripts: deploy, run, fail, console output ------------------------------
    const executionsOnSdk = U.atLeast(stack.server.version, '3.34.0');
    // Each run answers with its own execution: two runs of one script a
    // moment apart are told apart by what has already been handed back.
    //
    // The execution is looked for among every row the server has pushed, not
    // only in its newest list: a finished row is cleared from the list by the
    // next deployment of the scripts, which can be a fraction of a second later.
    const handedBack = new Set();
    const runAndSettle = async (scriptSlug) => {
      const asked = Date.now();
      const marks = {
        server: A.logMarks(stack.serverSandbox.dir),
        client: A.logMarks(stack.clientSandbox.dir),
      };
      const ack = await command('script.client', { slug: CLIENT_SLUG, scriptSlug });
      if (!ack.ok) return { ack };
      const started = Date.now();
      const exec = await executions.until(
        (e) =>
          e.Script &&
          e.Script.ID === scriptSlug &&
          e.Status !== 'Pending' &&
          e.Timer.Start >= started - 2000 &&
          !handedBack.has(e.RequestID),
        30000
      );
      if (exec) {
        handedBack.add(exec.RequestID);
        return { ack, exec };
      }
      // The server took the run and never said how it ended. What it did say,
      // and what both apps wrote down meanwhile, is all there is to explain it,
      // so it goes with the result (and into the output, where a CI log keeps it).
      const missing = {
        ack,
        asked: U.clock(asked),
        waitedMs: Date.now() - started,
        pushed: executions.timeline(asked - 1000),
        server: A.logsSince(stack.serverSandbox.dir, marks.server),
        client: A.logsSince(stack.clientSandbox.dir, marks.client),
      };
      U.log(
        `${scriptSlug} was asked for at ${missing.asked} and the server pushed no finished execution of it within ${missing.waitedMs} ms`
      );
      for (const line of missing.pushed) U.log(`  pushed  ${line}`);
      if (!missing.pushed.length) U.log('  pushed  nothing');
      for (const line of missing.server) U.log(`  server  ${line}`);
      for (const line of missing.client) U.log(`  client  ${line}`);
      return { ack, missing };
    };
    if (!executionsOnSdk) {
      checks.skip('script runs', `server ${stack.server.version} does not push executions to /sdk`);
    } else {
      // The first run can race the client downloading the scripts.
      let ok = null;
      for (let i = 0; i < 8; i++) {
        ok = await runAndSettle('Console_Check');
        if (!ok.ack.ok || (ok.exec && ok.exec.Status === 'Completed')) break;
        U.log(
          `warm-up ${i + 1}: ${ok.exec ? `${ok.exec.Status} (${ok.exec.Error})` : 'no result'}; waiting for deployment`
        );
        await U.sleep(3000);
      }
      checks.add('script.client command accepted', ok.ack.ok, ok.ack);
      checks.add(
        'script runs to Completed on the client',
        ok.exec && ok.exec.Status === 'Completed',
        ok.exec || ok.missing || 'no result'
      );
      const fail = await runAndSettle('Fail_Check');
      checks.add(
        'failing script reports Failed',
        fail.exec && fail.exec.Status === 'Failed',
        fail.exec || fail.missing || fail.ack
      );

      // The execution console (server 3.32+) streams output from clients that
      // advertise it (3.29+); read it from the server's own renderer.
      const hasConsole = await rendererEval(
        devtools,
        "typeof window.API === 'object' && typeof window.API.GetScriptExecutionOutput === 'function'"
      ).catch(() => false);
      if (!hasConsole) {
        checks.skip(
          'execution console output',
          `server ${stack.server.version} has no execution console`
        );
      } else if (ok.exec) {
        const reply = await rendererEval(
          devtools,
          `window.API.GetScriptExecutionOutput(${JSON.stringify(ok.exec.RequestID)}, 0)`
        ).catch((err) => [String(err.message), null]);
        const [err, view] = Array.isArray(reply) ? reply : ['unexpected reply', null];
        const text =
          view && Array.isArray(view.Entries)
            ? view.Entries.map((e) => `${e.Kind}: ${e.Text}`).join('\n')
            : '';
        result.consoleOutput = text;
        if (U.atLeast(stack.client.version, '3.29.0')) {
          checks.add(
            'execution console has the streamed stdout',
            !err && /step 3 of 3/.test(text),
            err || text
          );
          checks.add(
            'execution console has the stderr line',
            /example stderr line/.test(text),
            text
          );
        } else {
          checks.add('execution console answers for an older client', !err, err || 'ok');
        }
      }
    }

    // --- Client encryption (Server 3.38+, Client 3.32+) ----------------------------
    await checkEncryption({
      stack,
      checks,
      devtools,
      result,
      runScript: executionsOnSdk ? async () => (await runAndSettle('Console_Check')).exec : null,
    });

    // --- Service monitoring ----------------------------------------------------------
    await checkServices({ stack, checks, devtools, result, clientDir: stack.client.src });

    // --- Starting and stopping applications ------------------------------------------
    await checkApplications({ stack, checks, devtools, clientDir: stack.client.src, work });

    // --- Live Terminal (Server 3.38+, Client 3.32+) ---------------------------------
    await checkTerminal({ stack, checks, devtools, result, mode: opts.elevation });

    // --- Run as administrator (Server 3.38+, Client 3.32+) ---------------------------
    await checkElevation({
      stack,
      checks,
      devtools,
      result,
      run: executionsOnSdk ? runAndSettle : null,
      executions,
      mode: String(opts.elevation || ''),
    });

    // --- Remote Desktop (Server 3.38.1+, Client 3.32.1+) ------------------------------
    await checkRemoteDesktop({ stack, checks, devtools, result });

    // --- The Files tab (Server 3.38.1+, Client 3.32.1+) --------------------------------
    await checkFilesTab({ stack, checks, devtools, clientDir: stack.client.src });
    await checkBetweenClients({ stack, checks, devtools, clientDir: stack.client.src });

    // --- Nothing went wrong along the way ----------------------------------------
    const died = stack.launches
      .filter((l) => l.exited && !l.killed)
      .map((l) => path.basename(l.logFile));
    checks.add('server and client are still running', died.length === 0, { exited: died });
    const problems = logProblems(stack);
    result.logProblems = problems;
    checks.add(
      'server log has no rejections or crashes',
      problems.server.length === 0,
      problems.server
    );
    checks.add(
      'client log has no rejections or crashes',
      problems.client.length === 0,
      problems.client
    );
    result.sdkEvents = seen.events;
  } catch (err) {
    checks.add('run completes', false, err && err.message ? err.message : String(err));
    result.logProblems = logProblems(stack);
  } finally {
    if (sdk) sdk.close();
    await stack.stop();
  }
  return finish();
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`FAILED ${opts.label}:`, err && err.stack ? err.stack : err);
    process.exit(2);
  }
);
