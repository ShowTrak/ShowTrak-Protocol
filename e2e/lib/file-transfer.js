'use strict';
// Files dropped on the Remote Desktop viewer (Server 3.38.1+, Client 3.32.1+), for the
// checks in remote-desktop.js and for file-transfer-link.js: a folder with everything in
// it that a file system can hold, dropped as Chromium itself does it, and looked at again
// where the Client put it.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const U = require('./util');
const A = require('./apps');
const { rendererEval } = require('./cdp');

const LINUX_TMPFS = 0x01021994;

/** Where the Client puts what it receives (src/runtime/file-transfer/place.ts). */
function arrivals(stack) {
  let base = stack.clientEnv.TMPDIR || '/tmp';
  if (fs.statfsSync(base).type === LINUX_TMPFS) base = '/var/tmp';
  return path.join(base, 'ShowTrak Files');
}

/** The transfers there, oldest first, and whether each is marked as incomplete. */
function listArrivals(stack) {
  const folder = arrivals(stack);
  if (!fs.existsSync(folder)) return [];
  const names = fs.readdirSync(folder);
  return names
    .filter((name) => !name.startsWith('.'))
    .sort()
    .map((name) => ({
      path: path.join(folder, name),
      incomplete: names.includes(`.${name}.incomplete`),
    }));
}

const digest = (file) => {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(4 * 1024 * 1024);
  for (let got; (got = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
    hash.update(buffer.subarray(0, got));
  }
  fs.closeSync(fd);
  return hash.digest('hex');
};

/** What is in a folder, by path: contents, links and what can be run. */
function tree(folder, below = '') {
  const found = {};
  for (const entry of fs.readdirSync(path.join(folder, below), { withFileTypes: true })) {
    const name = below ? `${below}/${entry.name}` : entry.name;
    const full = path.join(folder, name);
    if (entry.isSymbolicLink()) found[name] = `-> ${fs.readlinkSync(full)}`;
    else if (entry.isDirectory()) Object.assign(found, { [name]: 'folder' }, tree(folder, name));
    else found[name] = `${digest(full)}${fs.statSync(full).mode & 0o100 ? ' x' : ''}`;
  }
  return found;
}

/** A folder to send. The .asar is a real one: Electron shows those as folders. */
function makeFolder(stack, name, megabytes = 24) {
  const root = path.join(stack.work, 'to-send', name);
  const deep = path.join(root, 'Audio', 'Act 1', 'Überture ✓');
  fs.mkdirSync(deep, { recursive: true });
  fs.mkdirSync(path.join(root, 'nothing in here'));
  fs.writeFileSync(path.join(root, 'readme.txt'), 'hello');
  fs.writeFileSync(path.join(root, 'empty.txt'), '');
  fs.writeFileSync(path.join(root, 'run me.sh'), '#!/bin/sh\n', { mode: 0o755 });
  const large = fs.openSync(path.join(root, 'large.bin'), 'w');
  for (let i = 0; i < megabytes; i++) fs.writeSync(large, crypto.randomBytes(1024 * 1024));
  fs.closeSync(large);
  for (let i = 0; i < 300; i++) {
    fs.writeFileSync(path.join(deep, `cue ${i}.wav`), crypto.randomBytes(i * 50));
  }
  const asar = path.join(
    path.dirname(A.electronFor(stack.client.dir)),
    'resources',
    'default_app.asar'
  );
  if (fs.existsSync(asar)) fs.copyFileSync(asar, path.join(root, 'app.asar'));
  if (process.platform !== 'win32') fs.symlinkSync('readme.txt', path.join(root, 'link'));
  return root;
}

/** Drop these on the middle of the viewer, as from the system's file browser. */
async function drop(viewer, files, { hover = null } = {}) {
  const at = await viewer.middle('[data-rd="stage"]');
  const data = { items: [], files, dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver']) {
    await viewer.page.call('Input.dispatchDragEvent', { type, ...at, data });
  }
  if (hover) await hover();
  await viewer.page.call('Input.dispatchDragEvent', { type: 'drop', ...at, data });
}

/** The card and the bar, as they are now. */
const look = (viewer) =>
  viewer.evaluate(`(() => {
    const part = (name) => document.querySelector('.remote-desktop [data-rdf="' + name + '"]');
    const shown = (element) => !element.classList.contains('d-none');
    const bar = part('name').closest('.remote-desktop-transfer');
    return {
      drop: shown(part('drop')) ? part('drop-text').textContent : null,
      card: shown(part('card'))
        ? { title: part('title').textContent, detail: part('detail').textContent,
            ready: !part('yes').disabled }
        : null,
      bar: shown(bar)
        ? { kind: bar.dataset.kind, name: part('name').textContent,
            state: part('state').textContent, percent: Number(part('track').ariaValueNow) }
        : null,
    };
  })()`);

const until = (viewer, test, timeoutMs = 10000, everyMs = 50) =>
  U.poll(
    async () => {
      const now = await look(viewer);
      return test(now) ? now : null;
    },
    timeoutMs,
    everyMs
  );

const press = (viewer, name) =>
  viewer.evaluate(`document.querySelector('.remote-desktop [data-rdf="${name}"]').click()`);

/** Drop, wait for the count, and confirm. Answers what the card said. */
async function send(viewer, files) {
  await drop(viewer, files);
  const asked = await until(viewer, ({ card }) => card?.ready, 30000);
  if (asked) await press(viewer, 'yes');
  return asked?.card ?? null;
}

const ended = ({ bar }) => bar && bar.kind !== 'busy';

/** For remote-desktop.js: `run` is its RemoteDesktopChecks, with a live viewer. */
async function checkFiles(run) {
  const { checks, viewer, stack } = run;
  const folder = makeFolder(stack, 'Show ✓ files');
  const before = listArrivals(stack).length;
  let over = null;
  await drop(viewer, [folder], {
    hover: async () => {
      over = await look(viewer);
      await run.keep('files-drop');
    },
  });
  checks.add('files held over the viewer are offered a place', /^Send to /.test(over?.drop), over);
  const asked = await until(viewer, ({ card }) => card?.ready, 15000);
  checks.add(
    'dropping them asks first, and says how much it is',
    !!asked &&
      !asked.drop &&
      /^Send Show ✓ files to .+\?$/.test(asked.card.title) &&
      /^30\d files, \d+ MB$/.test(asked.card.detail),
    asked
  );
  await run.keep('files-card');
  await press(viewer, 'no');
  const refused = await until(viewer, ({ card, bar }) => !card && !bar, 3000);
  checks.add(
    'Cancel sends nothing',
    !!refused && listArrivals(stack).length === before,
    await look(viewer)
  );
  await send(viewer, [folder]);
  const done = await until(viewer, ended, 60000);
  await run.keep('files-sent');
  checks.add(
    'the folder is sent, and the bar says so',
    done?.bar.kind === 'done' && done.bar.name === 'Sent Show ✓ files',
    await look(viewer)
  );
  const there = listArrivals(stack).at(-1);
  if (!there || !done) return;
  const [sent, got] = [tree(path.dirname(folder)), tree(there.path)];
  checks.add(
    'everything in it is on the client, byte for byte',
    !there.incomplete && JSON.stringify(sent) === JSON.stringify(got),
    Object.keys({ ...sent, ...got }).filter((name) => sent[name] !== got[name])
  );
  const shown = await U.poll(
    () => fs.existsSync(stack.opened) && fs.readFileSync(stack.opened, 'utf8').trim(),
    5000
  );
  checks.add('and shown there in the file browser', shown === there.path, [shown, there.path]);
  fs.rmSync(there.path, { recursive: true });
  const gone = await until(viewer, ({ bar }) => !bar, 9000);
  checks.add('the bar goes by itself', !!gone, await look(viewer));
}

/** File Management in the client's own window, which has to be open. */
async function checkSwitchedOff(run) {
  const { checks, viewer, stack } = run;
  const choose = async (allowed) => {
    const button = `document.querySelector('[data-files-allowed="${allowed}"]')`;
    await rendererEval(stack.clientDevtools, `${button}.click()`);
    return U.poll(
      () => rendererEval(stack.clientDevtools, `${button}.ariaChecked === 'true'`),
      3000
    );
  };
  const folder = makeFolder(stack, 'Not now');
  checks.add('File Management can be switched off on the client', !!(await choose(false)));
  await U.sleep(500);
  await drop(viewer, [folder]);
  const said = await U.poll(
    () =>
      viewer.evaluate(`(() => {
        const say = document.querySelector('.remote-desktop [data-rd="say"]');
        return say.classList.contains('d-none') ? '' : say.textContent;
      })()`),
    5000
  );
  const now = await look(viewer);
  checks.add(
    'files dropped then are not sent, and why is said',
    // The bar may still be about the folder that was sent before.
    said === 'File Management is disabled on this client.' &&
      !now.card &&
      !/Not now/.test(now.bar?.name),
    { said, ...now }
  );
  await choose(true);
  await U.sleep(500);
  await drop(viewer, [folder]);
  const asked = await until(viewer, ({ card }) => card?.ready, 15000);
  checks.add('switched on again, they are taken', !!asked, await look(viewer));
  await press(viewer, 'no');
}

module.exports = {
  arrivals,
  checkFiles,
  checkSwitchedOff,
  drop,
  ended,
  listArrivals,
  look,
  makeFolder,
  press,
  send,
  tree,
  until,
};
