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
  checks.add('it opens on View, as the one before it was', !!state && !state.inControl, state);
  if (!run.hasProgram()) U.log('no control on this client, so none of another monitor');
  else if (await run.takeControl()) {
    const landed = await run.clickLands(second, 0.3, 0.7);
    checks.add('a click lands on the monitor that is shown', landed.ok, landed);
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
  if (!run.hasProgram()) return;
  const kept = await viewer.until((now) => now.live && now.inControl, 10000);
  checks.add('control is kept from one monitor to the next', !!kept, await viewer.state());
  const landed = await run.clickLands(first, 0.3, 0.7);
  checks.add('and goes to the one that is shown now', landed.ok, landed);
  await viewer.click('view');
  await viewer.until((now) => !now.inControl);
}

/** Where the floating controls are, and what is in them, from left to right. */
const BAR = `(() => {
  const [bar, place] = ['.remote-desktop-top', '.remote-desktop'].map((name) =>
    document.querySelector('#SHOWTRAK_CLIENT_INFO ' + name).getBoundingClientRect()
  );
  return {
    aside: Math.round(bar.left + bar.width / 2 - place.left - place.width / 2),
    parts: ['view', 'control', 'keys', 'paste', 'screens', 'disconnect', 'figures', 'pin']
      .map((name) => [name, document.querySelector('[data-rd="' + name + '"]').getBoundingClientRect()])
      .filter(([, box]) => box.width)
      .sort(([, one], [, other]) => one.left - other.left)
      .map(([name]) => name).join(' '),
  };
})()`;

/** The bar in the client's dialog: what is in it, where it is, and that it can be pinned. */
async function checkBar(run) {
  const { checks, viewer } = run;
  const picture = await viewer.middle('[data-rd="frame"]');
  const viewing = await viewer.evaluate(BAR);
  checks.add(
    'on View the bar has nothing for typing, is in the middle, and ends with the pin',
    viewing.parts === 'view control screens disconnect figures pin' && Math.abs(viewing.aside) <= 1,
    viewing
  );
  if (run.hasProgram() && (await run.takeControl())) {
    const controlling = await viewer.evaluate(BAR);
    checks.add(
      'in control Send Keys and Paste as Text are beside the switch, and it is still in the middle',
      controlling.parts === 'view control keys paste screens disconnect figures pin' &&
        Math.abs(controlling.aside) <= 1,
      controlling
    );
    await viewer.click('view');
    await viewer.until((now) => !now.inControl);
  }
  await viewer.pointAt(picture);
  await U.sleep(3000);
  const first = await viewer.state();
  const err = await run.setSetting('UI_REMOTE_DESKTOP_PIN_TOOLBAR', false);
  const gone = await viewer.until((now) => !now.island, 8000);
  checks.add(
    'it is pinned from the start, until Preferences say otherwise',
    first.island && !err && !!gone,
    { first, err }
  );
  await viewer.click('pin');
  await viewer.pointAt(picture);
  await U.sleep(3000);
  const pinned = await viewer.state();
  await viewer.click('pin');
  await viewer.pointAt(picture);
  const away = await viewer.until((now) => !now.island, 8000);
  checks.add('pinned it stays, and goes again after that', pinned.island && !!away, pinned);
  // As they were, for what comes next.
  const top = await viewer.evaluate(
    `document.querySelector('#SHOWTRAK_CLIENT_INFO .remote-desktop').getBoundingClientRect().top`
  );
  await viewer.pointAt({ x: picture.x, y: top + 1 });
  await viewer.until((now) => now.island, 3000);
  // It slides in: until then nothing in it is where it will be.
  await U.sleep(400);
}

/** What a right click on the client offers, in the order of its tabs. */
async function checkMenu(run) {
  const titles = await run.evaluate(`(async () => {
    const tile = document.querySelector('.SHOWTRAK_PC[data-uuid=' + JSON.stringify(${run.uuid}) + ']');
    const { x, y } = tile.getBoundingClientRect();
    tile.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x + 9, clientY: y + 9 })
    );
    const wanted = ['Remote Desktop', 'Live Terminal', 'Files'];
    const found = () => [...document.querySelectorAll('#SHOWTRAK_CONTEXT_MENU *')]
      .filter((each) => !each.children.length && wanted.includes(each.textContent.trim()))
      .map((each) => each.textContent.trim());
    for (let i = 0; i < 50 && found().length < 3; i += 1) await new Promise((r) => setTimeout(r, 50));
    const said = found();
    document.body.click();
    return said;
  })()`);
  run.checks.add(
    'a right click on the client offers Remote Desktop, Live Terminal and Files, in that order',
    titles.join() === 'Remote Desktop,Live Terminal,Files',
    titles
  );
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
  const [picture, stage] = [await own.middle('[data-rd="frame"]'), await own.middle('')];
  await own.pointAt(picture);
  const away = await own.until((now) => !now.island, 8000);
  checks.add('the controls leave the picture by themselves', !!away, await own.state());
  const top = await own.evaluate(
    `document.querySelector('#POPOUT_VIEW .remote-desktop').getBoundingClientRect().top`
  );
  await own.pointAt({ x: stage.x, y: top + 1 });
  const there = await own.until((now) => now.island, 3000);
  checks.add('resting at the top edge brings them', !!there, await own.state());
  if (!there) return;
  await run.keep('own-window', own);
  await own.pointAt(await own.middle('[data-rd="identify"]'));
  const named = await own.until((now) => now.popover !== null, 3000);
  checks.add('an icon under the mouse says what it is', named?.popover === 'Identify', named);
  const title = await own.evaluate('document.title');
  checks.add(
    'the title of the window says whether it is in control',
    title.endsWith(controls ? ' - Remote Control' : ' - View Only'),
    title
  );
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
    const left = await viewer.until((now) => now.overlay === 'In its own window', 5000);
    checks.add('its dialog says where it went', !!left && left.canConnect, await viewer.state());
    await run.keep('own-window-tab');

    // Asked for there: the window that is there, and no other session.
    await viewer.click('reconnect');
    await U.sleep(1500);
    await run.closeTab();
    await U.sleep(1500);
    screen.swap();
    const goesOn = await own.untilShows(screen.monitors[0], 10000);
    const { events, exits } = await own.seen();
    checks.add(
      'the dialog can be closed: the same session goes on in the window',
      goesOn !== null && exits.length === 0 && events.at(-1)?.SessionID === session,
      { seen: await own.corners(), state: await own.state(), exits }
    );
    await own.evaluate('setTimeout(() => window.close(), 50)').catch(() => {});
  } finally {
    own.close();
  }
  const ended = await run.untilView((view) => !view.Active && !view.Popout);
  checks.add('closing the window ends the session', !!ended, await run.view());
  await run.noneRunning('and leaves nothing of it on the client either');
}

module.exports = { checkBar, checkMenu, checkMonitors, checkOwnWindow };
