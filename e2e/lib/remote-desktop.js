'use strict';
// Remote Desktop checks for interop.js (Server 3.38.1+, Client 3.32.1+).
//
// Run after the client encryption checks, which leave the setting on Preferred
// and a client that can encrypt on an encrypted connection.
//
//   new Server + new Client    the viewer's tab shows what is on the client's screen,
//                              in every quality and for every monitor; it looks and
//                              touches nothing until control is taken; the client's
//                              own preference, the setting and the encryption each
//                              end it; a session moves to a window of its own and
//                              back; the wall shows pictures while it is looked
//                              at; and nothing of it runs when it is not in use
//   new Server + older Client  the server refuses to open one, and says why
//   older Server               nothing to check but that the client starts nothing
//
// What is on the screen has to be known, and may not be covered by the Server's own
// window, so most of this needs the client to have a display of its own (./display).
// Without one the session is opened and closed, and what it shows is not looked at.
const fs = require('node:fs');
const path = require('node:path');
const U = require('./util');
const A = require('./apps');
const { rendererEval } = require('./cdp');
const V = require('./remote-desktop-viewer');
const { checkWall } = require('./remote-desktop-wall');
const { checkBar, checkMenu, checkMonitors, checkOwnWindow } = require('./remote-desktop-controls');
const { checkFiles, checkSwitchedOff } = require('./file-transfer');
const { checkTraffic } = require('./client-traffic');

// From these on both apps have it. A pre-release of the same version may or may
// not, so those are asked.
const SERVER_SINCE = '3.38.1';
const CLIENT_SINCE = '3.32.1';
const TAB = '#CLIENT_INFO_REMOTE_DESKTOP_SECTION';
// What a 1920x1080 monitor is sent as (docs/remote-desktop.md).
const SIZES = {
  sharp: [1920, 1080],
  balanced: [1920, 1080],
  low: [1280, 720],
  minimal: [960, 540],
};
// Typed on the client: it must not turn up in anything that is written down.
const SECRET = `st-secret-${process.pid}`;
// What the client may have grown by once the feature has been used and is not in
// use any more: the code it loaded, and what Chromium keeps of a still. A session
// that stayed behind is ten times that.
const GROWN_MB = 40;
// The Client keeps what takes the small pictures for a minute and a half after the last.
const STILLS_GO_MS = 100000;

class RemoteDesktopChecks {
  constructor({ stack, checks, devtools, result }) {
    Object.assign(this, { stack, checks, devtools });
    this.uuid = JSON.stringify(stack.uuid);
    this.result = result.remoteDesktop = {};
    this.screen = null;
    this.viewer = null;
  }

  evaluate(expression, timeoutMs) {
    return rendererEval(this.devtools, expression, timeoutMs);
  }

  async setSetting(key, value) {
    const reply = await this.evaluate(
      `window.API.SetSetting(${JSON.stringify(key)}, ${JSON.stringify(value)})`
    ).catch((err) => [String(err.message)]);
    return Array.isArray(reply) ? reply[0] : null;
  }

  /** What the server knows of the client. */
  async view() {
    const client = await this.evaluate(`window.API.GetClient(${this.uuid})`);
    return client
      ? { Online: client.Online, Encrypted: client.Encrypted, ...client.RemoteDesktop }
      : null;
  }

  untilView(test, timeoutMs = 10000) {
    return U.poll(
      async () => {
        const now = await this.view();
        return now && test(now) ? now : null;
      },
      timeoutMs,
      200
    );
  }

  /** Ask the server for a session without the viewer. */
  open() {
    return this.evaluate(`window.API.OpenRemoteDesktop(${this.uuid}, {})`, 20000);
  }

  /** Nothing of Remote Desktop is running on the client (any more). */
  async noneRunning(name, timeoutMs = 6000) {
    if (process.platform === 'win32') return;
    let left = [];
    const none = await U.poll(
      () => {
        left = V.clientProcesses(this.stack).remoteDesktop;
        return left.length === 0;
      },
      timeoutMs,
      200
    );
    this.checks.add(name, !!none, left);
  }

  async openTab() {
    await this.evaluate(
      `(async () => {
        document
          .querySelector('.SHOWTRAK_PC[data-uuid=${this.uuid}]')
          .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        for (let i = 0; i < 50 && !document.querySelector('#CLIENT_INFO_NAV .settings-nav-item'); i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
        await new Promise((r) => setTimeout(r, 500));
        document.querySelector('#CLIENT_INFO_NAV [data-client-info-tab-target="remote-desktop"]').click();
      })()`,
      20000
    );
  }

  closeTab() {
    return this.evaluate(
      `bootstrap.Modal.getOrCreateInstance(document.querySelector('#SHOWTRAK_CLIENT_INFO')).hide()`
    );
  }

  /** Whether the Client was built with what replays input (see prepare.js). */
  hasProgram() {
    return fs.existsSync(path.join(this.stack.client.dir, 'native', 'remote-desktop', 'prebuilt'));
  }

  /** Take a picture of the Server's window for whoever looks into a run. */
  async keep(name, viewer = this.viewer) {
    await viewer
      .screenshot(path.join(this.stack.work, `remote-desktop-${name}.png`))
      .catch((err) => U.log(`no screenshot of ${name}: ${err.message}`));
  }

  // --- The picture ---------------------------------------------------------------

  async checkPicture() {
    const { checks, viewer, screen } = this;
    const live = await viewer.until((now) => now.live, 25000);
    checks.add(
      'opening the Remote Desktop tab connects and shows a picture',
      !!live,
      live || (await viewer.state())
    );
    if (!live) return false;
    const [monitor] = screen.monitors;
    const right = await viewer.untilShows(monitor);
    checks.add("the picture is what is on the client's screen", right !== null, {
      seen: await viewer.corners(),
      expected: monitor.colours,
    });
    // The dialog takes the monitor's shape, once that has been reported.
    let beside = null;
    const whole = await U.poll(async () => {
      beside = await viewer.beside();
      return beside.every((free) => Math.abs(free) <= 1);
    }, 20000);
    checks.add('and reaches every edge of its place', !!whole, { beside });
    // It falls back to a canvas where the display does not take it straight away,
    // which works, but costs several times as much.
    checks.add('and goes straight to the display', await viewer.inVideo());
    screen.swap();
    const changed = await viewer.untilShows(monitor);
    checks.add('the picture follows the screen when it changes', changed !== null, {
      seen: await viewer.corners(),
      expected: monitor.colours,
    });
    // From a change on the client's screen to the pixels in the server's window,
    // the harness's own round trips included.
    this.result.changeToPictureMs = changed;
    // It starts light, not knowing the link, and this one carries anything.
    const better = await viewer.until((now) => /^Auto \((Medium|High)\)$/.test(now.quality));
    checks.add('quality auto finds out at once that the link is good', !!better, {
      state: await viewer.state(),
    });
    // The figures come to rest first. Reports about the client go on all the while.
    let writes = null;
    const rests = await U.poll(
      async () => {
        writes = await viewer.writes(2500);
        return Object.keys(writes).length === 0;
      },
      15000,
      100
    );
    checks.add('while the picture stands still nothing in the viewer is written again', rests, {
      writes,
    });
    await this.checkAttention(monitor);
    const during = await this.untilView((now) => now.Active);
    checks.add('the client is shown as having a session open', !!during, await this.view());
    return true;
  }

  /** A window that is not watched closely gets few pictures, and catches up at once. */
  async checkAttention(monitor) {
    const { checks, viewer, screen } = this;
    const attend = (how) =>
      viewer.evaluate(
        `window.API.SetRemoteDesktopAttention(window.__stRd.session, '${how}'); window.__stRd.frames = 0;`
      );
    const count = async (how, ms) => {
      await attend(how);
      const until = Date.now() + ms;
      while (Date.now() < until) {
        screen.swap();
        await U.sleep(50);
      }
      return Math.round(((await viewer.seen()).frames / ms) * 10_000) / 10;
    };
    const rate = {
      active: await count('active', 2000),
      background: await count('background', 3000),
      hidden: await count('hidden', 8000),
    };
    this.result.framesPerSecond = rate;
    checks.add(
      'a window that is not selected gets fewer pictures, and a hidden one hardly any',
      rate.active > 6 && rate.background > 1 && rate.background <= 6 && rate.hidden <= 0.8,
      rate
    );
    const from = Date.now();
    await attend('active');
    const again = await viewer.untilShows(monitor);
    checks.add(
      'when it is looked at again the picture is right within a second',
      again !== null && Date.now() - from < 1000,
      { took: Date.now() - from }
    );
  }

  // --- Mouse and keyboard ----------------------------------------------------------

  /** What reached the client's screen after `act`, once `enough` says it is all there. */
  async reaches(act, enough, timeoutMs = 4000) {
    this.screen.clear();
    await act();
    await U.poll(() => enough(this.screen.seen), timeoutMs, 50);
    return this.screen.seen.slice();
  }

  async checkViewOnly() {
    const { checks, viewer } = this;
    const state = await viewer.state();
    checks.add(
      'a session opens on View',
      !!state && state.inControl === false && !state.controlDisabled,
      state
    );
    const got = await this.reaches(
      async () => {
        await viewer.press(0.3, 0.2);
        await viewer.keyDown('KeyA', 'a');
        await viewer.keyUp('KeyA', 'a');
        await U.sleep(1200);
      },
      () => true
    );
    checks.add('on View the mouse and keyboard do nothing on the client', got.length === 0, got);
  }

  /** A click in the picture lands on the same place of the client's monitor. */
  async clickLands(monitor, x, y, button = 'left') {
    const wanted = { left: 0, middle: 1, right: 2 }[button];
    const seen = await this.reaches(
      () => this.viewer.press(x, y, button),
      (list) => list.some((entry) => entry.e === 'mouseup')
    );
    const at = [monitor.x + x * monitor.width, monitor.y + y * monitor.height];
    // The picture is drawn smaller than the monitor: one of its pixels is a few there.
    const hit = (type) =>
      seen.some(
        (entry) =>
          entry.e === type &&
          entry.button === wanted &&
          Math.abs(entry.x - at[0]) <= 4 &&
          Math.abs(entry.y - at[1]) <= 4
      );
    return { ok: hit('mousedown') && hit('mouseup'), expected: at, seen };
  }

  async takeControl() {
    await this.viewer.click('control');
    return this.viewer.until((now) => now.inControl, 10000);
  }

  async checkControl() {
    const { checks, viewer, screen } = this;
    const [monitor] = screen.monitors;
    const taken = await this.takeControl();
    checks.add('taking control is granted, and the viewer says so', !!taken, await viewer.state());
    if (!taken) return;
    await this.keep('control');
    const cursor = () =>
      viewer.evaluate(
        `getComputedStyle(document.querySelector('${TAB} .remote-desktop-picture:not([hidden])')).cursor`
      );
    checks.add(
      "the mouse over the picture is a dot, beside the client's own pointer",
      /^url\("data:image\/svg/.test(await cursor()),
      await cursor()
    );
    for (const [button, x, y] of [
      ['left', 0.25, 0.2],
      ['right', 0.75, 0.8],
      ['left', 0.004, 0.996],
    ]) {
      const landed = await this.clickLands(monitor, x, y, button);
      checks.add(`a ${button} click at ${x}, ${y} arrives there on the client`, landed.ok, landed);
    }
    let seen = await this.reaches(
      async () => {
        await viewer.keyDown('KeyH', 'h');
        await viewer.keyUp('KeyH', 'h');
        await viewer.keyDown('ShiftLeft', 'Shift', { modifiers: 8 });
        await viewer.keyDown('KeyI', 'I', { modifiers: 8 });
        await viewer.keyUp('KeyI', 'I', { modifiers: 8 });
        await viewer.keyUp('ShiftLeft', 'Shift');
        await viewer.keyDown('Enter', 'Enter');
        await viewer.keyUp('Enter', 'Enter');
      },
      (list) => list.some((entry) => entry.e === 'keyup' && entry.code === 'Enter')
    );
    const typed = seen.filter((entry) => entry.e === 'keydown').map((entry) => entry.key);
    checks.add(
      'keys pressed on the picture are typed on the client, in order',
      typed.join(' ') === 'h Shift I Enter',
      typed
    );
    // CDP sends whole pixels: 120 is one notch of a wheel.
    seen = await this.reaches(
      async () => {
        await viewer.mouse('mouseMoved', 0.5, 0.9);
        await viewer.mouse('mouseWheel', 0.5, 0.9, { deltaX: 0, deltaY: 120 });
      },
      (list) => list.some((entry) => entry.e === 'wheel')
    );
    checks.add(
      'the wheel turns on the client',
      seen.some((entry) => entry.e === 'wheel' && entry.y > 0),
      seen
    );
    // Text typed as text (what Paste as Text sends).
    seen = await this.reaches(
      () =>
        viewer.evaluate(
          `window.API.SendRemoteDesktopInput(window.__stRd.session, [{ t: 'x', s: ${JSON.stringify(SECRET)} }])`
        ),
      (list) => list.filter((entry) => entry.e === 'keydown').length >= SECRET.length
    );
    const text = seen
      .filter((entry) => entry.e === 'keydown' && entry.key.length === 1)
      .map((entry) => entry.key)
      .join('');
    checks.add('pasted text is typed on the client', text === SECRET, text.length);

    await this.checkSendKeys();

    // A key held down when control is let go of must not stay down there.
    seen = await this.reaches(
      async () => {
        await viewer.keyDown('KeyJ', 'j');
        await U.poll(() => screen.seen.some((entry) => entry.e === 'keydown'), 3000, 50);
        await viewer.click('view');
      },
      (list) => list.some((entry) => entry.e === 'keyup' && entry.code === 'KeyJ')
    );
    checks.add(
      'letting go of control lets go of a key that was held down',
      seen.some((entry) => entry.e === 'keyup' && entry.code === 'KeyJ'),
      seen
    );
    await viewer.keyUp('KeyJ', 'j');
    await viewer.until((now) => !now.inControl);
    seen = await this.reaches(
      async () => {
        await viewer.press(0.4, 0.2);
        await U.sleep(1000);
      },
      () => true
    );
    checks.add('after letting go nothing reaches the client any more', seen.length === 0, seen);
    const [program] = V.clientProcesses(this.stack).remoteDesktop.filter((command) =>
      /showtrak-desktop input/.test(command)
    );
    checks.add('the program that replays input runs only while in control', !program, program);
  }

  /** A combination from the Send Keys menu, with a modifier held that is not part of it. */
  async checkSendKeys() {
    if (process.platform !== 'linux') return;
    const { checks, viewer } = this;
    const codes = 'AltLeft F2';
    const seen = await this.reaches(
      async () => {
        await viewer.keyDown('ShiftLeft', 'Shift', { modifiers: 8 });
        await viewer.click('keys');
        await viewer.evaluate(
          `document.querySelector('${TAB} [data-rd="keys-menu"] [data-codes="${codes}"]').click()`
        );
        await viewer.keyUp('ShiftLeft', 'Shift');
      },
      (list) => list.some((entry) => entry.e === 'keyup' && entry.code === 'AltLeft')
    );
    const keys = seen
      .filter((entry) => /^key/.test(entry.e))
      .map((entry) => `${entry.code} ${entry.e.slice(3)}`);
    const focused = await viewer.evaluate(`document.activeElement?.dataset.rd ?? null`);
    checks.add(
      'Send Keys presses a combination on the client by itself, and lets go of it',
      keys.join() === 'ShiftLeft down,ShiftLeft up,AltLeft down,F2 down,F2 up,AltLeft up' &&
        focused === 'stage',
      { keys, focused }
    );
  }

  // --- Quality, monitors --------------------------------------------------------------

  async checkQualities() {
    const { checks, viewer, screen } = this;
    const [monitor] = screen.monitors;
    for (const quality of ['minimal', 'low', 'sharp', 'balanced']) {
      const [width, height] = SIZES[quality];
      await viewer.evaluate('window.__stRd.events = []; window.__stRd.frames = 0;');
      await viewer.quality(quality);
      const config = await U.poll(async () => {
        const { events } = await viewer.seen();
        const configs = events.filter((event) => event.Type === 'config');
        const last = configs[configs.length - 1];
        return last && last.Config.width === width && last.Config.height === height ? last : null;
      }, 8000);
      screen.swap();
      const shown = await viewer.untilShows(monitor);
      checks.add(
        `quality ${quality} is sent as ${width}x${height} and shows the screen`,
        !!config && shown !== null,
        { config, seen: await viewer.corners(), state: await viewer.state() }
      );
    }
    await viewer.quality('auto');
    const auto = await viewer.until((now) =>
      /^Auto \((Very Low|Low|Medium|High)\)$/.test(now.quality)
    );
    checks.add('quality auto says which one is in force', !!auto, await viewer.state());
  }

  // --- What ends it ------------------------------------------------------------------------

  /**
   * In the client's own window, as somebody at the machine would. On a Windows PC
   * without the desktop service that opens the guided setup, which is gone through
   * without installing it.
   */
  async preference(mode) {
    const devtools = this.stack.clientDevtools;
    await rendererEval(
      devtools,
      `document.querySelector('[data-remote-desktop="${mode}"]').click()`
    );
    if (process.platform !== 'win32' || mode === 'off') return;
    await U.poll(
      () =>
        rendererEval(
          devtools,
          `(() => {
            const open = document.querySelector('#REMOTE_DESKTOP_SETUP')?.open;
            const chosen = document.querySelector(
              '[data-remote-desktop="${mode}"][aria-checked="true"]'
            );
            if (!open) return !!chosen;
            const skip = document.getElementById('BTN_SETUP_SKIP');
            const next = document.getElementById('BTN_SETUP_NEXT');
            if (!skip.hidden && !skip.disabled) skip.click();
            else if (next.textContent.trim() === 'Done') next.click();
            return false;
          })()`
        ),
      15000,
      300
    );
  }

  async checkPreference() {
    const { checks, viewer, screen } = this;
    await this.stack.openClientWindow();
    const opened = await U.poll(
      () =>
        rendererEval(
          this.stack.clientDevtools,
          `!!document.querySelector('[data-remote-desktop="control"][aria-checked="true"]')`
        ),
      15000,
      300
    );
    checks.add("the client's window offers the choice, on Control", !!opened);
    if (!opened) return;
    screen.busy(false);
    await viewer.click('reconnect');
    await viewer.until((now) => now.live, 20000);
    await checkTraffic(this, 24);
    await checkSwitchedOff(this);
    const inControl = await this.takeControl();
    await this.preference('view');
    const dropped = await viewer.until((now) => !now.inControl, 5000);
    checks.add(
      'choosing View Only on the client ends control at once, and not the session',
      !!inControl && !!dropped && dropped.live,
      { inControl: !!inControl, now: await viewer.state() }
    );
    const refused = await viewer.until((now) => now.controlDisabled, 5000);
    await viewer.evaluate(`window.API.SetRemoteDesktopControl(window.__stRd.session, true)`);
    const seen = await this.reaches(
      async () => {
        await viewer.press(0.6, 0.2);
        await U.sleep(800);
      },
      () => true
    );
    checks.add('then control cannot be taken', !!refused && seen.length === 0, {
      state: await viewer.state(),
      seen,
    });
    await this.preference('off');
    const over = await viewer.until((now) => !!now.overlay, 5000);
    const view = await this.untilView((now) => now.Reason === 'client-disabled');
    checks.add(
      'choosing Disabled on the client ends the session at once',
      !!over && !!view && !view.Active,
      { state: await viewer.state(), view: await this.view() }
    );
    await this.noneRunning('and nothing of it runs there any more');
    const reply = await this.open();
    checks.add(
      'no session opens while it is disabled on the client',
      Array.isArray(reply) && /is off on this client/.test(String(reply[0])),
      reply
    );
    await this.preference('control');
    const back = await this.untilView((now) => now.Available && now.Control);
    checks.add('it is offered again once allowed on the client', !!back, await this.view());
  }

  /** Get the tab's session going again after it was ended from elsewhere. */
  async reconnect() {
    // The window hears that the client is available again a moment after the Server.
    if (!(await this.viewer.until((now) => now.canConnect, 5000))) return null;
    await this.viewer.click('reconnect');
    return this.viewer.until((now) => now.live, 20000);
  }

  async checkSetting() {
    const { checks } = this;
    const live = await this.reconnect();
    checks.add('the viewer reconnects', !!live, await this.viewer.state());
    let err = await this.setSetting('SYSTEM_ALLOW_REMOTE_DESKTOP', false);
    const ended = await this.untilView((now) => !now.Active);
    checks.add('switching Remote Desktop off ends the open session', !err && !!ended, err || ended);
    const tabs = () =>
      this.evaluate(
        `[...document.querySelectorAll('#CLIENT_INFO_NAV .settings-nav-item:not(.d-none)')].map(
          (b) => b.getAttribute('data-client-info-tab-target')
        )`
      );
    const hidden = await U.poll(async () => !(await tabs()).includes('remote-desktop'), 5000);
    checks.add('with Remote Desktop off the viewer has no tab for it', !!hidden, await tabs());
    const reply = await this.open();
    checks.add(
      'no session opens while the feature is off',
      Array.isArray(reply) && /switched off in ShowTrak Preferences/.test(String(reply[0])),
      reply
    );
    await this.noneRunning('and nothing is left of it on the client');
    err = await this.setSetting('SYSTEM_ALLOW_REMOTE_DESKTOP', true);
    const shown = await U.poll(async () => (await tabs()).includes('remote-desktop'), 5000);
    checks.add('the tab comes back with the feature', !err && !!shown, err || (await tabs()));
  }

  async checkEncrypted() {
    const { checks } = this;
    let reply = await this.open();
    const exits = async () => (await this.viewer.seen()).exits.length;
    const before = await exits();
    checks.add('a session opens again', Array.isArray(reply) && !reply[0], reply);
    let err = await this.setSetting('CLIENT_ENCRYPTION', 'Off');
    const ended = await U.poll(async () => (await exits()) > before, 30000, 300);
    checks.add('switching client encryption off ends the session', !err && !!ended, err || 'open');
    const plain = await this.untilView(
      (now) => now.Online && now.Encrypted === false && now.Reason === 'unencrypted',
      40000
    );
    reply = await this.open();
    checks.add(
      'no session opens over an unencrypted connection',
      !!plain && Array.isArray(reply) && /needs Client Encryption/.test(String(reply[0])),
      { view: await this.view(), reply }
    );
    await this.noneRunning('and nothing of it runs on the client');
    err = await this.setSetting('CLIENT_ENCRYPTION', 'Preferred');
    const back = await this.untilView(
      (now) => now.Online && now.Encrypted === true && now.Available,
      40000
    );
    checks.add('it is offered again once the connection is encrypted', !err && !!back, err || back);
  }

  // --- What was written down ------------------------------------------------------------------

  async checkAudit() {
    const { checks, stack } = this;
    const page = await this.evaluate(`window.API.GetAuditLog({ Limit: 500 })`);
    const entries = page && Array.isArray(page.Entries) ? page.Entries : [];
    const lines = entries.map((entry) => (entry.Summary || []).map((part) => part.T).join(''));
    const missing = [
      /^Opened Remote Desktop on /,
      ...(this.hasProgram() ? [/^Took control of /, /^Let go of control of /] : []),
      /^Remote Desktop session on .* ended$/,
      /^Opened Multiview$/,
    ].filter((line) => !lines.some((text) => line.test(text)));
    checks.add('the audit log says what was opened, taken and ended', missing.length === 0, {
      missing: missing.map(String),
      lines: lines.slice(0, 20),
    });
    const written = [
      ...(JSON.stringify(entries).includes(SECRET) ? ['the audit log'] : []),
      ...A.scanLogs(stack.serverSandbox.dir, new RegExp(SECRET), 3),
      ...A.scanLogs(stack.clientSandbox.dir, new RegExp(SECRET), 3),
    ];
    checks.add(
      'nothing that was typed is in the audit log or the logs',
      written.length === 0,
      written
    );
  }

  // --- The run ------------------------------------------------------------------------------------

  async olderClient() {
    const { checks } = this;
    const reply = await this.open();
    checks.add(
      'the server refuses to open Remote Desktop on an older client, and says why',
      Array.isArray(reply) && /needs ShowTrak Client 3\.32\.1/.test(String(reply[0])),
      reply
    );
    await this.openTab();
    const viewer = await V.openViewer(this.devtools, { root: TAB });
    const state = await viewer.until((now) => !!now.overlay, 5000);
    checks.add(
      'and the tab says so as well',
      !!state && /needs ShowTrak Client 3\.32\.1/.test(state.overlay),
      state || (await viewer.state())
    );
    viewer.close();
    await this.closeTab();
  }

  /** The client shares its display with the Server, or it is not Linux. */
  async withoutScreen() {
    const { checks, viewer } = this;
    const live = await viewer.until((now) => now.live, 25000);
    checks.add(
      'opening the Remote Desktop tab connects and shows a picture',
      !!live,
      live || (await viewer.state())
    );
    checks.skip('remote desktop: picture, control, wall', 'the client has no display of its own');
    await this.closeTab();
    await this.noneRunning('closing the viewer leaves nothing of it on the client');
  }

  async run() {
    const { checks, stack } = this;
    const offered = await this.untilView((now) => now.Online && now.Available, 30000);
    if (!offered) {
      const now = await this.view();
      const cannot = now && ['wayland', 'permission', 'unsupported'].includes(now.Reason);
      if (cannot && !stack.clientDisplay) {
        const reply = await this.open();
        checks.add(
          'a machine that cannot is refused with the reason',
          !!(reply && reply[0]),
          reply
        );
        checks.skip('remote desktop', `not on this machine (${now.Reason})`);
      } else checks.add('client offers Remote Desktop on its encrypted connection', false, now);
      return;
    }
    checks.add('client offers Remote Desktop on its encrypted connection', true);
    await this.noneRunning('nothing of Remote Desktop runs on the client before it is used', 0);
    const idle = V.clientProcesses(stack);

    if (stack.clientDisplay) this.screen = await V.startScreen(stack);
    await this.openTab();
    this.viewer = await V.openViewer(this.devtools, { root: TAB });
    if (!this.screen) return this.withoutScreen();

    if (!(await this.checkPicture())) return;
    await this.keep('live');
    await this.checkViewOnly();
    if (offered.Control || this.hasProgram()) await this.checkControl();
    else checks.skip('remote desktop: control', "the Client's program for it is not built here");
    await this.checkQualities();
    await checkBar(this);
    await checkMonitors(this);
    if (offered.Control) await checkFiles(this);
    await this.closeTab();
    const released = await this.untilView((now) => !now.Active);
    checks.add('closing the viewer ends its session', !!released, await this.view());
    await this.noneRunning('and leaves nothing of it on the client');

    await checkMenu(this);
    await checkOwnWindow(this);
    await checkWall(this);
    await this.noneRunning('after the last session nothing of it runs on the client');
    if (process.platform === 'linux') {
      await U.sleep(3000);
      const after = V.clientProcesses(stack);
      this.result.idle = { before: idle, after };
      checks.add(
        'the client is as it was before the first session: its processes and its memory',
        after.kinds.join() === idle.kinds.join() && after.megabytes - idle.megabytes < GROWN_MB,
        this.result.idle
      );
    }

    await this.openTab();
    await this.viewer.until((now) => now.live, 20000);
    if (offered.Control) await this.checkPreference();
    await this.checkSetting();
    await this.checkEncrypted();
    await this.closeTab();
    await this.checkAudit();
    await this.noneRunning('at the end nothing of it runs on the client');
    if (process.platform === 'win32') return;
    const gone = await U.poll(() => !V.clientProcesses(stack).stills.length, STILLS_GO_MS, 500);
    checks.add('what took the small pictures for the wall is gone as well', !!gone);
  }

  finish() {
    if (this.viewer) this.viewer.close();
    if (this.screen) this.screen.stop();
  }
}

/**
 * @param {object} o
 * @param {object} o.stack
 * @param {object} o.checks    U.Checks
 * @param {number} o.devtools  DevTools port of the server renderer
 * @param {object} o.result    run result, for extra detail
 */
async function checkRemoteDesktop({ stack, checks, devtools, result }) {
  const serverHas =
    U.atLeast(stack.server.version, SERVER_SINCE) ||
    (await rendererEval(devtools, `typeof window.API.OpenRemoteDesktop === 'function'`).catch(
      () => false
    ));
  const clientHas =
    U.atLeast(stack.client.version, CLIENT_SINCE) ||
    fs.existsSync(path.join(stack.client.dir, 'dist', 'remote-desktop-host-main.js'));
  const run = new RemoteDesktopChecks({ stack, checks, devtools, result });
  try {
    if (!serverHas) {
      checks.skip('remote desktop', `server ${stack.server.version} has none`);
      if (clientHas)
        await run.noneRunning('a client that has it starts nothing for this server', 0);
    } else if (!clientHas) await run.olderClient();
    else await run.run();
  } finally {
    run.finish();
  }
}

module.exports = { checkRemoteDesktop };
