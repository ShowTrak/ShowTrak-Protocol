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
const U = require('./util');
const { rendererEval } = require('./cdp');
const { SERVER_SINCE, CLIENT_SINCE } = require('./encryption');

const WINDOWS = process.platform === 'win32';

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * @param {object} o
 * @param {object} o.stack
 * @param {object} o.checks    U.Checks
 * @param {number} o.devtools  DevTools port of the server renderer
 * @param {object} o.result    run result, for extra detail
 */
async function checkTerminal({ stack, checks, devtools, result }) {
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
  const open = () =>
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
        const reply = await window.API.OpenTerminal(${uuid}, { Cols: 100, Rows: 30 });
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
    'the client viewer has a Terminal tab directly below Info',
    Array.isArray(tabs) &&
      tabs.indexOf('terminal') === tabs.indexOf('info') + 1 &&
      tabs.includes('info'),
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
  await U.sleep(1500);
  await evaluate(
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
    evaluate(`document.querySelector('#CLIENT_INFO_TERMINAL_SCREEN .xterm-rows').textContent`);
  const drawn = await U.poll(
    async () => (/UI-42-END/.test(await screen()) ? true : null),
    15000,
    300
  );
  checks.add('the tab shows what the shell prints', !!drawn, String(await screen()).slice(-300));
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
    Array.isArray(reply) && /switched off in Settings/.test(String(reply[0])),
    reply
  );
  err = await setSetting('SYSTEM_ALLOW_TERMINAL', true);
  checks.add('switching Live Terminal back on is accepted', !err, err || 'ok');
  const shown = await U.poll(
    async () => {
      const now = await rail();
      return now && now.tabs.indexOf('terminal') === now.tabs.indexOf('info') + 1 ? now : null;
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
