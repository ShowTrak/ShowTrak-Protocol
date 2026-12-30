// scripts/mac-program-ids.js, run from each app's forge.config.ts (packageAfterExtract):
// gives the macOS programs of a packaged app IDs of their own.
//
// What matters: two apps never share an ID, a build can be repeated, nothing but the 16
// bytes of the ID changes, and a program it can't read stops the packaging.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { setMacProgramIds, uuidOffset } = require('../../scripts/mac-program-ids');

const ELECTRON_ID = Buffer.from('4c4c44ea55553144a18bfb95772bc9d4', 'hex');
const ID_AT = 32 + 24 + 8;

/** A Mach-O program with a load command before the UUID, and code after it. */
function program({ id = ELECTRON_ID } = {}) {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(id ? 2 : 1, 16);
  const other = Buffer.alloc(24, 7);
  other.writeUInt32LE(0x32, 0);
  other.writeUInt32LE(24, 4);
  const uuid = Buffer.alloc(8);
  uuid.writeUInt32LE(0x1b, 0);
  uuid.writeUInt32LE(24, 4);
  return Buffer.concat([header, other, ...(id ? [uuid, id] : []), Buffer.from('the code')]);
}

const MAIN = 'Electron.app/Contents/MacOS/Electron';
const HELPERS = ['Electron Helper', 'Electron Helper (GPU)'].map(
  (name) => `Electron.app/Contents/Frameworks/${name}.app/Contents/MacOS/${name}`
);
const FRAMEWORK =
  'Electron.app/Contents/Frameworks/Electron Framework.framework/Electron Framework';

function makeBuild(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-protocol-mac-ids-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(root, ...file.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return { root, read: (file) => fs.readFileSync(path.join(root, ...file.split('/'))) };
}

const electron = (t) =>
  makeBuild(t, Object.fromEntries([MAIN, ...HELPERS, FRAMEWORK].map((file) => [file, program()])));
const idsOf = (build) =>
  [MAIN, ...HELPERS].map((file) => {
    const bytes = build.read(file);
    return bytes.subarray(ID_AT, ID_AT + 16).toString('hex');
  });

test('every program of the app gets an ID of its own, and nothing else changes', (t) => {
  const build = electron(t);
  assert.equal(setMacProgramIds(build.root, 'ShowTrak Server 1.0.0'), 3);
  const ids = idsOf(build);
  assert.equal(new Set([...ids, ELECTRON_ID.toString('hex')]).size, 4);
  for (const file of [MAIN, ...HELPERS]) {
    const bytes = build.read(file);
    ELECTRON_ID.copy(bytes, ID_AT);
    assert.deepEqual(bytes, program(), `${file}: only the ID differs`);
  }
  assert.deepEqual(build.read(FRAMEWORK), program(), 'the framework is left alone');
});

test('two apps, and two versions of one, have different IDs; the same build has the same', (t) => {
  const ids = (seed) => {
    const build = electron(t);
    setMacProgramIds(build.root, seed);
    return idsOf(build);
  };
  const server = ids('ShowTrak Server 1.0.0');
  const others = [...ids('ShowTrak Client 1.0.0'), ...ids('ShowTrak Server 1.0.1')];
  assert.equal(new Set([...server, ...others]).size, 9);
  assert.deepEqual(ids('ShowTrak Server 1.0.0'), server);
});

test('the ID is a well-formed UUID', (t) => {
  const build = electron(t);
  setMacProgramIds(build.root, 'x');
  for (const id of idsOf(build)) assert.match(id, /^.{12}8.{3}[89ab].{15}$/);
});

test('a build for Windows or Linux is left alone', (t) => {
  const build = makeBuild(t, { 'electron.exe': 'MZ', 'locales/en-US.pak': 'x' });
  assert.equal(setMacProgramIds(build.root, 'x'), 0);
  assert.equal(build.read('electron.exe').toString(), 'MZ');
});

test('a program without an ID, or of another kind, stops the packaging', (t) => {
  for (const content of [program({ id: null }), Buffer.from('#!/bin/sh'), Buffer.alloc(0)]) {
    const build = makeBuild(t, { [MAIN]: content });
    assert.throws(() => setMacProgramIds(build.root, 'x'), /has no program ID/);
  }
});

test('a program cut short is refused, not read past its end', () => {
  assert.equal(uuidOffset(program().subarray(0, 40)), -1);
});
