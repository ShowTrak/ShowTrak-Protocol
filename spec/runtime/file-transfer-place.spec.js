// src/runtime/file-transfer: putting what was received into a folder somebody picked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ClearAbandonedTransfers, FolderPlace } = require('../../dist/runtime/file-transfer');

let Number = 0;
function setup(t) {
  const Folder = fs.mkdtempSync(path.join(os.tmpdir(), 'st-put-'));
  const App = `ShowTrakPut${process.pid}x${(Number += 1)}`;
  t.after(() => {
    fs.rmSync(Folder, { recursive: true, force: true });
    for (const Base of [os.tmpdir(), '/var/tmp']) {
      fs.rmSync(path.join(Base, `${App} Files`), { recursive: true, force: true });
    }
  });
  return { Folder, App };
}

function fill(Base, Files) {
  for (const [Name, Text] of Object.entries(Files)) {
    fs.mkdirSync(path.dirname(path.join(Base, Name)), { recursive: true });
    fs.writeFileSync(path.join(Base, Name), Text);
  }
}

/** Everything below a folder, by its path with forward slashes. */
function contents(Folder) {
  const Found = {};
  for (const Entry of fs.readdirSync(Folder, { recursive: true, withFileTypes: true })) {
    if (!Entry.isFile()) continue;
    const Full = path.join(Entry.parentPath, Entry.name);
    Found[path.relative(Folder, Full).replaceAll('\\', '/')] = fs.readFileSync(Full, 'utf8');
  }
  return Found;
}

test('nothing is seen under its own name before all of it is there', async (t) => {
  const { Folder, App } = setup(t);
  const Place = FolderPlace(App, Folder, 'keep-both');
  const Part = await Place.Open();
  assert.equal(path.dirname(Part), Folder);
  fill(Part, { 'show.wav': 'new', 'Media/a.txt': 'a' });
  assert.deepEqual(fs.readdirSync(Folder), [path.basename(Part)]);

  assert.deepEqual(await Place.Keep(), []);
  assert.deepEqual(contents(Folder), { 'show.wav': 'new', 'Media/a.txt': 'a' });
  assert.deepEqual(Place.Placed.sort(), [
    path.join(Folder, 'Media'),
    path.join(Folder, 'show.wav'),
  ]);
  assert.equal(await ClearAbandonedTransfers(App), 0);
});

test('a folder that is not there is what is said to be missing', async (t) => {
  const { Folder, App } = setup(t);
  const Place = FolderPlace(App, path.join(Folder, 'gone'), 'keep-both');
  await assert.rejects(Place.Open(), /folder to save in does not exist/);
  await Place.Discard();
  assert.equal(await ClearAbandonedTransfers(App), 0);
});

test('keep both: what comes gets a number', async (t) => {
  const { Folder, App } = setup(t);
  fill(Folder, { 'show.wav': 'old', 'Media/a.txt': 'old' });
  const Place = FolderPlace(App, Folder, 'keep-both');
  fill(await Place.Open(), { 'show.wav': 'new', 'Media/a.txt': 'new' });
  await Place.Keep();
  assert.deepEqual(contents(Folder), {
    'show.wav': 'old',
    'show (2).wav': 'new',
    'Media/a.txt': 'old',
    'Media (2)/a.txt': 'new',
  });
});

test('replace: files are replaced and folders merged', async (t) => {
  const { Folder, App } = setup(t);
  fill(Folder, { 'show.wav': 'old', 'Media/a.txt': 'old', 'Media/Deep/kept.txt': 'kept' });
  const Place = FolderPlace(App, Folder, 'replace');
  fill(await Place.Open(), { 'show.wav': 'new', 'Media/a.txt': 'new', 'Media/Deep/b.txt': 'b' });
  assert.deepEqual(await Place.Keep(), []);
  assert.deepEqual(contents(Folder), {
    'show.wav': 'new',
    'Media/a.txt': 'new',
    'Media/Deep/kept.txt': 'kept',
    'Media/Deep/b.txt': 'b',
  });
});

test('a folder never replaces a file, nor the other way round', async (t) => {
  const { Folder, App } = setup(t);
  fill(Folder, { one: 'a file', 'two/in it': 'a folder' });
  const Place = FolderPlace(App, Folder, 'replace');
  fill(await Place.Open(), { 'one/x': 'x', two: 'y', three: 'z' });
  assert.deepEqual(await Place.Keep(), [
    { Path: 'one', Error: 'There is a file of that name' },
    { Path: 'two', Error: 'There is a folder of that name' },
  ]);
  assert.deepEqual(contents(Folder), { one: 'a file', 'two/in it': 'a folder', three: 'z' });
});

test('one that is stopped leaves nothing, and one that was cut off is cleared later', async (t) => {
  const { Folder, App } = setup(t);
  fill(Folder, { 'mine.txt': 'mine' });
  const Stopped = FolderPlace(App, Folder, 'keep-both');
  fill(await Stopped.Open(), { half: 'h' });
  await Stopped.Discard();
  assert.deepEqual(contents(Folder), { 'mine.txt': 'mine' });

  fill(await FolderPlace(App, Folder, 'keep-both').Open(), { half: 'h' });
  assert.equal(await ClearAbandonedTransfers(App), 1);
  assert.deepEqual(fs.readdirSync(Folder), ['mine.txt']);
});
