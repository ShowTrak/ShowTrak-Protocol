'use strict';
// Checks of the Files tab for interop.js: a folder of the client is looked through and
// worked with as somebody would, with a real mouse, real keys and real files.
//
//   new Server + new Client    all of it
//   new Server + older Client  the tab says that the client needs an update
//   older Server               it has no such tab; nothing to check
const fs = require('node:fs');
const path = require('node:path');
const U = require('./util');
const { openSession } = require('./cdp');
const { checkForever, checkGrid, checkStars } = require('./files-more');

const CTRL = 2;
const KEYS = { Enter: 13, Backspace: 8, Delete: 46, F2: 113 };
const MANY = 5000;

/** What is on the page now. Runs in it. */
const LOOK = `(() => {
  const part = (name) => document.querySelector('.files [data-files="' + name + '"]');
  const shown = (element) => !!element && !element.classList.contains('d-none');
  const label = (element) => element.querySelector('.files-label')?.textContent ?? null;
  const items = [...document.querySelectorAll('.files-item')];
  const bar = document.querySelector('.files .transfer-bar');
  return {
    blocked: shown(part('blocked')) ? part('blocked').textContent : null,
    folder: [...document.querySelectorAll('.files-crumb')].at(-1)?.title ?? null,
    names: items.sort((a, b) => a.dataset.at - b.dataset.at).map(label),
    chosen: items.filter((item) => item.classList.contains('is-chosen')).map(label),
    count: part('count').textContent,
    overlay: shown(part('overlay')) ? part('overlay-text').textContent : null,
    bar: shown(bar) ? bar.querySelector('[data-rdf="name"]').title : null,
    say: shown(part('say')) ? part('say').textContent : null,
    question: document.querySelector('#CONFIRM_TOAST_MESSAGE')?.textContent ?? null,
  };
})()`;

/** The tab, as somebody uses it. */
class FilesTab {
  constructor(page) {
    this.page = page;
  }

  look() {
    return this.page.evaluate(LOOK);
  }

  /** What is there once it is like that, or null. */
  until(test, timeoutMs = 10000) {
    return U.poll(
      async () => {
        const now = await this.look();
        return test(now) ? now : null;
      },
      timeoutMs,
      40
    );
  }

  press(selector) {
    return this.page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  }

  /** Where something of that name is on the page. */
  at(name) {
    return this.page.evaluate(`(() => {
      const item = [...document.querySelectorAll('.files-item')].find(
        (each) => each.querySelector('.files-label')?.textContent === ${JSON.stringify(name)}
      );
      const box = item?.querySelector('.files-name').getBoundingClientRect();
      return box && { x: box.x + Math.min(box.width / 2, 60), y: box.y + box.height / 2 };
    })()`);
  }

  async click(name, { count = 1 } = {}) {
    const at = await this.at(name);
    if (!at) throw new Error(`${name} is not in the list`);
    for (let clickCount = 1; clickCount <= count; clickCount += 1) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        const event = { type, ...at, button: 'left', clickCount };
        await this.page.call('Input.dispatchMouseEvent', event);
      }
    }
    await U.sleep(60);
  }

  async key(key, modifiers = 0) {
    const windowsVirtualKeyCode = KEYS[key] ?? key.toUpperCase().charCodeAt(0);
    const event = { key, code: KEYS[key] ? key : `Key${key.toUpperCase()}`, windowsVirtualKeyCode };
    const text = key === 'Enter' ? { text: '\r' } : {};
    await this.page.call('Input.dispatchKeyEvent', {
      type: text.text ? 'keyDown' : 'rawKeyDown',
      ...event,
      ...text,
      modifiers,
    });
    await this.page.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event, modifiers });
    await U.sleep(60);
  }

  async write(text) {
    await this.page.call('Input.insertText', { text });
    await this.key('Enter');
  }

  /** Go to a folder by typing where it is. */
  async go(folder) {
    await this.press('.files [data-files="path"]');
    await this.write(folder);
    return this.until((now) => now.folder === folder && (now.names.length || now.overlay));
  }

  /** Drop files of this machine on something in the list. */
  async drop(files, name) {
    const at = await this.at(name);
    const data = { items: [], files, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await this.page.call('Input.dispatchDragEvent', { type, ...at, data });
    }
  }
}

function makeShow(folder) {
  const put = (name, bytes) => {
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(bytes, name));
  };
  fs.mkdirSync(path.join(folder, 'Act 2'), { recursive: true });
  put('Act 1/Überture ✓.wav', 3_000_000);
  put('Track 2.mp3', 70_000);
  put('Track 10.mp3', 80_000);
  put('Notes.txt', 100);
  put('.hidden', 10);
  for (let i = 0; i < MANY; i += 1) put(`Many/cue ${i}.wav`, 0);
}

const same = (a, b) => fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));

async function checkAround(tab, checks, show) {
  const first = await tab.go(show);
  checks.add(
    'a folder of the client is listed, folders first and numbers in order',
    first?.names.join() === 'Act 1,Act 2,Many,Notes.txt,Track 2.mp3,Track 10.mp3',
    first ?? (await tab.look())
  );
  if (!first) return false;
  const began = Date.now();
  await tab.click('Many', { count: 2 });
  const many = await tab.until((now) => now.count === `${MANY.toLocaleString('en')} items`);
  checks.add(`a folder with ${MANY} files opens`, !!many, { ms: Date.now() - began });
  await tab.key('Backspace');
  const back = await tab.until((now) => now.folder === show && now.names.length === 6);
  checks.add('up again, on the folder it came from', back?.chosen.join() === 'Many', back?.chosen);
  return !!back;
}

async function checkThere(tab, checks, show) {
  const there = (...parts) => fs.existsSync(path.join(show, ...parts));
  await tab.click('Notes.txt');
  await tab.key('F2');
  await tab.write('Cue list');
  const renamed = await tab.until((now) => now.chosen.join() === 'Cue list.txt');
  checks.add('a file gets another name', !!renamed && there('Cue list.txt'), await tab.look());
  await tab.press('.files [data-files="make"]');
  await tab.until((now) => now.names.includes(null));
  await tab.write('Act 3');
  await tab.until((now) => now.names.includes('Act 3'));
  checks.add('a folder is made', there('Act 3'), await tab.look());

  await tab.click('Track 2.mp3');
  await tab.key('c', CTRL);
  await tab.key('v', CTRL);
  const twice = await tab.until(
    (now) => now.names.filter((name) => /^Track 2.*\.mp3$/.test(name)).length === 2
  );
  checks.add('copy and paste makes a second one', !!twice, await tab.look());
  await tab.click('Track 10.mp3');
  await tab.key('x', CTRL);
  await tab.click('Act 2', { count: 2 });
  await tab.until((now) => now.folder === path.join(show, 'Act 2') && now.overlay);
  await tab.key('v', CTRL);
  await tab.until((now) => now.names.includes('Track 10.mp3'));
  checks.add(
    'cut and paste moves one',
    there('Act 2', 'Track 10.mp3') && !there('Track 10.mp3'),
    await tab.look()
  );
  await tab.key('Backspace');
  await tab.until((now) => now.folder === show && now.names.includes('Cue list.txt'));
}

async function checkBetween(tab, checks, show, stack) {
  const here = path.join(stack.work, 'files-here');
  fs.mkdirSync(path.join(here, 'Stings', 'deep'), { recursive: true });
  const sting = path.join(here, 'Stings', 'deep', 'sting ✓.wav');
  fs.writeFileSync(sting, Buffer.alloc(2_000_000, 'sting'));
  await tab.drop([path.join(here, 'Stings')], 'Act 3');
  const sent = path.join(show, 'Act 3', 'Stings', 'deep', 'sting ✓.wav');
  await U.poll(() => fs.existsSync(sent), 10000);
  checks.add('a folder dropped on a folder is in it', same(sting, sent), await tab.look());

  await tab.click('Act 1');
  await tab.press('.files [data-files="download"]');
  const done = await tab.until((now) => now.bar === 'Downloaded Act 1', 15000);
  // Where Linux has no folder for downloads, they go in the home folder.
  const got = ['Downloads', '']
    .map((folder) => path.join(stack.serverSandbox.home, folder, 'Act 1', 'Überture ✓.wav'))
    .find((file) => fs.existsSync(file));
  checks.add(
    'a folder is downloaded',
    !!done && !!got && same(path.join(show, 'Act 1', 'Überture ✓.wav'), got),
    done ?? (await tab.look())
  );
}

async function checkDelete(tab, checks, show) {
  await tab.click('Cue list.txt');
  await tab.key('Delete');
  const asked = await tab.until((now) => /^Move Cue list\.txt to the /.test(now.question));
  checks.add('deleting is asked about first', !!asked, await tab.look());
  if (!asked) return;
  await tab.press('#CONFIRM_TOAST_CONFIRM');
  // Where there is no bin to put it in, that is another question.
  const next = await tab.until(
    (now) => !now.names.includes('Cue list.txt') || /cannot go to the/.test(now.question)
  );
  if (next?.names.includes('Cue list.txt')) await tab.press('#CONFIRM_TOAST_CONFIRM');
  await tab.until((now) => !now.names.includes('Cue list.txt'));
  checks.add('and then it is gone', !fs.existsSync(path.join(show, 'Cue list.txt')), next);
}

/** With the client's window closed, what goes on is said in the corner of the main one. */
async function checkCorner(tab, checks, show, stack) {
  const { page } = tab;
  const card = () =>
    page.evaluate(`(() => {
      const card = document.querySelector('#ACTIVITIES_FLOAT:not(.d-none) .activity-card');
      const text = (name) => card.querySelector('[data-part="' + name + '"]').textContent;
      return card && { name: text('name') + text('tail'), state: text('state') };
    })()`);
  const until = (test) => U.poll(async () => (test(await card()) ? true : null), 10000, 50);
  const gone = path.join(show, 'gone.wav');
  await page.evaluate(
    `window.API.DownloadFiles(${JSON.stringify(stack.uuid)}, ${JSON.stringify([gone])}, false)`
  );
  await tab.until((now) => /not downloaded/.test(now.bar));
  const over = await card();
  await page.evaluate(
    `bootstrap.Modal.getInstance(document.querySelector('#SHOWTRAK_CLIENT_INFO')).hide()`
  );
  const there = await until((now) => now?.name === 'gone.wav not downloaded');
  checks.add(
    'what goes on moves to the corner when the window of the client is closed',
    !over && !!there,
    { over, now: await card() }
  );
  await tab.press('.activity-card [data-part="stop"]');
  checks.add('and is closed there', !!(await until((now) => !now)), await card());
}

/**
 * Open the client, close it, and open it again at the worst moment: the window itself is
 * gone, but what was behind it is still fading. Whether its Files tab then works.
 */
async function openWhileClosing(page, uuid) {
  await page.evaluate(
    `(async () => {
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      const until = async (test) => {
        for (let i = 0; i < 200 && !test(); i += 1) await wait(20);
      };
      const modal = document.querySelector('#SHOWTRAK_CLIENT_INFO');
      const isOpen = () => modal.classList.contains('show');
      const open = async () => {
        document.querySelector('.SHOWTRAK_PC[data-uuid=${JSON.stringify(uuid)}]')
          .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        await until(isOpen);
        await wait(500);
      };
      // The checks before these may only just have closed it.
      await wait(800);
      await open();
      bootstrap.Modal.getOrCreateInstance(modal).hide();
      await until(() => modal.style.display === 'none');
      await open();
      document.querySelector('#CLIENT_INFO_NAV [data-client-info-tab-target="files"]').click();
    })()`,
    20000
  );
  const there = `!!document.querySelector('#SHOWTRAK_CLIENT_INFO.show .files')`;
  return !!(await U.poll(() => page.evaluate(there), 3000, 100));
}

/** The Files tab of a client, whatever client's window is open now. */
async function openFiles(page, uuid) {
  await page.evaluate(
    `(async () => {
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      const modal = document.querySelector('#SHOWTRAK_CLIENT_INFO');
      bootstrap.Modal.getInstance(modal)?.hide();
      for (let i = 0; i < 100 && modal.style.display === 'block'; i += 1) await wait(20);
      document.querySelector('.SHOWTRAK_PC[data-uuid=${JSON.stringify(uuid)}]')
        .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      for (let i = 0; i < 100 && !modal.classList.contains('show'); i += 1) await wait(20);
      await wait(500);
      document.querySelector('#CLIENT_INFO_NAV [data-client-info-tab-target="files"]').click();
      // It grows for this tab: what is measured before it has moves away again.
      await wait(500);
    })()`,
    20000
  );
  const tab = new FilesTab(page);
  return tab.until((now) => now.names.length || now.overlay || now.blocked);
}

async function checkFilesTab({ stack, checks, devtools, clientDir }) {
  const page = await openSession(devtools);
  try {
    if (!(await page.evaluate('typeof window.API?.StartFileJob === "function"'))) {
      checks.skip('files', `server ${stack.server.version} has no Files tab`);
      return;
    }
    const opened = await openWhileClosing(page, stack.uuid);
    checks.add('a client opened again while its window is closing has its Files tab', opened);
    if (!opened) return;
    const tab = new FilesTab(page);
    if (!fs.existsSync(path.join(clientDir, 'dist', 'Modules', 'Files'))) {
      const said = await tab.until((now) => now.blocked);
      checks.add(
        'the files of an older client: it says which version it takes',
        /^Files needs ShowTrak Client/.test(said?.blocked),
        said
      );
      return;
    }
    const first = await tab.until((now) => now.names.length || now.overlay || now.blocked);
    checks.add(
      'the Files tab starts in a folder of the client',
      !!first?.folder,
      first ?? (await tab.look())
    );
    if (!first?.folder) return;
    const show = fs.realpathSync(fs.mkdtempSync(path.join(stack.work, 'files-there-')));
    makeShow(show);
    if (!(await checkAround(tab, checks, show))) return;
    await checkThere(tab, checks, show);
    await checkBetween(tab, checks, show, stack);
    await checkDelete(tab, checks, show);
    await checkForever(tab, checks, show);
    await checkStars(tab, checks, show);
    await checkGrid(tab, checks, show);
    await checkCorner(tab, checks, show, stack);
  } finally {
    await page
      .evaluate(
        `bootstrap.Modal.getOrCreateInstance(document.querySelector('#SHOWTRAK_CLIENT_INFO')).hide()`
      )
      .catch(() => {});
    page.close();
  }
}

module.exports = { checkFilesTab, FilesTab, openFiles, same, CTRL };
