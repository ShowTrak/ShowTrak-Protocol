// The artwork of a beta build: which icon an app is packaged with, and the
// pictures that change with it (the splash screen's and the About window's).
//
// A build is a beta when its version has a pre-release part (3.39.0-beta01).
// Nothing has to be switched on or put back for a release: the version number
// is all there is to it.
//
// An app keeps its beta artwork in src/beta/, laid out as src/ is. In a beta
// build each file there takes the place of the one of the same name:
//
//   src/beta/images/icon.ico    instead of   src/images/icon.ico
//   src/beta/UI/img/icon.png    instead of   src/UI/img/icon.png
//
// The app itself needs no code for it, and a full release ships none of it. The
// files are made by scripts/make-app-icons.py.
const fs = require('node:fs');
const path = require('node:path');

const BETA_DIR = 'beta';

/** Whether `version` is that of a pre-release ("3.39.0-beta01"). */
function isBetaVersion(version) {
  return /^\d+\.\d+\.\d+-/.test(String(version));
}

/** @param {string} root the app's folder, with its package.json */
function appVersion(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
}

/**
 * The file this build uses for an image under src/, from the app's folder with
 * '/' between the parts: the beta one if this is a beta build and there is one.
 * @param {string} root
 * @param {string} relative relative to src/, such as 'images/icon.ico'
 */
function artFile(root, relative) {
  const beta = `src/${BETA_DIR}/${relative}`;
  return isBetaVersion(appVersion(root)) && fs.existsSync(path.join(root, beta))
    ? beta
    : `src/${relative}`;
}

/**
 * What forge.config.ts needs to know about the app icon.
 * @param {string} root
 * @param {string} repository the app's repository, such as 'ShowTrak/ShowTrakServer'
 */
function appIcon(root, repository) {
  const ico = artFile(root, 'images/icon.ico');
  return {
    /** Without extension: the packager adds .icns on macOS and .ico on Windows. */
    base: `./${ico.replace(/\.ico$/, '')}`,
    /** The icon of the Windows installer. */
    ico: `./${ico}`,
    /** The icon of the Linux packages. */
    png: `./${artFile(root, 'images/icon.png')}`,
    /**
     * Where Windows downloads the icon for its list of installed apps when the
     * app is installed: the file as it is at this version's tag, which exists
     * once the release is published.
     */
    url: `https://raw.githubusercontent.com/${repository}/v${appVersion(root)}/${ico}`,
  };
}

/**
 * In a beta build, put the artwork in src/beta/ over what was copied into dist/.
 * A file that replaces nothing is a mistake in its name, and fails the build.
 * @param {string} root
 * @returns {number} how many files were replaced
 */
function applyBetaArt(root) {
  const from = path.join(root, 'src', BETA_DIR);
  if (!fs.existsSync(from) || !isBetaVersion(appVersion(root))) return 0;
  let replaced = 0;
  for (const entry of fs.readdirSync(from, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name === '.DS_Store') continue;
    const source = path.join(entry.parentPath, entry.name);
    const relative = path.relative(from, source);
    const destination = path.join(root, 'dist', relative);
    if (!fs.existsSync(destination)) {
      throw new Error(
        `[beta-art] src/${BETA_DIR}/${relative.split(path.sep).join('/')} replaces nothing in dist/`
      );
    }
    fs.copyFileSync(source, destination);
    replaced += 1;
  }
  return replaced;
}

module.exports = { isBetaVersion, artFile, appIcon, applyBetaArt };
