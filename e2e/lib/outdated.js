'use strict';
// A client older than the server supports, for interop.js (docs/client-support.md).
// The server does nothing with it except update it:
//
//   - its tile is amber and says so, and its window offers the two ways to update;
//   - nothing it reports is kept, and it is sent no scripts and no commands;
//   - asked to check for updates it still hears that, and its answer comes back;
//   - once a newer client has taken its place (`--update-to`), with everything the
//     old one kept, it is an ordinary client again without anybody touching it.
const path = require('node:path');
const U = require('./util');
const A = require('./apps');
const { rendererEval } = require('./cdp');
const { waitClientOnline, CLIENT_SLUG } = require('./stack');

/** The oldest client this server supports, or null for a server from before the rule. */
function minimumClientVersion(serverDir) {
  const published = U.readJson(path.join(serverDir, 'update-requirements.json'));
  return (published && published.minimumClientVersion) || null;
}

const OPEN_WINDOW = (uuid) =>
  `document.querySelector('.SHOWTRAK_PC[data-uuid=${JSON.stringify(uuid)}]')
     .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`;

// What the open client window shows: the panel of an outdated client, and whether
// any of the ordinary tabs can be seen.
const READ_WINDOW = `(() => {
  const panel = document.querySelector('#CLIENT_INFO_OUTDATED');
  const nav = document.querySelector('#CLIENT_INFO_NAV');
  return {
    text: panel && panel.offsetParent ? panel.innerText.replace(/\\s+/g, ' ') : null,
    buttons: panel ? [...panel.querySelectorAll('button')].map((b) => b.innerText.trim()) : [],
    tabs: !!(nav && nav.offsetParent),
  };
})()`;

async function checkLook({ stack, checks, devtools, minimum }) {
  const uuid = JSON.stringify(stack.uuid);
  const tile = await U.poll(
    () =>
      rendererEval(
        devtools,
        `(() => {
          const tile = document.querySelector('.SHOWTRAK_PC[data-uuid=${uuid}]');
          return tile && tile.classList.contains('DEGRADED')
            ? { classes: tile.className, text: tile.innerText.replace(/\\s+/g, ' ') }
            : null;
        })()`
      ),
    20000,
    250
  );
  checks.add(
    'its tile is amber and says it is outdated',
    !!tile && /outdated client/i.test(tile.text),
    tile || 'no amber tile'
  );
  await rendererEval(devtools, OPEN_WINDOW(stack.uuid));
  const shown = await U.poll(async () => {
    const now = await rendererEval(devtools, READ_WINDOW);
    return now.text ? now : null;
  }, 10000);
  const needs = minimum.split('.').slice(0, 2).join('.');
  checks.add(
    'its window says which version it needs, and nothing else',
    !!shown &&
      shown.text.includes(stack.client.version) &&
      shown.text.includes(`${needs} or newer`) &&
      !shown.tabs,
    shown || 'the window did not open'
  );
  checks.add(
    'and offers both ways to update it',
    !!shown &&
      shown.buttons.includes('Check for Updates') &&
      shown.buttons.includes('Open Update Manager'),
    shown && shown.buttons
  );
}

async function checkOutdated({ stack, checks, devtools, result, command, minimum, updateTo }) {
  const uuid = JSON.stringify(stack.uuid);
  const view = () => rendererEval(devtools, `window.API.GetClient(${uuid})`);
  const outdated = await U.poll(async () => {
    const now = await view();
    return now && now.Online && now.Outdated ? now : null;
  }, 20000);
  checks.add(
    `a client older than ${minimum} is online and outdated`,
    !!outdated && outdated.Degraded === true,
    outdated || (await view())
  );

  await checkLook({ stack, checks, devtools, minimum });

  // Long enough for an old client to have reported all it has.
  await U.sleep(6000);
  const later = await view();
  checks.add(
    'nothing it reports is kept',
    !!later && !(later.NetworkInterfaces || []).length && !later.StorageStatus?.SampledAt,
    later && { NetworkInterfaces: later.NetworkInterfaces, StorageStatus: later.StorageStatus }
  );

  const before = A.logMarks(stack.clientSandbox.dir);
  const ack = await command('script.client', {
    slug: CLIENT_SLUG,
    scriptSlug: 'Console_Check',
  });
  await U.sleep(2000);
  const heard = A.logsSince(stack.clientSandbox.dir, before);
  result.outdatedScript = { ack, heard };
  checks.add('a script is not sent to it', !heard.some((line) => /script/i.test(line)), heard);

  const marks = A.logMarks(stack.clientSandbox.dir);
  await rendererEval(devtools, `window.API.CheckForUpdatesOnClient(${uuid})`, 30000);
  const answered = await U.poll(
    () =>
      A.logsSince(stack.clientSandbox.dir, marks).some((line) =>
        /UpdateSoftware callback executed/.test(line)
      ),
    30000,
    500
  );
  checks.add(
    'asked to check for updates, it does',
    !!answered,
    A.logsSince(stack.clientSandbox.dir, marks)
  );

  if (!updateTo) {
    checks.skip('it is an ordinary client once it is updated', 'no --update-to');
    return;
  }
  await stack.replaceClient(updateTo);
  result.updatedTo = stack.client.version;
  const updated = await U.poll(async () => {
    await waitClientOnline(stack, 1000);
    const now = await view();
    return now && now.Online && now.Version === stack.client.version ? now : null;
  }, 90000);
  stack.steadySince = A.logMarks(stack.serverSandbox.dir);
  checks.add(
    `updated to ${stack.client.version}, it is not outdated any more`,
    !!updated && !updated.Outdated && !(updated.DegradedWarnings || []).length,
    updated || 'it did not come back'
  );
  const tabs = await U.poll(async () => {
    const now = await rendererEval(devtools, READ_WINDOW);
    return now.tabs && !now.text ? now : null;
  }, 10000);
  checks.add('and its open window has the tabs again', !!tabs, tabs || 'still the panel');
  await rendererEval(
    devtools,
    `(async () => { document.querySelector('#SHOWTRAK_CLIENT_INFO .btn-close, #SHOWTRAK_CLIENT_INFO [data-bs-dismiss="modal"]')?.click(); await new Promise((r) => setTimeout(r, 600)); })()`
  );
}

module.exports = { minimumClientVersion, checkOutdated };
