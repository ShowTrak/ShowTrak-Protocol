'use strict';
// A display of its own for the Client (Linux). The Server's window is on the
// display the run was started on; on the same one it would lie over what the
// Client is showing, and a mouse that is moved on the Client would move over the
// Server.
//
// Two kinds, whichever the machine has:
//
//   Xorg with its dummy driver   two monitors of different sizes, the second one
//                                lower than the first, as on a real desk
//   Xvfb                         one monitor
//
// Both run as this account, draw into memory and never touch a real screen.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const U = require('./util');

const XORG = '/usr/lib/xorg/Xorg';
const DUMMY_DRIVER = '/usr/lib/xorg/modules/drivers/dummy_drv.so';
const FIRST = { width: 1920, height: 1080 };
const SECOND = { width: 1280, height: 720, x: 1920, y: 200 };

// No input devices of its own: everything that arrives was put there by a program.
const XORG_CONFIG = `Section "ServerFlags"
  Option "AutoAddDevices" "false"
  Option "AutoEnableDevices" "false"
  Option "DontVTSwitch" "true"
EndSection
Section "Device"
  Identifier "Dummy"
  Driver "dummy"
  VideoRam 65536
EndSection
Section "Monitor"
  Identifier "Monitor"
  HorizSync 1-2000
  VertRefresh 1-200
EndSection
Section "Screen"
  Identifier "Screen"
  Device "Dummy"
  Monitor "Monitor"
  DefaultDepth 24
  SubSection "Display"
    Depth 24
    Virtual ${SECOND.x + SECOND.width} ${FIRST.height}
  EndSubSection
EndSection
`;

const has = (command) => spawnSync('sh', ['-c', `command -v ${command}`]).status === 0;

// An X server picks a free number itself and writes it to the descriptor named.
async function launch(command, args, dir, name) {
  const log = fs.openSync(path.join(dir, `${name}.log`), 'a');
  const proc = spawn(command, ['-displayfd', '3', '-nolisten', 'tcp', '-noreset', ...args], {
    cwd: dir,
    stdio: ['ignore', log, log, 'pipe'],
  });
  fs.closeSync(log);
  let number = '';
  let gone = false;
  proc.stdio[3].on('data', (chunk) => {
    number += chunk;
  });
  proc.on('error', () => {
    gone = true;
  });
  proc.on('exit', () => {
    gone = true;
  });
  await U.poll(() => gone || number.includes('\n'), 10000, 50);
  if (gone || !number.includes('\n')) {
    proc.kill('SIGKILL');
    return null;
  }
  return {
    name: `:${number.trim()}`,
    // Asked to, and not killed: it takes its lock and socket in /tmp with it.
    async stop() {
      if (gone) return;
      proc.kill('SIGTERM');
      if (!(await U.poll(() => gone, 3000, 50))) proc.kill('SIGKILL');
    },
  };
}

async function startXorg(dir) {
  if (!fs.existsSync(XORG) || !fs.existsSync(DUMMY_DRIVER) || !has('xrandr')) return null;
  const config = path.join(dir, 'xorg.conf');
  fs.writeFileSync(config, XORG_CONFIG);
  const display = await launch(
    XORG,
    ['-config', config, '-logfile', path.join(dir, 'xorg.log'), '-novtswitch', '-sharevts'],
    dir,
    'xorg-output'
  );
  if (!display) return null;
  const size = (monitor) => `${monitor.width}x${monitor.height}`;
  const arranged = [
    ['--output', 'DUMMY0', '--mode', size(FIRST), '--pos', '0x0', '--primary'],
    ['--addmode', 'DUMMY1', size(SECOND)],
    ['--output', 'DUMMY1', '--mode', size(SECOND), '--pos', `${SECOND.x}x${SECOND.y}`],
    // Asked once more: until somebody does, programs are told of the first only.
    ['--query'],
  ].every((args) => spawnSync('xrandr', ['-display', display.name, ...args]).status === 0);
  if (arranged) return { ...display, monitors: 2 };
  await display.stop();
  return null;
}

async function startXvfb(dir) {
  if (!has('Xvfb')) return null;
  const display = await launch('Xvfb', ['-screen', '0', '1920x1080x24'], dir, 'xvfb');
  return display && { ...display, monitors: 1 };
}

/**
 * Start one, or answer null where that cannot be done (not Linux, or neither
 * program is installed). Its files go into `dir`.
 */
async function startDisplay(dir) {
  if (process.platform !== 'linux') return null;
  fs.mkdirSync(dir, { recursive: true });
  return (await startXorg(dir)) || (await startXvfb(dir));
}

module.exports = { startDisplay };
