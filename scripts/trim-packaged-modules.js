// Removes files from a packaged app's node_modules that can never run there.
//
// Called from an app's forge.config.ts (packageAfterPrune), on the staged app:
// after its dependencies were pruned to the production ones and its native
// modules rebuilt, before the asar is made.
//
//   const { trimPackagedModules } = require('./shared/scripts/trim-packaged-modules');
//
// What goes:
//
// - Type-only packages: every package in an @types scope, and undici-types
//   (which @types/node depends on). They hold declarations for the TypeScript
//   compiler and nothing Node can load, but some packages (engine.io and mqtt
//   among them) list theirs under `dependencies`, so the production prune keeps
//   them: about 2.7 MB in ShowTrak Server and in ShowTrak Timers. A package only
//   goes when every file in it is a declaration, a package.json, a licence or a
//   readme (as text: a `README.js` is something Node could load).
//
// - sqlite3's build inputs: deps/ (the SQLite source, a tarball of about 3 MB)
//   and src/ (the addon's C++). node-gyp compiles the addon from them; the app
//   loads only lib/ and build/Release/node_sqlite3.node. They go only when that
//   addon is there.
//
// Nothing is reached through a link: a node_modules folder, a package or a
// folder to remove that is a link to somewhere else is left alone, so that the
// trim can only ever delete files of the staged app itself.
//
// This must not run before the rebuild: on ARM64 Linux the apps compile sqlite3
// from exactly those files (rebuildConfig in their forge.config.ts), which is
// why they cannot simply be left out of the copy with the packager's `ignore`.
const fs = require('node:fs');
const path = require('node:path');

const DECLARATION = /\.d\.[cm]?ts$/;
const DOCUMENT = /^(licen[sc]e|readme)(\.(md|markdown|txt))?$/i;

/** Whether a package holds only type declarations: nothing Node could load or read. */
function isTypeOnlyPackage(dir) {
  let declarations = 0;
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        // A package nested inside it could be anything.
        if (entry.name === 'node_modules') return false;
        pending.push(path.join(current, entry.name));
      } else if (!entry.isFile()) {
        return false;
      } else if (DECLARATION.test(entry.name)) {
        declarations += 1;
      } else if (entry.name !== 'package.json' && !DOCUMENT.test(entry.name)) {
        return false;
      }
    }
  }
  return declarations > 0;
}

/** Whether `target` is a folder of the app's own: there, and not a link to one elsewhere. */
function isOwnDirectory(target) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  return stat !== undefined && stat.isDirectory();
}

function subdirectories(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

/** Every package under a node_modules folder, those nested inside others included. */
function listPackages(nodeModules, found = []) {
  if (!isOwnDirectory(nodeModules)) return found;
  for (const name of subdirectories(nodeModules)) {
    if (name.startsWith('.')) continue;
    const dir = path.join(nodeModules, name);
    const packages = name.startsWith('@')
      ? subdirectories(dir).map((child) => ({
          name: `${name}/${child}`,
          dir: path.join(dir, child),
        }))
      : [{ name, dir }];
    for (const entry of packages) {
      found.push(entry);
      listPackages(path.join(entry.dir, 'node_modules'), found);
    }
  }
  return found;
}

function sizeOf(target) {
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory()) return stat.size;
  let bytes = 0;
  for (const name of fs.readdirSync(target)) bytes += sizeOf(path.join(target, name));
  return bytes;
}

/**
 * Trim the staged app at `buildPath`. Returns what was removed (paths relative
 * to buildPath, with forward slashes) and how many bytes that freed.
 */
function trimPackagedModules(buildPath) {
  const removed = [];
  let bytes = 0;
  const remove = (target) => {
    if (!isOwnDirectory(target)) return;
    bytes += sizeOf(target);
    fs.rmSync(target, { recursive: true, force: true });
    removed.push(path.relative(buildPath, target).split(path.sep).join('/'));
  };

  for (const { name, dir } of listPackages(path.join(buildPath, 'node_modules'))) {
    if (!fs.existsSync(dir)) continue;
    if (name.startsWith('@types/') || name === 'undici-types') {
      if (!isTypeOnlyPackage(dir)) continue;
      remove(dir);
      // The scope folder too, once its last package has gone.
      const scope = path.dirname(dir);
      if (name.startsWith('@types/') && fs.readdirSync(scope).length === 0) fs.rmdirSync(scope);
    } else if (name === 'sqlite3') {
      if (!fs.existsSync(path.join(dir, 'build', 'Release', 'node_sqlite3.node'))) continue;
      remove(path.join(dir, 'deps'));
      remove(path.join(dir, 'src'));
    }
  }
  return { removed, bytes };
}

module.exports = { trimPackagedModules, isTypeOnlyPackage };
