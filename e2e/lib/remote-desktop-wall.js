'use strict';
// The wall of client screens (Multiview), for the Remote Desktop checks (./remote-desktop.js):
// it opens in a window of its own, shows what is on the client's screen, asks for
// nothing that is not being looked at, and opens a client live. `run` is the
// RemoteDesktopChecks of that file.
const fs = require('node:fs');
const U = require('./util');
const { pageTarget, openSession } = require('./cdp');
const V = require('./remote-desktop-viewer');

const WALL = /remote-desktop-wall\.html/;

/** A double click on a tile opens that client live, in the same window. One selects it. */
async function checkLiveFromWall(run, wall) {
  const { checks, screen } = run;
  // It is selected already when something was done with it in the main window.
  const selected = () => wall.evaluate(`!!document.querySelector('.screen-tile.is-selected')`);
  const before = await selected();
  await wall.evaluate(`document.querySelector('.screen-tile-open').click()`);
  const other = await U.poll(async () => (await selected()) !== before, 3000, 100);
  checks.add('a click on a tile selects the client, or lets it go again', !!other, { before });
  await wall.evaluate(`(() => {
    const tile = document.querySelector('.screen-tile-open');
    tile.click();
    tile.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  })()`);
  const viewer = await V.openViewer(run.devtools, { url: WALL, root: '#WALL_LIVE_VIEW' });
  try {
    const shown = await viewer.untilShows(screen.monitors[0], 20000);
    checks.add(
      'a double click on a tile opens the client live',
      shown !== null,
      await viewer.state()
    );
    await viewer.evaluate(`document.querySelector('#WALL_BACK').click()`);
  } finally {
    viewer.close();
  }
  const ended = await run.untilView((now) => !now.Active);
  checks.add('going back to the wall ends that session', !!ended, await run.view());
}

async function checkWall(run) {
  const { checks, screen, stack } = run;
  // Something that never stops changing, or nothing is sent.
  screen.busy(true);
  await run.evaluate(`document.querySelector('#SHOWTRAK_REMOTE_DESKTOP_WALL_BUTTON').click()`);
  const target = await U.poll(() => pageTarget(run.devtools, WALL), 15000);
  checks.add('the wall opens in a window of its own', !!target);
  if (!target) return;
  const wall = await openSession(run.devtools, WALL);
  try {
    // The page is there before its script has filled it.
    await U.poll(() => wall.evaluate(`!!document.querySelector('.screen-tile')`), 10000);
    await wall.evaluate(`(() => {
      window.__stStills = [];
      window.API.OnRemoteDesktopStill((s) =>
        window.__stStills.push({ screen: s.ScreenNumber, bytes: s.Image ? s.Image.length : 0, error: s.Error })
      );
    })()`);
    const [monitor] = screen.monitors;
    const corners = () =>
      wall.evaluate(`(() => {
        const canvas = document.querySelector('.screen-tile-canvas:not(.d-none)');
        if (!canvas || canvas.width < 20) return null;
        const context = canvas.getContext('2d');
        return [[0.08, 0.08], [0.92, 0.08], [0.08, 0.92], [0.92, 0.92]].map(([x, y]) => [
          ...context.getImageData(Math.round(x * canvas.width), Math.round(y * canvas.height), 1, 1).data,
        ].slice(0, 3));
      })()`);
    const there = await U.poll(async () => V.shows(await corners(), monitor.colours), 15000, 200);
    checks.add("the wall shows the client's screen", !!there, {
      seen: await corners(),
      expected: monitor.colours,
      stills: await wall.evaluate('window.__stStills'),
    });
    await run.keep('wall', {
      screenshot: async (file) => {
        const { data } = await wall.call('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
      },
    });
    await run.noneRunning('pictures for the wall take no capture of a session', 0);
    if (process.platform !== 'win32') {
      const { stills: taking } = V.clientProcesses(stack);
      checks.add(
        'one small program on the client takes them',
        taking.length === (run.hasProgram() ? 1 : 0),
        taking
      );
    }

    // How many come in, and how much the client sends, over the same time.
    const over = async (ms) => {
      const before = V.clientSent(stack);
      await wall.evaluate('window.__stStills = []');
      await U.sleep(ms);
      return {
        stills: (await wall.evaluate('window.__stStills')).length,
        kilobytes: Math.round((V.clientSent(stack) - before) / 1024),
      };
    };
    const shown = await over(4000);
    await wall.evaluate(`document.querySelector('#WALL_GRID').style.marginTop = '5000px'`);
    await U.sleep(1500);
    const scrolledAway = await over(4000);
    checks.add(
      'the wall asks for pictures while its tiles are in sight, and for none when they are not',
      shown.stills >= 3 && scrolledAway.stills === 0,
      { shown, scrolledAway }
    );
    await wall.evaluate(`document.querySelector('#WALL_GRID').style.marginTop = ''`);
    const again = await U.poll(
      async () => (await wall.evaluate('window.__stStills')).length > 0,
      5000,
      100
    );
    checks.add('and again once they are back', !!again);
    await checkLiveFromWall(run, wall);
    run.result.wall = { shown, scrolledAway };
  } finally {
    await wall.evaluate('setTimeout(() => window.close(), 50)').catch(() => {});
    wall.close();
  }
  const closed = await U.poll(
    async () => !(await pageTarget(run.devtools, WALL).catch(() => null)),
    5000
  );
  checks.add('the wall closes', !!closed);
  if (process.platform !== 'linux') return;
  await U.sleep(1500);
  const before = V.clientSent(stack);
  await U.sleep(4000);
  const kilobytes = Math.round((V.clientSent(stack) - before) / 1024);
  run.result.wall.closed = { kilobytes };
  checks.add(
    'once the wall is closed the client sends no more pictures',
    kilobytes < run.result.wall.shown.kilobytes / 3,
    run.result.wall
  );
}

module.exports = { checkWall };
