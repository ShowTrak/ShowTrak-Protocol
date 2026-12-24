// scripts/trim-packaged-modules.js, run from an app's forge.config.ts
// (packageAfterPrune): it deletes what can never run from the staged app's
// node_modules, the type-only packages and sqlite3's build inputs, about 6 MB
// of each ShowTrak Server and ShowTrak Timers install.
//
// What matters: it removes only those, never a file the app could load, and
// leaves sqlite3 alone unless its compiled addon is there (the build inputs are
// what the addon is compiled from on ARM64 Linux).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { trimPackagedModules, isTypeOnlyPackage } = require('../../scripts/trim-packaged-modules');

/** A staged app in a temp folder: { 'relative/path': content }. */
function makeTree(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-protocol-trim-modules-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(root, ...file.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

/** Every file left under `root`, as sorted forward-slash paths. */
function listFiles(root, relative = '') {
  const found = [];
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...listFiles(root, child));
    else found.push(child);
  }
  return found.sort();
}

const TYPES_NODE = {
  'node_modules/@types/node/package.json': '{"name":"@types/node","types":"index.d.ts"}',
  'node_modules/@types/node/index.d.ts': 'declare const a: number;',
  'node_modules/@types/node/ts5.6/index.d.ts': 'declare const b: number;',
  'node_modules/@types/node/LICENSE': 'MIT',
  'node_modules/@types/node/README.md': '# Installation',
};
const SQLITE3 = {
  'node_modules/sqlite3/package.json': '{"name":"sqlite3","main":"./lib/sqlite3"}',
  'node_modules/sqlite3/binding.gyp': '{}',
  'node_modules/sqlite3/lib/sqlite3.js': 'module.exports = {};',
  'node_modules/sqlite3/lib/sqlite3-binding.js': 'module.exports = {};',
  'node_modules/sqlite3/deps/sqlite-autoconf-3520000.tar.gz': 'x'.repeat(4000),
  'node_modules/sqlite3/deps/common-sqlite.gypi': '{}',
  'node_modules/sqlite3/src/database.cc': '// c++',
  'node_modules/sqlite3/src/database.h': '// c++',
  'node_modules/sqlite3/build/Release/node_sqlite3.node': 'addon',
};

test('removes the type-only packages and sqlite3’s build inputs, and nothing else', (t) => {
  const kept = {
    'package.json': '{}',
    'dist/main.bundle.js': '// app',
    'node_modules/.package-lock.json': '{}',
    'node_modules/express/package.json': '{"name":"express"}',
    'node_modules/express/index.js': 'module.exports = {};',
    'node_modules/express/index.d.ts': 'export {};',
    'node_modules/@socket.io/component-emitter/lib/cjs/index.js': 'module.exports = {};',
    'node_modules/@socket.io/component-emitter/lib/cjs/index.d.ts': 'export {};',
    'node_modules/sqlite3/package.json': SQLITE3['node_modules/sqlite3/package.json'],
    'node_modules/sqlite3/binding.gyp': '{}',
    'node_modules/sqlite3/lib/sqlite3.js': 'module.exports = {};',
    'node_modules/sqlite3/lib/sqlite3-binding.js': 'module.exports = {};',
    'node_modules/sqlite3/build/Release/node_sqlite3.node': 'addon',
  };
  const root = makeTree(t, {
    ...kept,
    ...TYPES_NODE,
    ...SQLITE3,
    'node_modules/@types/ws/package.json': '{"name":"@types/ws"}',
    'node_modules/@types/ws/index.d.mts': 'export {};',
    'node_modules/@types/ws/index.d.cts': 'export {};',
    'node_modules/undici-types/package.json': '{"name":"undici-types"}',
    'node_modules/undici-types/index.d.ts': 'export {};',
    'node_modules/undici-types/LICENSE': 'MIT',
  });

  const { removed, bytes } = trimPackagedModules(root);
  assert.deepEqual(removed.sort(), [
    'node_modules/@types/node',
    'node_modules/@types/ws',
    'node_modules/sqlite3/deps',
    'node_modules/sqlite3/src',
    'node_modules/undici-types',
  ]);
  assert.deepEqual(listFiles(root), Object.keys(kept).sort());
  // The emptied scope folder goes too.
  assert.equal(fs.existsSync(path.join(root, 'node_modules', '@types')), false);
  // The bytes are those of the files that went (the tarball is most of it).
  assert.ok(bytes > 4000 && bytes < 4400, String(bytes));
});

test('type-only packages nested inside another package go too', (t) => {
  const root = makeTree(t, {
    'node_modules/engine.io/package.json': '{"name":"engine.io"}',
    'node_modules/engine.io/build/engine.io.js': 'module.exports = {};',
    'node_modules/engine.io/node_modules/@types/node/package.json': '{}',
    'node_modules/engine.io/node_modules/@types/node/index.d.ts': 'export {};',
    'node_modules/engine.io/node_modules/undici-types/index.d.ts': 'export {};',
    'node_modules/@scope/pkg/index.js': 'module.exports = {};',
    'node_modules/@scope/pkg/node_modules/@types/cors/index.d.ts': 'export {};',
  });
  assert.deepEqual(trimPackagedModules(root).removed.sort(), [
    'node_modules/@scope/pkg/node_modules/@types/cors',
    'node_modules/engine.io/node_modules/@types/node',
    'node_modules/engine.io/node_modules/undici-types',
  ]);
  assert.deepEqual(listFiles(root), [
    'node_modules/@scope/pkg/index.js',
    'node_modules/engine.io/build/engine.io.js',
    'node_modules/engine.io/package.json',
  ]);
});

test('a package under @types with anything Node could load is left alone', (t) => {
  const packages = {
    script: { 'index.d.ts': 'export {};', 'index.js': 'module.exports = {};' },
    module: { 'index.d.ts': 'export {};', 'lib/index.mjs': 'export {};' },
    addon: { 'index.d.ts': 'export {};', 'build/thing.node': 'addon' },
    data: { 'index.d.ts': 'export {};', 'tables.json': '{}' },
    source: { 'index.d.ts': 'export {};', 'index.ts': 'export {};' },
    nested: { 'index.d.ts': 'export {};', 'node_modules/dep/index.js': 'module.exports = {};' },
    empty: { 'package.json': '{}', 'README.md': '# Nothing' },
  };
  const files = { ...TYPES_NODE };
  for (const [name, contents] of Object.entries(packages)) {
    for (const [file, content] of Object.entries(contents)) {
      files[`node_modules/@types/${name}/${file}`] = content;
    }
  }
  const root = makeTree(t, files);
  assert.deepEqual(trimPackagedModules(root).removed, ['node_modules/@types/node']);
  for (const [name, contents] of Object.entries(packages)) {
    for (const file of Object.keys(contents)) {
      assert.ok(fs.existsSync(path.join(root, 'node_modules', '@types', name, file)), name);
    }
    assert.equal(isTypeOnlyPackage(path.join(root, 'node_modules', '@types', name)), false, name);
  }
});

test('undici-types with anything Node could load is left alone', (t) => {
  const root = makeTree(t, {
    'node_modules/undici-types/index.d.ts': 'export {};',
    'node_modules/undici-types/index.js': 'module.exports = {};',
  });
  assert.deepEqual(trimPackagedModules(root), { removed: [], bytes: 0 });
});

test('only @types and undici-types are judged: other declaration-only packages stay', (t) => {
  const root = makeTree(t, {
    'node_modules/type-fest/package.json': '{"name":"type-fest"}',
    'node_modules/type-fest/index.d.ts': 'export {};',
    'node_modules/@scope/types/index.d.ts': 'export {};',
  });
  assert.deepEqual(trimPackagedModules(root), { removed: [], bytes: 0 });
  assert.equal(listFiles(root).length, 3);
});

test('sqlite3 keeps its build inputs when the addon is not there', (t) => {
  // Not yet rebuilt, or a layout this does not know: the sources may be needed.
  const unbuilt = Object.fromEntries(
    Object.entries(SQLITE3).filter(([file]) => !file.endsWith('.node'))
  );
  const root = makeTree(t, unbuilt);
  assert.deepEqual(trimPackagedModules(root), { removed: [], bytes: 0 });
  assert.deepEqual(listFiles(root), Object.keys(unbuilt).sort());
});

test('sqlite3 with the addon and no build inputs is left as it is', (t) => {
  const root = makeTree(t, {
    'node_modules/sqlite3/lib/sqlite3.js': 'module.exports = {};',
    'node_modules/sqlite3/build/Release/node_sqlite3.node': 'addon',
  });
  assert.deepEqual(trimPackagedModules(root), { removed: [], bytes: 0 });
  assert.equal(listFiles(root).length, 2);
});

test('an app with no node_modules, or none of these packages, is left alone', (t) => {
  const bare = makeTree(t, { 'dist/boot.js': '// app', 'package.json': '{}' });
  assert.deepEqual(trimPackagedModules(bare), { removed: [], bytes: 0 });
  const plain = makeTree(t, { 'node_modules/express/index.js': 'module.exports = {};' });
  assert.deepEqual(trimPackagedModules(plain), { removed: [], bytes: 0 });
  assert.deepEqual(listFiles(plain), ['node_modules/express/index.js']);
});

test('running it twice removes nothing more', (t) => {
  const root = makeTree(t, { ...TYPES_NODE, ...SQLITE3 });
  assert.equal(trimPackagedModules(root).removed.length, 3);
  assert.deepEqual(trimPackagedModules(root), { removed: [], bytes: 0 });
});

test('a link is never followed out of the app', (t) => {
  const outside = makeTree(t, { 'node/index.d.ts': 'export {};' });
  const root = makeTree(t, { 'node_modules/express/index.js': 'module.exports = {};' });
  fs.mkdirSync(path.join(root, 'node_modules', '@types'));
  try {
    fs.symlinkSync(
      path.join(outside, 'node'),
      path.join(root, 'node_modules', '@types', 'node'),
      'junction'
    );
  } catch {
    t.skip('this machine cannot create links');
    return;
  }
  assert.deepEqual(trimPackagedModules(root), { removed: [], bytes: 0 });
  assert.ok(fs.existsSync(path.join(outside, 'node', 'index.d.ts')));
});

test('a type-only package is declarations, with at most its package.json, licence and readme', (t) => {
  const root = makeTree(t, {
    'types/package.json': '{}',
    'types/index.d.ts': 'export {};',
    'types/LICENSE': 'MIT',
    'types/license.txt': 'MIT',
    'types/README.md': '# Types',
    'types/sub/more.d.mts': 'export {};',
    'docs/README.md': '# Nothing else',
    'docs/package.json': '{}',
    'changelog/index.d.ts': 'export {};',
    'changelog/CHANGELOG.md': '# Changes',
  });
  assert.equal(isTypeOnlyPackage(path.join(root, 'types')), true);
  // No declarations at all: not a types package.
  assert.equal(isTypeOnlyPackage(path.join(root, 'docs')), false);
  // Any other file and it is left: only what is known to be inert goes.
  assert.equal(isTypeOnlyPackage(path.join(root, 'changelog')), false);
});
