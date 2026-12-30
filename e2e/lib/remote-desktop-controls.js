'use strict';
// The viewer's own controls, for the Remote Desktop checks (./remote-desktop.js): the
// slider with the client's monitors, a session that moves into a window of its own and
// back again while it goes on, and the controls that float over the picture there.
// `run` is the RemoteDesktopChecks of that file.
const U = require('./util');
const { pageTarget } = require('./cdp');
const V = require('./remote-desktop-viewer');

const OWN_WINDOW = /remote-desktop-popout\.html/;

async function checkMonitors(run) {
  const { checks, viewer, screen } = run;
  const listed = (await viewer.state()).screens;
  const reported = await run.evaluate(
    `window.API.GetClient(${run.uuid}).then((c) => (c.DisplayList || []).map((d) => ({
      number: d.ScreenNumber, id: String(d.SessionID),
    })))`
  );
  checks.add(
    "the monitor slider has the client's own numbers, and knows their sizes",
    listed.length === screen.monitors.length &&
      screen.monitors.every(
        (monitor, i) =>
          listed[i].number === monitor.number &&
          listed[i].text === String(monitor.number) &&
          listed[i].label.includes(`${monitor.width}x${monitor.height}`) &&
          reported.some((entry) => entry.number === monitor.number && entry.id === monitor.id)
      ),
    { listed, reported, client: screen.monitors }
  );
  const [first, second] = screen.monitors;
  if (!second) {
    checks.skip('another monitor', 'the client has one here');
    return;
  }
  const number = `[data-screen="${second.number}"]`;
  await viewer.pointAt(await viewer.middle(number));
  const told = await viewer.until((now) => now.popover !== null, 3000);
  checks.add(
    'pointing at a number says which monitor that is',
    !!told && told.popover.includes(`${second.width}x${second.height}`),
    told
  );
  await viewer.pointAt(await viewer.middle(number), true);
  const shown = await viewer.untilShows(second, 20000);
  checks.add('picking another monitor shows that one', shown !== null, {
    seen: await viewer.corners(),
    expected: second.colours,
    state: await viewer.state(),
  });
  const state = await viewer.until((now) => now.live);
  checks.add('it opens on View again', !!state && !state.inControl, state);
  if (!run.hasProgram()) U.log('no control on this client, so none of another monitor');
  else if (await run.takeControl()) {
    const landed = await run.clickLands(second, 0.3, 0.7);
    checks.add('a click lands on the monitor that is shown', landed.ok, landed);
    await viewer.click('view');
  } else checks.add('control can be taken on the second monitor', false, await viewer.state());
  // By keyboard, as with any choice of one. The arrows go round.
  await viewer.evaluate(
    `document.querySelector('[data-rd="screens"] [aria-checked="true"]').focus()`
  );
  for (let at = listed.findIndex((entry) => entry.number === second.number); at > 0; at--) {
    const Arrow = { windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 };
    await viewer.keyDown('ArrowLeft', 'ArrowLeft', Arrow);
    await viewer.keyUp('ArrowLeft', 'ArrowLeft', Arrow);
  }
  const back = await viewer.untilShows(first, 20000);
  checks.add('an arrow key goes back to the first', back !== null, await viewer.state());
}

const hasOwnWindow = async (run) =>
  !!(await pageTarget(run.devtools, OWN_WINDOW).catch(() => null));

/** Press the button that gives the client a window of its own, and look into that. */
async function popOut(run) {
  await run.viewer.click('popout');
  await U.poll(() => hasOwnWindow(run), 15000);
  return V.openViewer(run.devtools, { url: OWN_WINDOW, root: '#POPOUT_VIEW' });
}

/** The controls in it: out of the way of the picture, and there when they are wanted. */
async function checkIsland(run, own, controls) {
  const { checks } = run;
  const [picture, stage] = [await own.middle('[data-rd="canvas"]'), await own.middle('')];
  await own.pointAt(picture);
  const away = await own.until((now) => now.floating && !now.island, 8000);
  checks.add('the controls leave the picture by themselves', !!away, await own.state());
  const top = await own.evaluate(
    `document.querySelector('#POPOUT_VIEW .remote-desktop').getBoundingClientRect().top`
  );
  await own.pointAt({ x: stage.x, y: top + 1 });
  const there = await own.until((now) => now.island, 3000);
  checks.add('resting at the top edge brings them', !!there, await own.state());
  if (!there) return;
  await run.keep('own-window', own);
  if (!controls) return;
  // Over at the client's screen the same place has something else on it.
  const note = await own.middle('[data-rd="note"]');
  const seen = await run.reaches(
    async () => {
      await own.pointAt(note);
      run.screen.clear();
      await own.pointAt(note, true);
      await own.keyDown('KeyK', 'k');
      await own.keyUp('KeyK', 'k');
    },
    (list) => list.some((entry) => entry.e === 'keyup')
  );
  checks.add(
    'a click on them is not one on the client, and the keyboard stays with the picture',
    seen.some((entry) => entry.e === 'keydown' && entry.code === 'KeyK') &&
      !seen.some((entry) => /^mouse(down|up)$/.test(entry.e)),
    seen
  );
}

/** From the client's dialog into its own window, in the middle of control. */
async function checkDetach(run, controls) {
  const { checks, viewer, screen } = run;
  const { session } = await viewer.seen();
  if (controls) await run.takeControl();
  let own = null;
  const seen = await run.reaches(
    async () => {
      if (controls) {
        await viewer.keyDown('KeyJ', 'j');
        await U.poll(() => screen.seen.some((entry) => entry.e === 'keydown'), 3000, 50);
      }
      own = await popOut(run);
    },
    (list) => !controls || list.some((entry) => entry.e === 'keyup')
  );
  const shown = await own.untilShows(screen.monitors[0], 20000);
  const state = await own.until((now) => now.live && now.inControl === controls);
  checks.add('a session goes on in a window of its own', shown !== null && !!state, {
    seen: await own.corners(),
    state: await own.state(),
  });
  const now = await own.evaluate(
    `window.API.GetClient(${run.uuid}).then((c) => c.RemoteDesktop.Popout)`
  );
  const { exits } = await viewer.seen();
  checks.add(
    'it is the same session: the client was asked for no other',
    now === true && exits.at(-1)?.SessionID === session && exits.at(-1)?.Reason === 'moved',
    { session, exits, popout: now }
  );
  if (controls) {
    checks.add(
      'a key that was held down on the way is let go of',
      seen.some((entry) => entry.e === 'keyup' && entry.code === 'KeyJ'),
      seen
    );
    await viewer.keyUp('KeyJ', 'j');
  }
  return { own, session };
}

async function checkOwnWindow(run) {
  const { checks, viewer, screen } = run;
  const controls = run.hasProgram();
  await run.openTab();
  if (!(await viewer.until((now) => now.live, 20000))) {
    checks.add('the tab connects again', false, await viewer.state());
    return;
  }
  const { own, session } = await checkDetach(run, controls);
  try {
    await checkIsland(run, own, controls);
  } finally {
    own.close();
  }
  const left = await viewer.until((now) => now.overlay === 'In its own window', 5000);
  checks.add('its dialog says where it went', !!left && left.canConnect, await viewer.state());
  await run.keep('own-window-tab');

  await viewer.click('reconnect');
  const back = await viewer.until((now) => now.live && now.inControl === controls, 20000);
  const closed = await U.poll(async () => !(await hasOwnWindow(run)), 5000);
  checks.add(
    'brought back it goes on in the dialog, and the window closes',
    !!back && !!closed && (await viewer.seen()).events.at(-1)?.SessionID === session,
    { state: await viewer.state(), closed }
  );

  const again = await popOut(run);
  try {
    await again.until((now) => now.live, 20000);
    await run.closeTab();
    await U.sleep(1500);
    screen.swap();
    const goesOn = await again.untilShows(screen.monitors[0], 10000);
    checks.add('the dialog can be closed: the window goes on', goesOn !== null, {
      seen: await again.corners(),
      state: await again.state(),
    });
    await again.evaluate('setTimeout(() => window.close(), 50)').catch(() => {});
  } finally {
    again.close();
  }
  const ended = await run.untilView((view) => !view.Active && !view.Popout);
  checks.add('closing the window ends the session', !!ended, await run.view());
  await run.noneRunning('and leaves nothing of it on the client either');
}

module.exports = { checkMonitors, checkOwnWindow };
