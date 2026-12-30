'use strict';
// More of the Files tab, for ./files.js: the menu of a right click, starred folders, what
// is deleted for good, and the grid. `tab` is the FilesTab of that file.
const fs = require('node:fs');
const path = require('node:path');
const U = require('./util');

/** What is in the menu that is open, and at the side. Runs in the page. */
const LOOK = `(() => ({
  menu: [...document.querySelectorAll('.files-menu .files-menu-title')].map((row) => row.textContent),
  stars: [...document.querySelectorAll('.files-place[data-star]')].map((place) => ({
    name: place.querySelector('.files-place-name').textContent,
    isGone: !!place.querySelector('.files-place-broken'),
    takesDrops: 'drop' in place.dataset,
  })),
}))()`;

const PLACE_OF = (selector, name) => `(() => {
  const found = [...document.querySelectorAll(${JSON.stringify(selector)})].find(
    (each) => each.textContent.trim() === ${JSON.stringify(name)}
  );
  const box = found?.getBoundingClientRect();
  return box && { x: box.x + Math.min(box.width / 2, 60), y: box.y + box.height / 2 };
})()`;

class More {
  constructor(tab, checks) {
    this.tab = tab;
    this.checks = checks;
  }

  look() {
    return this.tab.page.evaluate(LOOK);
  }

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

  /** The mouse, with any button and any keys held. */
  async mouse(at, { button = 'left', modifiers = 0 } = {}) {
    const { page } = this.tab;
    await page.call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.call('Input.dispatchMouseEvent', {
        type,
        ...at,
        button,
        clickCount: 1,
        modifiers,
      });
    }
    await U.sleep(60);
  }

  async menuOf(at) {
    await this.mouse(at, { button: 'right' });
    return (await this.until((now) => now.menu.length, 3000))?.menu ?? [];
  }

  async pick(title) {
    await this.tab.page.evaluate(`[...document.querySelectorAll('.files-menu-row')]
      .find((row) => row.querySelector('.files-menu-title').textContent === ${JSON.stringify(title)})
      .click()`);
    await U.sleep(60);
  }
}

const starOf = (now, name) => now.stars.find((star) => star.name === name);

/** A folder is starred, goes, comes back, and is no longer starred. */
async function checkStars(tab, checks, show) {
  const more = new More(tab, checks);
  const place = (name) => tab.page.evaluate(PLACE_OF('.files-place[data-star]', name));
  const forFile = await more.menuOf(await tab.at('Track 2.mp3'));
  checks.add('a file cannot be starred', forFile.length > 3 && !forFile.includes('Star'), forFile);
  const forFolder = await more.menuOf(await tab.at('Act 2'));
  await more.pick('Star');
  const starred = await more.until((now) => starOf(now, 'Act 2')?.isGone === false);
  checks.add('a folder is starred from its menu, and is at the side', !!starred, {
    forFolder,
    now: await more.look(),
  });
  if (!starred) return;

  // Somebody on the client gives it another name, while the folder it is in is shown.
  fs.renameSync(path.join(show, 'Act 2'), path.join(show, 'Act Two'));
  const gone = await more.until((now) => starOf(now, 'Act 2')?.isGone);
  checks.add(
    'one that is no longer there has a broken link, and takes nothing dropped on it',
    !!gone && !starOf(gone, 'Act 2').takesDrops,
    await more.look()
  );
  await more.mouse(await place('Act 2'));
  const said = await tab.until((now) => now.overlay === 'This folder does not exist');
  checks.add('going there says that it does not exist', !!said, await tab.look());

  // And back, while something else is looked at: then the client has to be asked.
  await tab.go(path.join(show, 'Act 1'));
  fs.renameSync(path.join(show, 'Act Two'), path.join(show, 'Act 2'));
  const back = await more.until((now) => starOf(now, 'Act 2')?.isGone === false, 25000);
  checks.add('it is whole again once the folder is back', !!back, await more.look());
  await more.mouse(await place('Act 2'));
  const there = await tab.until((now) => now.folder === path.join(show, 'Act 2') && !!now.count);
  checks.add('a click on it goes there', !!there, await tab.look());

  const own = await more.menuOf(await place('Act 2'));
  await more.pick('Unstar');
  const none = await more.until((now) => !now.stars.length);
  const kept = await tab.page.evaluate(`localStorage.getItem('showtrak.files.starred')`);
  checks.add(
    'its star is taken away from its own menu',
    own.join() === 'Open,Unstar' && !!none && kept === '{}',
    { own, kept }
  );
  await tab.go(show);
}

/** Two at once, with one of them a folder that is not empty: past the bin. */
async function checkForever(tab, checks, show) {
  const more = new More(tab, checks);
  const [folder, file] = [path.join(show, 'Old show'), path.join(show, 'Old notes.txt')];
  fs.mkdirSync(path.join(folder, 'deep'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'deep', 'cue.wav'), 'x');
  fs.writeFileSync(file, 'x');
  await tab.go(path.join(show, 'Act 1'));
  await tab.go(show);
  await tab.until((now) => now.names.includes('Old show') && now.names.includes('Old notes.txt'));
  await more.mouse(await tab.at('Old show'));
  await more.mouse(await tab.at('Old notes.txt'), { modifiers: 2 });
  const menu = await more.menuOf(await tab.at('Old notes.txt'));
  await more.pick('Delete Permanently');
  const asked = await tab.until((now) => /^Permanently delete 2 items /.test(now.question), 5000);
  checks.add(
    'Delete Permanently is in the menu, and asks first',
    menu.at(-1) === 'Delete Permanently' && !!asked && fs.existsSync(folder),
    { menu, now: await tab.look() }
  );
  if (!asked) return;
  await tab.press('#CONFIRM_TOAST_CONFIRM');
  const over = await U.poll(() => !fs.existsSync(folder) && !fs.existsSync(file), 10000);
  await tab.until((now) => !now.names.includes('Old show'));
  checks.add(
    'what was chosen is gone, and nothing else',
    !!over && fs.existsSync(path.join(show, 'Act 1', 'Überture ✓.wav')),
    await tab.look()
  );
}

/** Every cell as high as its row needs, and none of them over another. */
const GRID = `(() => {
  const boxes = [...document.querySelectorAll('.files-item')].map((item) => {
    const label = item.querySelector('.files-label');
    const { top, bottom, left, right } = item.getBoundingClientRect();
    const free = bottom - label.getBoundingClientRect().bottom;
    const lines = Math.round(
      label.getBoundingClientRect().height / parseFloat(getComputedStyle(label).lineHeight)
    );
    return { name: label.textContent, top, bottom, left, right, free, lines };
  });
  const rows = Map.groupBy(boxes, (box) => box.top);
  return {
    count: boxes.length,
    over: boxes.filter((one) => one.free < 0 || boxes.some((other) => other !== one &&
      one.left < other.right && other.left < one.right &&
      one.top < other.bottom && other.top < one.bottom)).map((box) => box.name),
    // What the longest name of each row leaves free under it.
    gaps: [...rows.values()].map((row) => Math.round(Math.min(...row.map((box) => box.free)))),
    lines: [...new Set(boxes.map((box) => box.lines))].sort(),
  };
})()`;

async function checkGrid(tab, checks, show) {
  const folder = path.join(show, 'Names');
  fs.mkdirSync(folder);
  for (let i = 0; i < 40; i += 1) {
    const long = i % 13 === 0 ? ' of the second night of the technical rehearsal' : '';
    fs.writeFileSync(path.join(folder, `Cue ${i}${long}.wav`), '');
  }
  await tab.go(folder);
  await tab.press('.files [data-look="grid"]');
  const seen = await U.poll(
    async () => {
      const now = await tab.page.evaluate(GRID);
      return now.count > 10 && now.lines.length > 1 ? now : null;
    },
    5000,
    100
  );
  checks.add(
    'in the grid a row is as high as its longest name, without a gap under it',
    !!seen && !seen.over.length && seen.gaps.every((gap) => gap >= 0 && gap <= 10),
    seen ?? (await tab.page.evaluate(GRID))
  );
  await tab.press('.files [data-look="list"]');
  await tab.go(show);
}

module.exports = { checkStars, checkForever, checkGrid };
