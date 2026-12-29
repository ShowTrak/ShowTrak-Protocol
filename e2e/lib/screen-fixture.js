'use strict';
// What the Client's screen shows during the Remote Desktop checks: started with
// Electron (`electron screen-fixture.js`) on the Client's display.
//
// A window over each monitor with a colour in each corner, no two monitors alike,
// so a picture of it says which monitor it is of and which way up. It writes down
// every key and mouse button that reaches it, and where. Lines of JSON, both ways:
//
//   in    {"do":"swap"}               left and right change places
//         {"do":"busy","on":true}     a block of moving noise in the middle
//         {"do":"quit"}
//   out   {"e":"ready","monitors":[...]}, then an entry for each key and button
const { app, BrowserWindow, ipcMain, screen } = require('electron');

// Left top, right top, left bottom, right bottom.
const COLOURS = [
  ['#e00000', '#00a000', '#0000e0', '#e0e000'],
  ['#e000e0', '#00c0c0', '#f0f0f0', '#e07000'],
];

const PAGE = `<!doctype html><style>
  html,body{margin:0;height:100%;overflow:hidden;background:#000;cursor:default}
  div{position:absolute;width:50%;height:50%}
  canvas{position:absolute;left:30%;top:30%;width:40%;height:40%;background:#808080}
</style><div style="left:0;top:0"></div><div style="left:50%;top:0"></div>
<div style="left:0;top:50%"></div><div style="left:50%;top:50%"></div>
<canvas width="480" height="270"></canvas><script>
const { ipcRenderer } = require('electron');
const corners = [...document.querySelectorAll('div')];
const canvas = document.querySelector('canvas');
const context = canvas.getContext('2d');
let colours = [];
const paint = () => corners.forEach((corner, i) => { corner.style.background = colours[i]; });
ipcRenderer.on('colours', (_e, list) => { colours = list; paint(); });
ipcRenderer.on('swap', () => {
  colours = [colours[1], colours[0], colours[3], colours[2]];
  paint();
});
let timer = null;
ipcRenderer.on('busy', (_e, on) => {
  clearInterval(timer);
  context.clearRect(0, 0, 480, 270);
  if (!on) return;
  const noise = context.createImageData(480, 270);
  timer = setInterval(() => {
    const words = new Uint32Array(noise.data.buffer);
    for (let i = 0; i < words.length; i++) words[i] = 0xff000000 | (Math.random() * 0xffffff);
    context.putImageData(noise, 0, 0);
  }, 40);
});
const tell = (entry) => ipcRenderer.send('seen', entry);
for (const type of ['mousedown', 'mouseup'])
  addEventListener(type, (e) => tell({ e: type, x: e.screenX, y: e.screenY, button: e.button }));
for (const type of ['keydown', 'keyup'])
  addEventListener(type, (e) => tell({ e: type, code: e.code, key: e.key, shift: e.shiftKey }));
addEventListener('mousemove', (e) => tell({ e: 'mousemove', x: e.screenX, y: e.screenY }));
addEventListener('wheel', (e) => tell({ e: 'wheel', y: Math.sign(e.deltaY) }));
addEventListener('contextmenu', (e) => e.preventDefault());
</script>`;

const say = (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`);

app.commandLine.appendSwitch('no-sandbox');
app.whenReady().then(async () => {
  const monitors = screen.getAllDisplays();
  const windows = [];
  for (const [index, monitor] of monitors.entries()) {
    const window = new BrowserWindow({
      ...monitor.bounds,
      frame: false,
      // Or its edges are for resizing it, and tell the page nothing.
      resizable: false,
      show: false,
      enableLargerThanScreen: true,
      alwaysOnTop: true,
      backgroundColor: '#000000',
      webPreferences: { nodeIntegration: true, contextIsolation: false },
    });
    windows.push(window);
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
    window.webContents.send('colours', COLOURS[index % COLOURS.length]);
    window.show();
    window.setBounds(monitor.bounds);
  }
  ipcMain.on('seen', (_event, entry) => say(entry));
  const all = (channel, ...args) => windows.forEach((w) => w.webContents.send(channel, ...args));

  let pending = '';
  process.stdin.on('data', (chunk) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const command = JSON.parse(line);
      if (command.do === 'quit') app.quit();
      else all(command.do, command.on);
    }
  });
  // With whatever started it.
  process.stdin.on('end', () => app.quit());
  say({
    e: 'ready',
    monitors: monitors.map((monitor, index) => ({
      number: index + 1,
      id: String(monitor.id),
      primary: monitor.id === screen.getPrimaryDisplay().id,
      scale: monitor.scaleFactor,
      colours: COLOURS[index % COLOURS.length],
      ...monitor.bounds,
    })),
  });
});
