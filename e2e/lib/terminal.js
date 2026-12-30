'use strict';
// Live Terminal checks for interop.js (Server 3.38.0+, Client 3.32.0+).
//
// Run after the client encryption checks, which leave the setting on Preferred
// and a client that can encrypt on an encrypted connection.
//
//   new Server + new Client    a shell opens over the encrypted connection, runs
//                              a command and is gone from the client once the
//                              session is closed; the Terminal tab sits below
//                              Info and drives the same thing; switching the
//                              feature or the encryption off ends the session
//   new Server + older Client  the server refuses to open one, and says why
//   older Server               nothing to check
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const U = require('./util');
const { rendererEval, openSession } = require('./cdp');
const { SERVER_SINCE, CLIENT_SINCE } = require('./encryption');

const WINDOWS = process.platform === 'win32';
// Shells with no completion of their own: Tab is just a tab to them.
const NO_COMPLETION = new Set(['sh', 'dash']);

/** The Terminal tab right below Info, with at most Remote Desktop between them. */
function isNearInfo(tabs) {
  const between = tabs.slice(tabs.indexOf('info') + 1, tabs.indexOf('terminal'));
  return (
    tabs.includes('info') &&
    tabs.indexOf('terminal') > tabs.indexOf('info') &&
    between.every((tab) => tab === 'remote-desktop')
  );
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Whether sudo lets this account in without asking for a password. Asked with
// -n, which never prompts and never counts as a failed attempt.
function sudoNeedsNoPassword() {
  return new Promise((resolve) => {
    execFile('sudo', ['-n', 'true'], { timeout: 10000 }, (err) => resolve(!err));
  });
}

// Whether sudo turns this account away outright: it is in none of sudo's rules,
// so there is no password that would let it in and sudo says so and stops.
function sudoRefusesAccount() {
  if (WINDOWS) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('sudo', ['-n', '-v'], { timeout: 10000 }, (err, _stdout, stderr) =>
      resolve(!!err && /may not run sudo|not in the sudoers|not allowed/i.test(String(stderr)))
    );
  });
}

/**
 * The keyboard, with the Terminal tab connected: real key presses, because a
 * shell completes names on Tab and a page moves focus with it. (A key event
 * made by a script would show neither.)
 *
 * The shell is on this machine too, so the files it is asked to complete are
 * made here.
 */
async function checkKeys({ checks, devtools, shell }) {
  const id = shell && shell.ID ? String(shell.ID) : '';
  if (NO_COMPLETION.has(id)) {
    checks.skip('tab completion', `${id} completes nothing`);
    return;
  }
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'st-keys-'));
  const token = `KEYS-${process.pid}-${Date.now() % 100000}`;
  fs.writeFileSync(path.join(dir, 'only-one-like-it.txt'), `${token}\n`);
  fs.writeFileSync(path.join(dir, 'same-start-first.txt'), '');
  fs.writeFileSync(path.join(dir, 'same-start-other.txt'), '');

  const keys = await openSession(devtools);
  const lines = () =>
    keys.evaluate(
      `document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN .xterm-rows').innerText
        .split('\\n').map((line) => line.trimEnd()).filter(Boolean)`
    );
  const last = async () => (await lines()).slice(-1)[0] || '';
  const until = (test, timeoutMs = 8000) =>
    U.poll(async () => ((await test()) ? true : null), timeoutMs, 200);
  const focused = () =>
    keys.evaluate(
      `document.activeElement === document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN textarea')`
    );
  const show = WINDOWS ? 'type' : 'cat';
  try {
    await keys.evaluate(`document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN textarea').focus()`);
    await keys.type(`cd "${dir}"`);
    await keys.key('Enter');
    await U.sleep(600);
    await keys.type(WINDOWS ? 'cls' : 'clear');
    await keys.key('Enter');
    await U.sleep(600);

    // One name it can only be: Tab writes the rest of it.
    await keys.type(`${show} only-`);
    await keys.key('Tab');
    const completed = await until(async () => /only-one-like-it\.txt/.test(await last()));
    checks.add('Tab completes a file name in the terminal', !!completed, await last());
    checks.add('Tab leaves the keyboard in the terminal', (await focused()) === true);
    // The file's contents, so the shell really has the whole name on its line.
    await keys.key('Enter');
    const ran = await until(async () => (await lines()).some((line) => line === token));
    checks.add('the completed command runs', !!ran, (await lines()).slice(-4));

    if (WINDOWS) {
      // PowerShell and cmd put the first match on the line; Tab again walks on.
      await keys.type(`${show} same-`);
      await keys.key('Tab');
      const first = await until(async () => /same-start-first\.txt/.test(await last()));
      checks.add('Tab offers the first of several names', !!first, await last());
    } else {
      // Two names it could be: Tab writes as far as they agree, and asked
      // again the shell lists them.
      await keys.type(`${show} same-`);
      await keys.key('Tab');
      const agreed = await until(async () => /same-start-(?!first|other)/.test(await last()));
      checks.add('Tab completes as far as the names agree', !!agreed, await last());
      let listed = false;
      for (let press = 0; press < 3 && !listed; press++) {
        await keys.key('Tab');
        listed = !!(await until(async () => {
          const text = (await lines()).join('\n');
          return /same-start-first\.txt/.test(text) && /same-start-other\.txt/.test(text);
        }, 1500));
      }
      checks.add('Tab again lists the names to choose from', listed, (await lines()).slice(-4));
    }
    await keys.key('c', { ctrl: true });
    await U.sleep(400);

    if (!WINDOWS) {
      // A shell answers a key it can do nothing with by ringing the bell (Tab
      // on a name with several endings). It is shown, never played.
      await keys.evaluate(
        `(() => {
          const pane = document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN');
          window.__stBell = pane.classList.contains('is-bell');
          new MutationObserver(() => {
            if (pane.classList.contains('is-bell')) window.__stBell = true;
          }).observe(pane, { attributes: true, attributeFilter: ['class'] });
        })()`
      );
      await keys.type(`printf '\\a'`);
      await keys.key('Enter');
      const rang = await until(() => keys.evaluate(`window.__stBell === true`), 5000);
      checks.add('the bell is shown on the terminal', !!rang);

      // The shell lays its line and its lists out for the size it was told;
      // that has to be the size of the screen they are drawn on.
      await keys.type('clear');
      await keys.key('Enter');
      await U.sleep(500);
      await keys.type('stty size');
      await keys.key('Enter');
      const sized = await U.poll(
        async () => {
          for (const line of await lines()) {
            const match = /^(\d+) (\d+)$/.exec(line);
            if (match) return { rows: Number(match[1]), cols: Number(match[2]) };
          }
          return null;
        },
        8000,
        200
      );
      const screen = await keys.evaluate(
        `(() => {
          const root = document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN');
          const measure = root.querySelector('.xterm-char-measure-element');
          const cell = measure.getBoundingClientRect().width / (measure.textContent.length || 1);
          return {
            rows: root.querySelectorAll('.xterm-rows > div').length,
            cols: Math.round(root.querySelector('.xterm-screen').getBoundingClientRect().width / cell),
          };
        })()`
      );
      checks.add(
        'the shell is told the size of the screen it is drawn on',
        !!sized && sized.rows === screen.rows && sized.cols === screen.cols,
        { shell: sized, screen }
      );
    }
  } finally {
    keys.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @param {object} o
 * @param {object} o.stack
 * @param {object} o.checks    U.Checks
 * @param {number} o.devtools  DevTools port of the server renderer
 * @param {object} o.result    run result, for extra detail
 * @param {string} [o.mode]    'direct' when the client's helper is being tried
 *   out without administrator rights (see elevation.js)
 */
async function checkTerminal({ stack, checks, devtools, result, mode = '' }) {
  const serverHas = U.atLeast(stack.server.version, SERVER_SINCE);
  const clientHas = U.atLeast(stack.client.version, CLIENT_SINCE);
  if (!serverHas) {
    checks.skip('live terminal', `server ${stack.server.version} has none`);
    return;
  }

  const uuid = JSON.stringify(stack.uuid);
  const evaluate = (expression, timeoutMs) => rendererEval(devtools, expression, timeoutMs);
  const setSetting = async (key, value) => {
    const reply = await evaluate(
      `window.API.SetSetting(${JSON.stringify(key)}, ${JSON.stringify(value)})`
    ).catch((err) => [String(err.message)]);
    return Array.isArray(reply) ? reply[0] : null;
  };
  const view = async () => {
    const client = await evaluate(`window.API.GetClient(${uuid})`);
    return client
      ? { Online: client.Online, Encrypted: client.Encrypted, ...client.Terminal }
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
  // A session driven straight through the window's API, collecting what comes back.
  const open = (shell = null) =>
    evaluate(
      `(async () => {
        if (!window.__stTerm) {
          window.__stTerm = { out: '', exit: null, session: null };
          window.API.OnTerminalOutput((o) => {
            if (o.SessionID !== window.__stTerm.session) return;
            window.__stTerm.out += o.Data;
            window.API.AckTerminal(o.SessionID, o.Data.length);
          });
          window.API.OnTerminalExit((e) => {
            if (e.SessionID === window.__stTerm.session) window.__stTerm.exit = e;
          });
        }
        window.__stTerm.out = '';
        window.__stTerm.exit = null;
        window.__stTerm.session = null;
        const reply = await window.API.OpenTerminal(${uuid}, {
          Shell: ${JSON.stringify(shell)}, Cols: 100, Rows: 30,
        });
        if (reply && reply[1]) window.__stTerm.session = reply[1].SessionID;
        return reply;
      })()`,
      20000
    );
  const type = (text) =>
    evaluate(`window.API.WriteTerminal(window.__stTerm.session, ${JSON.stringify(text)})`);
  const output = () => evaluate(`window.__stTerm.out`);
  const exit = () => evaluate(`window.__stTerm.exit`);
  const untilOutput = (pattern, timeoutMs) =>
    U.poll(
      async () => {
        const text = await output();
        const match = pattern.exec(text || '');
        return match || null;
      },
      timeoutMs,
      300
    );
  const untilExit = (timeoutMs) => U.poll(async () => (await exit()) || null, timeoutMs, 300);

  if (!clientHas) {
    const now = await view();
    checks.add(
      'an older client reports no terminal',
      !!now && now.Available === undefined,
      now || 'no client'
    );
    const reply = await open();
    checks.add(
      'the server refuses to open a terminal on an older client, and says why',
      Array.isArray(reply) && /needs ShowTrak Client 3\.32\.0/.test(String(reply[0])),
      reply
    );
    return;
  }

  // --- Offered, over the encrypted connection --------------------------------------
  const offered = await untilView((v) => v.Online && v.Encrypted === true && v.Available, 30000);
  checks.add(
    'client offers a terminal on its encrypted connection',
    !!(offered && Array.isArray(offered.Shells) && offered.Shells.length > 0),
    offered || (await view())
  );

  // --- A session: open, run something, close ------------------------------------------
  let reply = await open();
  const opened = Array.isArray(reply) && !reply[0] && reply[1] && reply[1].SessionID;
  checks.add('a terminal opens', !!opened, reply);
  if (!opened) return;
  result.terminal = { shell: reply[1].Shell };

  // The arithmetic is done by the shell, so the marker cannot be the echo of
  // what was typed.
  await U.sleep(1500);
  await type(WINDOWS ? 'echo "ST-$(6*7)-PID-$PID-END"\r' : 'echo "ST-$((6*7))-PID-$$-END"\r');
  const ran = await untilOutput(/ST-42-PID-(\d+)-END/, 15000);
  checks.add(
    'a command typed on the server runs on the client',
    !!ran,
    (await output()).slice(-300)
  );
  const pid = ran ? Number(ran[1]) : 0;

  let during = await view();
  checks.add('the client shows a session as open', !!(during && during.Active), during);

  await evaluate(`window.API.ResizeTerminal(window.__stTerm.session, 132, 40)`);
  if (!WINDOWS) {
    await type('echo "COLS-$(tput cols)-END"\r');
    const resized = await untilOutput(/COLS-132-END/, 10000);
    checks.add('resizing reaches the shell', !!resized, (await output()).slice(-200));
  }

  await evaluate(`window.API.CloseTerminal(window.__stTerm.session)`);
  let ended = await untilExit(10000);
  checks.add('closing ends the session', !!(ended && ended.Reason === 'closed'), ended);
  if (pid) {
    const gone = await U.poll(() => (alive(pid) ? null : true), 10000, 300);
    checks.add('the shell is gone from the client once closed', !!gone, { pid });
  }
  during = await untilView((v) => !v.Active, 5000);
  checks.add('the client no longer shows a session', !!during, await view());

  // --- The shell exiting by itself -----------------------------------------------------
  reply = await open();
  await U.sleep(1500);
  await type('exit 3\r');
  ended = await untilExit(10000);
  checks.add(
    'a shell that exits reports its exit code',
    !!(ended && ended.ExitCode === 3 && !ended.Reason),
    ended || reply
  );

  // --- Every shell on offer ------------------------------------------------------------
  // Each is a different program started a different way; one that does not
  // start, or stops at once, should not be in the list.
  //
  // The administrator shell is sudo, unless the client has its administrator
  // helper, which then starts it. For an account sudo turns away outright, sudo
  // says so and stops: that shell is left out here and below.
  const byHelper = await evaluate(
    `window.API.GetClient(${uuid}).then((c) => !!(c && c.Elevation && c.Elevation.Available && c.Elevation.Mode === 'helper'))`
  ).catch(() => false);
  const turnedAway = !byHelper && (await sudoRefusesAccount());
  const started = [];
  for (const shell of offered ? offered.Shells : []) {
    if (turnedAway && shell.ID === 'administrator') continue;
    reply = await open(shell.ID);
    const up = Array.isArray(reply) && !reply[0] && reply[1] && reply[1].Shell.ID === shell.ID;
    // A prompt (or anything at all) and no exit: it is running and waiting.
    const spoke = up ? await untilOutput(/\S/, 10000) : null;
    await U.sleep(500);
    const stopped = await exit();
    started.push({ shell: shell.ID, up: !!up, spoke: !!spoke, stopped: stopped || null });
    if (up) {
      await evaluate(`window.API.CloseTerminal(window.__stTerm.session)`);
      await untilExit(10000);
    }
  }
  result.terminal.shells = started.map((entry) => entry.shell);
  checks.add(
    'every shell the client offers starts and waits for input',
    started.length > 0 && started.every((entry) => entry.up && entry.spoke && !entry.stopped),
    started
  );
  await untilView((v) => !v.Active, 5000);

  // --- Administrator rights ----------------------------------------------------------
  // Offered where the machine has sudo, and only ever opened by name. What sudo
  // does next is the machine's business: it lets this account straight in, or
  // asks for its password first. Nothing is typed at a password prompt.
  //
  // On Windows the shell is driven only when it is the administrator helper's
  // (the client says it has one): Windows' own sudo may ask at the machine's
  // screen, where nobody is. The helper's shells join the list once the client
  // has asked about its helper, so the list is read again here.
  const latest = (await view()) || offered;
  const shells = latest && Array.isArray(latest.Shells) ? latest.Shells : [];
  const root = shells.find((shell) => shell.ID === 'administrator') || null;
  const driven = !!root && (!WINDOWS || byHelper) && !turnedAway;
  const passwordless = !WINDOWS && !!root && (await sudoNeedsNoPassword());
  if (!driven) {
    checks.skip(
      'administrator terminal',
      !root
        ? 'none offered here'
        : turnedAway
          ? 'sudo turns this account away'
          : 'Windows may ask at the screen of the machine'
    );
  } else {
    checks.add('the administrator shell is offered marked as one', root.Elevated === true, root);
    checks.add(
      'no ordinary shell is marked as an administrator one',
      shells.every((shell) => /^administrator/.test(shell.ID) || shell.Elevated !== true),
      shells
    );
    reply = await open(root.ID);
    const up = Array.isArray(reply) && !reply[0] && reply[1];
    checks.add(
      'an administrator terminal opens, and says it is one',
      !!up && up.Shell.ID === 'administrator' && up.Shell.Elevated === true,
      reply
    );
    if (up && WINDOWS) {
      // PowerShell works the answer out, so it cannot be the echo of the typing.
      await U.sleep(1500);
      await type(
        'echo "ADMIN-$(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))-END"\r'
      );
      const high = await untilOutput(/ADMIN-True-END/, 20000);
      checks.add(
        'the administrator terminal has administrator rights',
        !!high,
        (await output()).slice(-300)
      );
    } else if (up && (passwordless || (byHelper && mode !== 'direct'))) {
      // sudo straight in, or the client's helper, which is root already.
      await U.sleep(1500);
      await type('echo "UID-$(id -u)-END"\r');
      const isRoot = await untilOutput(/UID-0-END/, 15000);
      checks.add(
        'the administrator terminal is a root shell',
        !!isRoot,
        (await output()).slice(-300)
      );
    } else if (up && byHelper) {
      // Tried out without the rights: the helper is this account's own, and
      // so is its shell.
      const prompt = await untilOutput(/\S/, 10000);
      checks.add(
        'the administrator terminal is a shell started by the helper',
        !!prompt && !(await exit()),
        (await output()).slice(-200)
      );
    } else if (up) {
      const asked = await untilOutput(/\S/, 10000);
      checks.add(
        'the administrator terminal waits for the password',
        !!asked && !(await exit()),
        (await output()).slice(-200)
      );
    }
    if (up) {
      await evaluate(`window.API.CloseTerminal(window.__stTerm.session)`);
      await untilExit(10000);
    }
    await untilView((v) => !v.Active, 5000);

    // Command Prompt beside PowerShell (the helper's, on Windows). "set /a"
    // does the sum, so the second line is never the echo of the typing either.
    const prompt = shells.find((shell) => shell.ID === 'administrator-cmd');
    if (WINDOWS && prompt) {
      reply = await open(prompt.ID);
      const cmdUp = Array.isArray(reply) && !reply[0] && reply[1];
      if (cmdUp) {
        await U.sleep(1500);
        await type('whoami /groups | find "S-1-16-12288" >nul && (echo CMD-HIGH& set /a 6*7)\r');
      }
      const high = cmdUp ? await untilOutput(/CMD-HIGH\s*[\r\n]+\s*42/, 20000) : null;
      checks.add(
        'Command Prompt as administrator opens with administrator rights',
        !!cmdUp && cmdUp.Shell.Elevated === true && !!high,
        cmdUp ? (await output()).slice(-300) : reply
      );
      if (cmdUp) {
        await evaluate(`window.API.CloseTerminal(window.__stTerm.session)`);
        await untilExit(10000);
      }
      await untilView((v) => !v.Active, 5000);
    }
    result.terminal.administrator = WINDOWS
      ? 'administrator shell'
      : passwordless || (byHelper && mode !== 'direct')
        ? 'root shell'
        : byHelper
          ? 'helper shell, without the rights'
          : 'password prompt';
  }

  // --- The Terminal tab ------------------------------------------------------------------
  const tabs = await evaluate(
    `(async () => {
      const tile = document.querySelector('.SHOWTRAK_PC[data-uuid=${uuid}]');
      if (!tile) return { error: 'no tile' };
      tile.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      for (let i = 0; i < 50 && !document.querySelector('#CLIENT_INFO_NAV .settings-nav-item'); i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 500));
      return [...document.querySelectorAll('#CLIENT_INFO_NAV .settings-nav-item:not(.d-none)')].map(
        (b) => b.getAttribute('data-client-info-tab-target')
      );
    })()`,
    20000
  );
  checks.add(
    'the client viewer has a Terminal tab near the top, below Info',
    Array.isArray(tabs) && isNearInfo(tabs),
    tabs
  );
  await evaluate(
    `document.querySelector('#CLIENT_INFO_NAV [data-client-info-tab-target="terminal"]').click()`
  );
  const status = () =>
    evaluate(`document.querySelector('#CLIENT_INFO_TERMINAL_STATUS').textContent`);
  const connected = await U.poll(
    async () => (/^Connected/.test(await status()) ? true : null),
    20000,
    300
  );
  checks.add('opening the Terminal tab connects', !!connected, await status());
  // Typed the way a keyboard would: into xterm's own input, then Enter.
  //
  // Read through a session with focus emulation on (as the keyboard checks
  // are): on macOS a window behind others counts as hidden, Chromium then does
  // not draw it, and xterm's rows stay empty however much the shell printed.
  // Seen on a desk someone was using; the app itself draws as soon as it is
  // looked at.
  const watcher = await openSession(devtools);
  await U.sleep(1500);
  await watcher.evaluate(
    `(() => {
      const input = document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN textarea');
      input.focus();
      input.dispatchEvent(new InputEvent('input', {
        data: ${JSON.stringify(WINDOWS ? 'echo "UI-$(6*7)-END"' : 'echo "UI-$((6*7))-END"')},
        inputType: 'insertText', bubbles: true,
      }));
      input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
      }));
    })()`
  );
  const screen = () =>
    watcher.evaluate(
      `document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN .xterm-rows').textContent`
    );
  const drawn = await U.poll(
    async () => (/UI-42-END/.test(await screen()) ? true : null),
    15000,
    300
  );
  checks.add('the tab shows what the shell prints', !!drawn, String(await screen()).slice(-300));
  watcher.close();
  const layout = await evaluate(
    `(() => {
      const content = document.querySelector('#CLIENT_INFO_CONTENT');
      const dialog = document.querySelector('#SHOWTRAK_CLIENT_INFO .modal-dialog');
      return {
        sideways: content.scrollWidth > content.clientWidth + 1,
        dialogFits: dialog.getBoundingClientRect().right <= window.innerWidth + 1,
      };
    })()`
  );
  checks.add(
    'the Terminal tab does not scroll sideways',
    !!layout && layout.sideways === false && layout.dialogFits === true,
    layout
  );
  // Every row and column the shell was told about is on screen: a terminal
  // sized larger than its pane loses its last line (where the prompt is).
  const fit = await evaluate(
    `(() => {
      const pane = document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN').getBoundingClientRect();
      const text = document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN .xterm-screen').getBoundingClientRect();
      const round = (n) => Math.round(n * 10) / 10;
      return {
        below: round(text.bottom - pane.bottom),
        right: round(text.right - pane.right),
        above: round(pane.top - text.top),
        left: round(pane.left - text.left),
      };
    })()`
  );
  checks.add(
    'the whole terminal is inside its pane, last row included',
    !!fit && fit.below <= 0 && fit.right <= 0 && fit.above <= 0 && fit.left <= 0,
    fit
  );
  await checkKeys({ checks, devtools, shell: result.terminal.shell }).catch((err) =>
    checks.add('the keyboard checks ran', false, String(err && err.message))
  );
  // --- Administrator rights, from the tab ---------------------------------------------
  // Picked by name and connected to, the pane says what it is. Opening the tab
  // afresh is not asking for one: that only ever starts the default shell.
  if (driven) {
    const pane = () =>
      evaluate(
        `(() => ({
          status: document.querySelector('#CLIENT_INFO_TERMINAL_STATUS').textContent,
          badge: !document.querySelector('#CLIENT_INFO_TERMINAL_ELEVATED').classList.contains('d-none'),
          outlined: document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN').classList.contains('is-elevated'),
          picked: document.querySelector('#CLIENT_INFO_TERMINAL_SHELL').value,
        }))()`
      );
    const before = await pane();
    checks.add(
      'an ordinary session is not shown as an administrator one',
      !!before && before.badge === false && before.outlined === false,
      before
    );
    await evaluate(`document.querySelector('#CLIENT_INFO_TERMINAL_TOGGLE').click()`);
    await U.poll(async () => (/^Connected/.test(await status()) ? null : true), 10000, 300);
    await evaluate(
      `(() => {
        const picker = document.querySelector('#CLIENT_INFO_TERMINAL_SHELL');
        picker.value = 'administrator';
        picker.dispatchEvent(new Event('change', { bubbles: true }));
        document.querySelector('#CLIENT_INFO_TERMINAL_TOGGLE').click();
      })()`
    );
    const elevated = await U.poll(
      async () => {
        const now = await pane();
        // "Administrator", or on Windows "PowerShell (administrator)".
        return now && /^Connected - .*administrator/i.test(now.status) ? now : null;
      },
      20000,
      300
    );
    checks.add(
      'picking the administrator shell and connecting opens one, and the pane says so',
      !!elevated && elevated.badge === true && elevated.outlined === true,
      elevated || (await pane())
    );
    // Close the viewer and come back to the tab: an ordinary shell again.
    await evaluate(
      `bootstrap.Modal.getOrCreateInstance(document.querySelector('#SHOWTRAK_CLIENT_INFO')).hide()`
    );
    await untilView((v) => !v.Active, 10000);
    await U.sleep(800);
    await evaluate(
      `(async () => {
        document
          .querySelector('.SHOWTRAK_PC[data-uuid=${uuid}]')
          .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        for (let i = 0; i < 50 && !document.querySelector('#CLIENT_INFO_NAV .settings-nav-item'); i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
        await new Promise((r) => setTimeout(r, 500));
        document.querySelector('#CLIENT_INFO_NAV [data-client-info-tab-target="terminal"]').click();
      })()`,
      20000
    );
    const again = await U.poll(
      async () => {
        const now = await pane();
        return now && /^Connected/.test(now.status) ? now : null;
      },
      20000,
      300
    );
    checks.add(
      'opening the tab again starts an ordinary shell, not the administrator one',
      !!again &&
        !/administrator/i.test(again.status) &&
        again.badge === false &&
        again.outlined === false &&
        again.picked !== 'administrator',
      again || (await pane())
    );
    await U.sleep(1000);
  }

  // Escape belongs to the shell: it must not close the viewer.
  await evaluate(
    `document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN textarea').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true })
    )`
  );
  await U.sleep(600);
  checks.add(
    'Escape in the terminal does not close the viewer',
    await evaluate(`document.querySelector('#SHOWTRAK_CLIENT_INFO').classList.contains('show')`)
  );

  // --- Switching the feature off ends it, and takes the tab away ------------------------
  const rail = () =>
    evaluate(
      `(() => ({
        tabs: [...document.querySelectorAll('#CLIENT_INFO_NAV .settings-nav-item:not(.d-none)')].map(
          (b) => b.getAttribute('data-client-info-tab-target')
        ),
        active: document
          .querySelector('#CLIENT_INFO_NAV .settings-nav-item.active')
          ?.getAttribute('data-client-info-tab-target'),
      }))()`
    );
  let err = await setSetting('SYSTEM_ALLOW_TERMINAL', false);
  const dropped = await untilView((v) => !v.Active, 10000);
  checks.add(
    'switching Live Terminal off ends the open session',
    !err && !!dropped,
    err || (await view())
  );
  const hidden = await U.poll(
    async () => {
      const now = await rail();
      return now && !now.tabs.includes('terminal') && now.active === 'status' ? now : null;
    },
    10000,
    300
  );
  checks.add(
    'with Live Terminal off the viewer has no Terminal tab',
    !!hidden,
    hidden || (await rail())
  );
  reply = await open();
  checks.add(
    'no terminal opens while the feature is off',
    Array.isArray(reply) &&
      /switched off in (?:Settings|ShowTrak Preferences)/.test(String(reply[0])),
    reply
  );
  err = await setSetting('SYSTEM_ALLOW_TERMINAL', true);
  checks.add('switching Live Terminal back on is accepted', !err, err || 'ok');
  const shown = await U.poll(
    async () => {
      const now = await rail();
      return now && isNearInfo(now.tabs) ? now : null;
    },
    10000,
    300
  );
  checks.add('the Terminal tab comes back with the feature', !!shown, shown || (await rail()));

  // Closing the viewer ends whatever its tab had open. (A session that ended
  // waits to be asked again: the tab alone does not reconnect it.)
  await evaluate(
    `document.querySelector('#CLIENT_INFO_NAV [data-client-info-tab-target="terminal"]').click()`
  );
  await U.sleep(500);
  await evaluate(
    `(() => {
      const button = document.querySelector('#CLIENT_INFO_TERMINAL_TOGGLE');
      if (button.getAttribute('data-terminal-action') === 'connect' && !button.disabled) button.click();
    })()`
  );
  await U.poll(async () => (/^Connected/.test(await status()) ? true : null), 20000, 300);
  await evaluate(
    `bootstrap.Modal.getOrCreateInstance(document.querySelector('#SHOWTRAK_CLIENT_INFO')).hide()`
  );
  const released = await untilView((v) => !v.Active, 10000);
  checks.add('closing the viewer ends its session', !!released, await view());

  // --- Only ever over an encrypted connection ---------------------------------------------
  reply = await open();
  checks.add('a terminal opens again', Array.isArray(reply) && !reply[0], reply);
  err = await setSetting('CLIENT_ENCRYPTION', 'Off');
  ended = await untilExit(30000);
  checks.add(
    'switching client encryption off ends the session',
    !err && !!ended,
    err || ended || 'still open'
  );
  const plain = await untilView(
    (v) => v.Online && v.Encrypted === false && v.Reason === 'unencrypted',
    40000
  );
  checks.add('an unencrypted client offers no terminal', !!plain, plain || (await view()));
  reply = await open();
  checks.add(
    'no terminal opens over an unencrypted connection',
    Array.isArray(reply) && /encrypted connection/.test(String(reply[0])),
    reply
  );
  err = await setSetting('CLIENT_ENCRYPTION', 'Preferred');
  const back = await untilView((v) => v.Online && v.Encrypted === true && v.Available, 40000);
  checks.add(
    'the terminal is offered again once the connection is encrypted',
    !err && !!back,
    err || back || (await view())
  );
}

module.exports = { checkTerminal };
