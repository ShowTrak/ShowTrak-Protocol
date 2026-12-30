'use strict';
// Files dropped on a client's screen, with real apps on a line of their own: how fast
// they travel, what a cable that is pulled out does to them, and what a slow line has
// left for the rest while they travel. Run by hand (Linux, sudo without a password: see
// lib/slow-link.js). What has to hold on any machine is checked, and decides the exit
// code; the rest is for reading.
//
//   xvfb-run -a node file-transfer-link.js --server <built dir> --client <built dir>
//       [--only speed,cut,slow,cancel] [--mb 1000]
const fs = require('node:fs');
const path = require('node:path');
const U = require('./lib/util');
const { startStack, waitClientOnline, logProblems } = require('./lib/stack');
const { rendererEval } = require('./lib/cdp');
const { createSlowLink } = require('./lib/slow-link');
const V = require('./lib/remote-desktop-viewer');
const F = require('./lib/file-transfer');

const opts = U.parseArgs(process.argv.slice(2), {
  server: null,
  client: null,
  only: 'speed,cut,slow,cancel',
  mb: 1000,
});
if (!opts.server || !opts.client) {
  console.error('usage: node file-transfer-link.js --server <dir> --client <dir> [--only ...]');
  process.exit(2);
}

class FileRun {
  constructor({ stack, checks, devtools, link }) {
    Object.assign(this, { stack, checks, devtools, link });
  }

  evaluate(expression) {
    return rendererEval(this.devtools, expression, 20000);
  }

  isOnline() {
    const uuid = JSON.stringify(this.stack.uuid);
    return this.evaluate(`window.API.GetClient(${uuid}).then((c) => !!c && c.Online)`);
  }

  async open() {
    await this.evaluate(`(async () => {
      document
        .querySelector('.SHOWTRAK_PC[data-uuid=${JSON.stringify(this.stack.uuid)}]')
        .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 1500));
      document.querySelector('#CLIENT_INFO_NAV [data-client-info-tab-target="remote-desktop"]').click();
    })()`);
    this.viewer = await V.openViewer(this.devtools, {
      root: '#CLIENT_INFO_REMOTE_DESKTOP_SECTION',
    });
    return !!(await this.viewer.until((now) => now.live, 40000));
  }

  file(name, megabytes) {
    const file = path.join(this.stack.work, name);
    // Not all alike, and quick to make.
    const block = require('node:crypto').randomBytes(16 * 1024 * 1024);
    const fd = fs.openSync(file, 'w');
    for (let left = megabytes; left > 0; left -= 16) {
      block.writeUInt32BE(left, 0);
      fs.writeSync(fd, block, 0, Math.min(16, left) * 1024 * 1024);
    }
    // Out of the way of what is measured.
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    return file;
  }

  /** What the bar says until it is over, without what it says twice. */
  async follow(timeoutMs) {
    const said = [];
    const over = await F.until(
      this.viewer,
      (now) => {
        const line = now.bar && `${now.bar.percent}% ${now.bar.name} | ${now.bar.state}`;
        if (line && line !== said.at(-1)) said.push(line);
        return F.ended(now);
      },
      timeoutMs
    );
    return { said, bar: over?.bar ?? (await F.look(this.viewer)).bar };
  }

  async arrivedWhole(name, sent, { said, bar }) {
    const there = F.listArrivals(this.stack).at(-1);
    const whole =
      bar?.kind === 'done' &&
      !!there &&
      !there.incomplete &&
      F.tree(there.path)[path.basename(sent)] === F.tree(path.dirname(sent))[path.basename(sent)];
    this.checks.add(`${name}: it arrives whole`, whole, { bar, there, said: said.slice(-5) });
    if (there) fs.rmSync(there.path, { recursive: true });
    await F.press(this.viewer, 'stop');
  }

  async speed() {
    const file = this.file('speed/large.bin', opts.mb);
    const since = Date.now();
    await F.send(this.viewer, [file]);
    const over = await this.follow(60000);
    const ms = Date.now() - since;
    U.log(`  ${opts.mb} MB in ${ms} ms, ${Math.round((opts.mb / ms) * 1000)} MB/s`);
    for (const line of over.said.slice(0, 12)) U.log(`    ${line}`);
    await this.arrivedWhole('at full speed', file, over);
  }

  /** Out for longer than either end waits for a sign of the other. */
  async cut() {
    this.link.shape({ delay: 1, loss: 0, kbit: 200_000 });
    const file = this.file('cut/large.bin', 400);
    await F.send(this.viewer, [file]);
    await F.until(this.viewer, ({ bar }) => bar?.percent >= 20, 20000);
    this.link.cut(true);
    const lost = await F.until(
      this.viewer,
      ({ bar }) => /^Connection lost/.test(bar?.state),
      25000
    );
    this.checks.add('a cable that is pulled out is noticed', !!lost, await F.look(this.viewer));
    await U.sleep(8000);
    this.link.cut(false);
    this.link.shape({ delay: 1, loss: 0, kbit: 400_000 });
    const since = Date.now();
    const over = await this.follow(60000);
    U.log(`  done ${Date.now() - since} ms after the cable was put back`);
    for (const line of over.said.filter((_, i) => i % 6 === 0)) U.log(`    ${line}`);
    const first = over.said.map((line) => parseInt(line, 10)).find((percent) => percent > 0);
    this.checks.add('it goes on from where it was', first >= lost?.bar.percent, over.said[0]);
    await this.arrivedWhole('a cable pulled out', file, over);
    this.link.clear();
  }

  /** 20 Mbit/s with 20 ms: the client stays online, and its screen can be seen. */
  async slow() {
    this.link.shape({ delay: 20, loss: 0.1, kbit: 20_000 });
    await this.viewer.until((now) => now.live, 40000);
    const file = this.file('slow/large.bin', 30);
    await F.send(this.viewer, [file]);
    let offline = 0;
    const watch = setInterval(() => {
      this.isOnline().then(
        (is) => void (offline += is ? 0 : 1),
        () => {}
      );
      this.viewer.state().then(
        (now) => U.log(`    ${now.live ? now.figures : now.overlay}`),
        () => {}
      );
    }, 2000);
    const over = await this.follow(60000);
    clearInterval(watch);
    this.checks.add('the client stays online on a slow line', offline === 0, { offline });
    await this.arrivedWhole('a slow line', file, over);
    this.link.clear();
  }

  async cancel() {
    this.link.shape({ delay: 1, loss: 0, kbit: 100_000 });
    const files = [this.file('cancel/one.bin', 200), this.file('cancel/two.bin', 1)];
    await F.send(this.viewer, [files[0]]);
    await F.send(this.viewer, [files[1]]);
    const queued = await F.until(this.viewer, ({ bar }) => /1 more waiting/.test(bar?.name), 5000);
    this.checks.add('a second one waits for the first', !!queued, await F.look(this.viewer));
    await F.until(this.viewer, ({ bar }) => bar?.percent >= 5, 20000);
    await F.press(this.viewer, 'stop');
    const over = await this.follow(20000);
    this.checks.add(
      'cancelling one lets the next go',
      over.bar?.name === 'Sent two.bin',
      over.said
    );
    await U.sleep(1000);
    const left = F.listArrivals(this.stack);
    this.checks.add(
      'and leaves nothing of the first',
      left.length === 1 && Object.keys(F.tree(left[0].path)).join() === 'two.bin',
      left
    );
    for (const { path: folder } of left) fs.rmSync(folder, { recursive: true });
    this.link.clear();
  }
}

async function main() {
  const checks = new U.Checks('files');
  const work = U.workDir('file-transfer-link');
  const devtools = await U.freePort();
  const link = createSlowLink();
  let stack;
  try {
    stack = await startStack({
      server: opts.server,
      client: opts.client,
      work,
      scripts: false,
      devtools,
      ownDisplay: true,
      clientPrefix: link.prefix,
      serverHost: link.host,
    });
    await waitClientOnline(stack);
    // The client changes over to encryption just after it was adopted.
    await U.sleep(6000);
    const run = new FileRun({ stack, checks, devtools, link });
    checks.add('a session opens', await run.open());
    for (const step of String(opts.only).split(',')) {
      U.log(`=== ${step}`);
      for (const sub of ['speed', 'cut', 'slow', 'cancel']) {
        fs.mkdirSync(path.join(work, sub), { recursive: true });
      }
      await run[step]();
    }
    const { server, client } = logProblems(stack);
    checks.add('neither log has a problem', !server.length && !client.length, [server, client]);
  } catch (err) {
    checks.add('run completes', false, err.stack);
  } finally {
    if (stack) await stack.stop();
    link.stop();
  }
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
