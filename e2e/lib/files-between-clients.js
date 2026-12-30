'use strict';
// Files from one client to another, for interop.js: copied or cut in the Files tab of one,
// and pasted in that of a second real client.
const fs = require('node:fs');
const path = require('node:path');
const U = require('./util');
const { openSession } = require('./cdp');
const { CTRL, FilesTab, openFiles, same } = require('./files');
const { startSecondClient } = require('./second-client');
const A = require('./apps');

async function carry(tab, page, { from, to, name, cut = false }) {
  await openFiles(page, from.uuid);
  await tab.go(from.folder);
  await tab.click(name);
  await tab.key(cut ? 'x' : 'c', CTRL);
  await openFiles(page, to.uuid);
  await tab.go(to.folder);
  await tab.key('v', CTRL);
  return tab.until(
    (now) => new RegExp(`^${cut ? 'Moved' : 'Copied'} ${name}`).test(now.bar),
    20000
  );
}

async function checkBetweenClients({ stack, checks, devtools, clientDir }) {
  const page = await openSession(devtools);
  let second = null;
  try {
    const canCarry = await page.evaluate('typeof window.API?.CarryFiles === "function"');
    if (!canCarry || !fs.existsSync(path.join(clientDir, 'dist', 'Modules', 'Files'))) {
      checks.skip('files between clients', 'one of the two has no Files tab');
      return;
    }
    second = await startSecondClient(stack, page);
    checks.add('a second client is adopted', second.isOnline, { uuid: second.uuid });
    if (!second.isOnline) return;
    const place = (uuid, name) => {
      const folder = fs.realpathSync(fs.mkdtempSync(path.join(stack.work, name)));
      return { uuid, folder, at: (...parts) => path.join(folder, ...parts) };
    };
    const one = place(stack.uuid, 'files-one-');
    const two = place(second.uuid, 'files-two-');
    fs.mkdirSync(one.at('Act 1', 'Überture'), { recursive: true });
    fs.writeFileSync(one.at('Act 1', 'Überture', 'one ✓.wav'), Buffer.alloc(30_000_000, 'one'));
    for (let i = 0; i < 300; i += 1) fs.writeFileSync(one.at('Act 1', `cue ${i}`), `cue ${i}`);
    fs.writeFileSync(two.at('Notes.txt'), 'from the second');

    const tab = new FilesTab(page);
    const copied = await carry(tab, page, { from: one, to: two, name: 'Act 1' });
    const names = fs.readdirSync(one.at('Act 1'));
    checks.add(
      'a folder copied on one client is pasted on another',
      !!copied &&
        same(one.at('Act 1', 'Überture', 'one ✓.wav'), two.at('Act 1', 'Überture', 'one ✓.wav')) &&
        names.length === 301 &&
        fs.readdirSync(two.at('Act 1')).join() === names.join(),
      copied ?? (await tab.look())
    );
    const moved = await carry(tab, page, { from: two, to: one, name: 'Notes.txt', cut: true });
    const isGone = await U.poll(() => !fs.existsSync(two.at('Notes.txt')), 10000);
    checks.add(
      'a file cut on one is moved to the other',
      !!moved && !!isGone && fs.readFileSync(one.at('Notes.txt'), 'utf8') === 'from the second',
      moved ?? (await tab.look())
    );
    const problems = A.scanLogs(second.box.dir, /unhandled|TypeError|ReferenceError/i);
    checks.add('the second client had no trouble with it', !problems.length, problems);
  } finally {
    await page
      .evaluate(
        `bootstrap.Modal.getOrCreateInstance(document.querySelector('#SHOWTRAK_CLIENT_INFO')).hide()`
      )
      .catch(() => {});
    if (second) await A.killApp(second.launch);
    page.close();
  }
}

module.exports = { checkBetweenClients };
