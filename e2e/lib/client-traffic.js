'use strict';
// The Network tab of ShowTrak Client: that its figures have Remote Desktop and the files
// that were sent in them. Remote Desktop's pictures leave by a process of its own.
const U = require('./util');
const { rendererEval } = require('./cdp');
const { clientSent } = require('./remote-desktop-viewer');

const MB = 1024 * 1024;

/** With a session live, the client's window open, and `megabytes` of files sent before. */
async function checkTraffic({ checks, stack, screen }, megabytes) {
  const read = async () => {
    const [error, usage] = await rendererEval(stack.clientDevtools, 'window.API.GetNetworkUsage()');
    if (error) throw new Error(error);
    return {
      ...usage,
      Wire: process.platform === 'linux' ? clientSent(stack, { all: true }) : null,
    };
  };
  screen.busy(true);
  await U.sleep(1500);
  const before = await read();
  await U.sleep(3000);
  const after = await read();
  screen.busy(false);
  checks.add(
    'the files sent to the client are in its own count of what it received',
    before.Received > megabytes * MB,
    before
  );
  const counted = after.Sent - before.Sent;
  if (after.Wire === null) {
    checks.add('and so are the pictures it sends', counted > 0.1 * MB, { counted });
    return;
  }
  // Up to a second behind at either end.
  const wire = after.Wire - before.Wire;
  checks.add(
    'and the pictures it sends are in what it sent, as much as left the machine',
    wire > 0.1 * MB && counted > wire * 0.6 && counted < wire * 1.4,
    { counted, wire }
  );
}

module.exports = { checkTraffic };
