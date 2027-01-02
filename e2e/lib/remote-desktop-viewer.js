'use strict';
// The two ends of a Remote Desktop session, for the checks in remote-desktop.js:
// the viewer in the Server's window, worked the way an operator would (its buttons,
// and a mouse and keyboard on its picture), and the screen of the Client, with
// something on it that is known and that writes down what reaches it.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const U = require('./util');
const A = require('./apps');
const { openSession } = require('./cdp');

const FIXTURE = path.join(__dirname, 'screen-fixture.js');
// Compression, and colour kept for every second pixel, change a flat colour a little.
const NEAR = 40;
// Clear of the edges, the middle and the mouse pointer.
const CORNERS = [
  [0.08, 0.08],
  [0.92, 0.08],
  [0.08, 0.92],
  [0.92, 0.92],
];

const rgb = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
const near = (seen, colour) => rgb(colour).every((part, i) => Math.abs(part - seen[i]) <= NEAR);
/** Whether four samples are the four colours of a monitor. */
const shows = (samples, colours) =>
  Array.isArray(samples) && samples.every((seen, i) => near(seen, colours[i]));
/** The colours once left and right have changed places. */
const swapped = ([a, b, c, d]) => [b, a, d, c];

/** The known content of the Client's screen (screen-fixture.js). */
async function startScreen(stack) {
  const electron = A.electronFor(stack.client.dir);
  const home = path.join(stack.work, 'client-screen');
  fs.mkdirSync(home, { recursive: true });
  const log = fs.openSync(path.join(home, 'screen.log'), 'a');
  const proc = spawn(electron, ['--no-sandbox', `--user-data-dir=${home}/data`, FIXTURE], {
    env: { ...stack.clientEnv, HOME: home },
    stdio: ['pipe', 'pipe', log],
  });
  fs.closeSync(log);
  proc.stdin.on('error', () => {});
  const seen = [];
  let monitors = null;
  let pending = '';
  proc.stdout.on('data', (chunk) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      const entry = JSON.parse(line);
      if (entry.e === 'ready') monitors = entry.monitors;
      else seen.push(entry);
    }
  });
  const tell = (command) => proc.stdin.write(`${JSON.stringify(command)}\n`);
  await U.poll(() => monitors, 20000);
  if (!monitors) {
    proc.kill('SIGKILL');
    throw new Error('the test screen did not start on the client');
  }
  return {
    monitors,
    seen,
    clear: () => seen.splice(0),
    swap() {
      for (const monitor of monitors) monitor.colours = swapped(monitor.colours);
      tell({ do: 'swap' });
    },
    busy: (on) => tell({ do: 'busy', on }),
    stop: () => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
    },
  };
}

/**
 * The Client's processes: Remote Desktop's own, all of them, and their memory. What takes
 * the small pictures for the wall stays for a while after the last one, so it is told
 * apart (`stills`) and not counted in the rest.
 */
function clientProcesses(stack) {
  const pids = [stack.clientLaunch.pid, ...A.descendants(stack.clientLaunch.pid)];
  const found = pids
    .map((pid) => {
      const res = spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
      return { pid, command: (res.stdout || '').trim() };
    })
    .filter((entry) => entry.command && !/<defunct>/.test(entry.command));
  const isStills = ({ command }) => /showtrak-desktop stills/.test(command);
  const all = found.filter((entry) => !isStills(entry));
  const kind = ({ command }) =>
    (/--utility-sub-type=(\S+)/.exec(command) || /--type=(\S+)/.exec(command) || [])[1] || 'main';
  let kb = 0;
  for (const { pid } of all) {
    try {
      const text = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
      kb += Number((/^Pss:\s+(\d+)/m.exec(text) || [])[1] || 0);
    } catch {
      /* gone, or not Linux */
    }
  }
  return {
    kinds: all.map(kind).sort(),
    stills: found.filter(isStills).map(({ command }) => command.slice(0, 400)),
    remoteDesktop: all
      .filter(({ command }) => /--remote-desktop-host|showtrak-desktop/.test(command))
      .map(({ command }) => command.slice(0, 400)),
    megabytes: Math.round(kb / 1024),
  };
}

/** Whether a process is the Client itself, or was started by it (Linux). */
function isOfClient(stack, pid) {
  if (pid === stack.clientLaunch.pid) return true;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) === stack.clientLaunch.pid;
  } catch {
    return false;
  }
}

/**
 * Bytes the Client has sent to the Server so far (Linux), on the connections that are
 * open. `all`: also those of the programs it started.
 */
function clientSent(stack, { all = false } = {}) {
  const { stdout } = spawnSync('ss', ['-tinpH', `dport = :${stack.port}`], { encoding: 'utf8' });
  let bytes = 0;
  const lines = String(stdout || '').split('\n');
  for (let i = 0; i + 1 < lines.length; i++) {
    const pid = Number(/pid=(\d+),/.exec(lines[i])?.[1]);
    if (all ? !isOfClient(stack, pid) : pid !== stack.clientLaunch.pid) continue;
    bytes += Number((/bytes_sent:(\d+)/.exec(lines[i + 1]) || [])[1] || 0);
  }
  return bytes;
}

/**
 * The viewer in one of the Server's pages: the main window's tab, the wall, or a
 * client's own window.
 * `root` is what the viewer is in.
 */
async function openViewer(devtools, { url = null, root }) {
  const page = await openSession(devtools, url);
  const part = (name) => `document.querySelector('${root} [data-rd="${name}"]')`;
  // Everything the server tells this window about sessions, as it comes.
  await page.evaluate(`(() => {
    if (window.__stRd) return;
    const seen = (window.__stRd = { events: [], exits: [], frames: 0, session: null });
    window.API.OnRemoteDesktopEvent((e) => {
      seen.session = e.SessionID;
      seen.events.push(e);
    });
    window.API.OnRemoteDesktopExit((e) => seen.exits.push(e));
    window.API.OnRemoteDesktopFrame(() => { seen.frames += 1; });
  })()`);

  const viewer = {
    page,
    evaluate: page.evaluate,
    click: (name) => page.evaluate(`${part(name)}.click()`),
    /** What the viewer says and shows right now. */
    state: () =>
      page.evaluate(`(() => {
        const viewer = document.querySelector('${root} .remote-desktop');
        if (!viewer) return null;
        const text = (name) => viewer.querySelector('[data-rd="' + name + '"]').textContent;
        const shown = (name) =>
          !viewer.querySelector('[data-rd="' + name + '"]').classList.contains('d-none');
        return {
          live: viewer.classList.contains('has-picture') && !shown('overlay'),
          inControl: viewer.classList.contains('is-in-control'),
          figures: text('figures'),
          // An icon, and its name: "Quality: Auto (Medium)".
          quality: viewer.querySelector('[data-rd="quality"]').ariaLabel.replace('Quality: ', ''),
          // The one line there is without a picture.
          overlay: shown('overlay') ? text('overlay-text') : null,
          canConnect: shown('overlay') && shown('reconnect') &&
            !viewer.querySelector('[data-rd="reconnect"]').disabled,
          controlDisabled: viewer.querySelector('[data-rd="control"]').disabled,
          screens: [...viewer.querySelectorAll('[data-rd="screens"] [data-screen]')].map((o) => ({
            number: Number(o.dataset.screen), label: o.getAttribute('aria-label'),
            text: o.textContent, chosen: o.getAttribute('aria-checked') === 'true',
          })),
          // What the number or icon under the mouse is.
          popover: shown('popover') ? text('popover') : null,
          // The controls over the picture.
          island: viewer.classList.contains('has-island'),
        };
      })()`),
    seen: () => page.evaluate('window.__stRd'),
    async until(test, timeoutMs = 10000) {
      return U.poll(
        async () => {
          const now = await viewer.state();
          return now && test(now) ? now : null;
        },
        timeoutMs,
        100
      );
    },
    /** What the page writes in the viewer within a time, by name. */
    writes: (ms) =>
      page.evaluate(
        `new Promise((resolve) => {
          const seen = {};
          const watch = new MutationObserver((list) => {
            for (const { target, type, attributeName } of list) {
              const at = target.nodeType === 1 ? target : target.parentElement;
              const what = [type, attributeName, at?.dataset.rd || at?.className].join(' ');
              seen[what] = (seen[what] || 0) + 1;
            }
          });
          watch.observe(document.querySelector('${root} .remote-desktop'), {
            subtree: true, childList: true, attributes: true, characterData: true,
          });
          setTimeout(() => { watch.disconnect(); resolve(seen); }, ${ms});
        })`,
        ms + 5000
      ),
    /** Whether the picture is in the video element, and not on the canvas in reserve. */
    inVideo: () => page.evaluate(`!!${part('video')} && !${part('video')}.hidden`),
    /** How much of the viewer, across and down, the picture leaves free. */
    beside: () =>
      page.evaluate(`(() => {
        const [place, picture] = [document.querySelector('${root} .remote-desktop'), ${part('frame')}]
          .map((element) => element.getBoundingClientRect());
        return [place.width - picture.width, place.height - picture.height].map(Math.round);
      })()`),
    /** The colour at each corner of the picture, as it is shown. */
    corners: () =>
      page.evaluate(`(() => {
        const shown = document.querySelector('${root} .remote-desktop-picture:not([hidden])');
        if (!shown?.checkVisibility({ visibilityProperty: true })) return null;
        const width = shown.videoWidth ?? shown.width;
        if (!width || width < 20) return null;
        const canvas = new OffscreenCanvas(width, shown.videoHeight ?? shown.height);
        const context = canvas.getContext('2d');
        context.drawImage(shown, 0, 0, canvas.width, canvas.height);
        return ${JSON.stringify(CORNERS)}.map(([x, y]) => {
          const at = [Math.round(x * canvas.width) - 2, Math.round(y * canvas.height) - 2];
          const { data } = context.getImageData(at[0], at[1], 5, 5);
          const sum = [0, 0, 0];
          for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
          return sum.map((total) => Math.round(total / (data.length / 4)));
        });
      })()`),
    /** Wait until the picture is of this monitor. Answers how long that took, or null. */
    async untilShows(monitor, timeoutMs = 10000) {
      const since = Date.now();
      const there = await U.poll(
        async () => shows(await viewer.corners(), monitor.colours),
        timeoutMs,
        20
      );
      return there ? Date.now() - since : null;
    },
    quality: (value) =>
      page.evaluate(`(() => {
        ${part('quality')}.click();
        ${part('quality-menu')}.querySelector('[data-quality="${value}"]').click();
      })()`),
    pickScreen: (number) =>
      page.evaluate(`${part('screens')}.querySelector('[data-screen="${number}"]').click()`),
    /** The middle of something in the viewer, on the page. */
    middle: (selector) =>
      page.evaluate(`(() => {
        const { left, top, width, height } = document
          .querySelector('${root} ${selector}')
          .getBoundingClientRect();
        return { x: left + width / 2, y: top + height / 2 };
      })()`),
    /** The mouse, anywhere on the page. */
    async pointAt({ x, y }, click = false) {
      const send = (type, more = {}) =>
        page.call('Input.dispatchMouseEvent', { type, x, y, ...more });
      await send('mouseMoved');
      if (!click) return;
      await send('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
      await send('mouseReleased', { button: 'left', buttons: 0, clickCount: 1 });
    },

    /** The mouse on the picture, at fractions of it. */
    async mouse(type, x, y, { button = 'none', buttons = 0, ...more } = {}) {
      const box = await page.evaluate(`(() => {
        const { left, top, width, height } = ${part('frame')}.getBoundingClientRect();
        return { left, top, width, height };
      })()`);
      await page.call('Input.dispatchMouseEvent', {
        type,
        x: box.left + x * box.width,
        y: box.top + y * box.height,
        button,
        buttons,
        ...(button === 'none' ? {} : { clickCount: 1 }),
        ...more,
      });
    },
    async press(x, y, button = 'left') {
      const buttons = { left: 1, right: 2, middle: 4 }[button];
      await viewer.mouse('mouseMoved', x, y);
      await viewer.mouse('mousePressed', x, y, { button, buttons });
      await viewer.mouse('mouseReleased', x, y, { button, buttons: 0 });
    },
    keyDown: (code, key, more = {}) =>
      page.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', code, key, ...more }),
    keyUp: (code, key, more = {}) =>
      page.call('Input.dispatchKeyEvent', { type: 'keyUp', code, key, ...more }),
    async screenshot(file) {
      const { data } = await page.call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    },
    close: () => page.close(),
  };
  return viewer;
}

module.exports = {
  startScreen,
  clientProcesses,
  clientSent,
  openViewer,
  shows,
  swapped,
};
