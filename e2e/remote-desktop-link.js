'use strict';
// Remote Desktop over a slow and lossy line, with real apps: how long the first
// picture takes, how far the picture is behind, which quality Auto settles on, and
// whether the Client stays online meanwhile. Run by hand (Linux, sudo without a
// password: see lib/slow-link.js). The numbers are for reading; what has to hold on
// any machine is checked, and decides the exit code.
//
//   xvfb-run -a node remote-desktop-link.js --server <built dir> --client <built dir>
//       [--lines 1000/80/1,300/150/0] [--secs 20]
//
// A line is kbit/s, ms of delay and percent lost, each way.
const fs = require('node:fs');
const path = require('node:path');
const U = require('./lib/util');
const { startStack, waitClientOnline, logProblems } = require('./lib/stack');
const { rendererEval } = require('./lib/cdp');
const { createSlowLink } = require('./lib/slow-link');
const V = require('./lib/remote-desktop-viewer');

const opts = U.parseArgs(process.argv.slice(2), {
  server: null,
  client: null,
  lines: '1000/80/1,300/150/0',
  secs: 20,
});
if (!opts.server || !opts.client) {
  console.error('usage: node remote-desktop-link.js --server <dir> --client <dir> [--lines ...]');
  process.exit(2);
}
const TAB = '#CLIENT_INFO_REMOTE_DESKTOP_SECTION';
const lines = String(opts.lines)
  .split(',')
  .map((text) => {
    const [kbit, delay, loss = 0] = text.split('/').map(Number);
    return { name: `${kbit} kbit/s, ${delay} ms, ${loss} %`, kbit, delay, loss };
  });

const OPENING_MS = 1500;

const middle = (list) => list.slice().sort((a, b) => a - b)[Math.floor(list.length / 2)];

class LinkRun {
  constructor({ stack, checks, devtools }) {
    Object.assign(this, { stack, checks, devtools });
  }

  evaluate(expression) {
    return rendererEval(this.devtools, expression, 20000);
  }

  async online() {
    const uuid = JSON.stringify(this.stack.uuid);
    return this.evaluate(`window.API.GetClient(${uuid}).then((c) => !!c && c.Online)`);
  }

  /** Look every second for a while, and change the screen every fourth. */
  async watch(name, seconds) {
    const seen = { name, late: [], missed: 0, offline: 0, series: [] };
    const until = Date.now() + seconds * 1000;
    let round = 0;
    while (Date.now() < until) {
      const since = Date.now();
      if (round++ % 4 === 0) {
        this.screen.swap();
        const took = await this.viewer.untilShows(this.screen.monitors[0], 15000);
        if (took === null) seen.missed += 1;
        else seen.late.push(took);
      }
      if (!(await this.online())) seen.offline += 1;
      const { quality, figures } = await this.viewer.state();
      seen.series.push(`${quality.replace(/^Auto \((.*)\)$/, '$1')} ${figures}`);
      await U.sleep(Math.max(0, 1000 - (Date.now() - since)));
    }
    U.log(
      `  ${name}: a change is seen after ${middle(seen.late)} ms (longest ${Math.max(...seen.late)}, never ${seen.missed}), offline ${seen.offline} times`
    );
    for (const entry of seen.series) U.log(`    ${entry}`);
    return seen;
  }

  async openTab() {
    await this.evaluate(`(async () => {
      document
        .querySelector('.SHOWTRAK_PC[data-uuid=${JSON.stringify(this.stack.uuid)}]')
        .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((r) => setTimeout(r, ${OPENING_MS}));
      document.querySelector('#CLIENT_INFO_NAV [data-client-info-tab-target="remote-desktop"]').click();
    })()`);
  }

  /** The first session there is with this client: nothing is known of the line yet. */
  async first() {
    this.screen.busy(true);
    const since = Date.now();
    await this.openTab();
    this.viewer = await V.openViewer(this.devtools, { root: TAB });
    const live = await this.viewer.until((now) => now.live, 40000);
    // openTab waits that long for the window.
    return live ? Date.now() - since - OPENING_MS : null;
  }

  /** Another one, now that the server has seen the line. */
  async again() {
    await U.sleep(5000);
    this.screen.busy(false);
    await this.viewer.click('disconnect');
    await this.viewer.until((now) => !!now.overlay, 5000);
    await U.sleep(1000);
    const since = Date.now();
    await this.viewer.click('reconnect');
    const live = await this.viewer.until((now) => now.live, 40000);
    return live ? Date.now() - since : null;
  }

  async run(shape) {
    const { checks } = this;
    this.screen = await V.startScreen(this.stack);
    const firstBusy = await this.first();
    const firstCalm = await this.again();
    U.log(
      `  first picture: ${firstBusy} ms (a busy screen, unknown line), then ${firstCalm} ms (still)`
    );
    const calm = await this.watch('still screen', opts.secs);
    this.screen.busy(true);
    const busy = await this.watch('busy screen', opts.secs);
    this.screen.busy(false);
    const after = await this.watch('still again', opts.secs);
    const phases = [calm, busy, after];
    checks.add(`${shape.name}: a session opens and shows a picture`, !!firstBusy && !!firstCalm);
    checks.add(
      `${shape.name}: the client stays online throughout`,
      phases.every((phase) => phase.offline === 0)
    );
    checks.add(
      `${shape.name}: every change of the screen is seen, within 5 s`,
      phases.every((phase) => phase.missed === 0 && Math.max(...phase.late) < 5000),
      phases.map((phase) => phase.late)
    );
    this.screen.stop();
    return { ...shape, firstCalm, firstBusy, phases };
  }
}

/** One line, with a Server and a Client of its own. */
async function overLine(shape, index, checks, work) {
  U.log(`=== ${shape.name}`);
  const devtools = await U.freePort();
  const link = createSlowLink();
  let stack;
  try {
    stack = await startStack({
      server: opts.server,
      client: opts.client,
      work: path.join(work, String(index + 1)),
      scripts: false,
      devtools,
      ownDisplay: true,
      clientPrefix: link.prefix,
      serverHost: link.host,
    });
    if (!stack.clientDisplay) throw new Error('the client could not be given its own display');
    await waitClientOnline(stack);
    await U.sleep(8000);
    link.shape(shape);
    const result = await new LinkRun({ stack, checks, devtools }).run(shape);
    const { server, client } = logProblems(stack);
    checks.add(`${shape.name}: neither log has a problem`, !server.length && !client.length, [
      ...server,
      ...client,
    ]);
    return result;
  } catch (err) {
    checks.add(`${shape.name}: run completes`, false, err.stack);
    return null;
  } finally {
    if (stack) await stack.stop();
    link.stop();
  }
}

async function main() {
  const checks = new U.Checks('slow line');
  const work = U.workDir('remote-desktop-link');
  const results = [];
  for (const [index, shape] of lines.entries()) {
    results.push(await overLine(shape, index, checks, work));
  }
  fs.writeFileSync(path.join(work, 'result.json'), JSON.stringify(results, null, 2));
  U.log(`${checks.summary()}; details in ${work}`);
  return checks.failed.length ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(2);
  }
);
