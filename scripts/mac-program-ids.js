// Gives the macOS programs of a packaged app IDs of their own.
//
// Every Mach-O program carries a UUID, made when it is linked. Electron's is linked
// once, by Electron, so all apps on one Electron version share it. macOS keeps its
// Local Network rules by that UUID: when one such app is refused, or was never
// answered, the others can lose the network as well, while System Settings shows them
// as allowed. A ShowTrak Server then announces itself to nobody and finds no device,
// and a Client finds no server. (Apple's TN3179 asks for a UUID per program.)
//
// Called from each app's forge.config.ts (packageAfterExtract), i.e. on the freshly
// extracted Electron, before macOS signing: a program changed after it doesn't start.
//
//   const { setMacProgramIds } = require('./shared/scripts/mac-program-ids');
//
// The IDs follow from the app's name and version, so that a build can be repeated.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MACH_O_64 = 0xfeedfacf;
const HEADER_BYTES = 32;
const LC_UUID = 0x1b;

/** Where the UUID is in a 64-bit Mach-O program, or -1 if that is not what it is. */
function uuidOffset(program) {
  if (program.length < HEADER_BYTES || program.readUInt32LE(0) !== MACH_O_64) return -1;
  let offset = HEADER_BYTES;
  for (let left = program.readUInt32LE(16); left > 0; left -= 1) {
    if (offset + 8 > program.length) return -1;
    if (program.readUInt32LE(offset) === LC_UUID) return offset + 8;
    offset += program.readUInt32LE(offset + 4);
  }
  return -1;
}

function newUuid(seed, old) {
  const uuid = crypto.createHash('sha256').update(seed).update('\0').update(old).digest();
  uuid[6] = (uuid[6] & 0x0f) | 0x80; // version 8: made in a way of one's own
  uuid[8] = (uuid[8] & 0x3f) | 0x80;
  return uuid.subarray(0, 16);
}

/** The programs of an app and of the helper apps in it. */
function programsOf(app) {
  const contents = path.join(app, 'Contents');
  const frameworks = path.join(contents, 'Frameworks');
  const helpers = fs.existsSync(frameworks)
    ? fs.readdirSync(frameworks).filter((name) => name.endsWith('.app'))
    : [];
  return [contents, ...helpers.map((name) => path.join(frameworks, name, 'Contents'))]
    .map((folder) => path.join(folder, 'MacOS'))
    .filter((folder) => fs.existsSync(folder))
    .flatMap((folder) => fs.readdirSync(folder).map((name) => path.join(folder, name)));
}

/**
 * Every app under `buildPath`. `seed` is what tells this app from others: its name and
 * version. Returns how many programs got an ID: 0 where the build is not for macOS.
 */
function setMacProgramIds(buildPath, seed) {
  let changed = 0;
  for (const name of fs.readdirSync(buildPath)) {
    if (!name.endsWith('.app')) continue;
    for (const file of programsOf(path.join(buildPath, name))) {
      const program = fs.readFileSync(file);
      const at = uuidOffset(program);
      if (at < 0) throw new Error(`${file} has no program ID to replace.`);
      newUuid(`${seed}\0${path.basename(file)}`, program.subarray(at, at + 16)).copy(program, at);
      fs.writeFileSync(file, program);
      changed += 1;
    }
  }
  return changed;
}

module.exports = { setMacProgramIds, uuidOffset };
