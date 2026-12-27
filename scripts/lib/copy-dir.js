// Recursive directory copy used by the asset build steps (copy-assets.js here,
// and ShowTrak Server's build-webui.js).
//
// TypeScript sources are NEVER shipped; esbuild owns the compiled renderer
// bundles, so any `.ts` file is skipped. Callers may additionally skip specific
// resolved directories/files.
//
// A stylesheet gets its squircle corners on the way (squircle-css.js); every
// other file is copied as it is.
const fs = require('node:fs');
const path = require('node:path');
const { squircleCss } = require('./squircle-css');

/**
 * @param {string} srcDir
 * @param {string} destDir
 * @param {{ skipDirs?: Set<string>, skipFiles?: Set<string> }} [options]
 */
function copyDir(srcDir, destDir, options = {}) {
  const { skipDirs, skipFiles } = options;
  if (!fs.existsSync(srcDir)) return;
  if (skipDirs && skipDirs.has(path.resolve(srcDir))) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const source = path.join(srcDir, entry.name);
    const destination = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDir(source, destination, options);
    } else if (entry.isFile()) {
      if (entry.name.endsWith('.ts')) continue;
      if (skipFiles && skipFiles.has(path.resolve(source))) continue;
      if (entry.name.endsWith('.css')) {
        fs.writeFileSync(destination, squircleCss(fs.readFileSync(source, 'utf8')));
      } else {
        fs.copyFileSync(source, destination);
      }
    }
  }
}

module.exports = { copyDir };
