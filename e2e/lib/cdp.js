'use strict';
// Drive an Electron renderer through the DevTools protocol (the app is
// launched with --remote-debugging-port): evaluate an expression in it, or
// keep a session open and press real keys. Uses Node's global fetch and
// WebSocket (Node 22+).

// The app's main window, or with `url` the page whose address matches it.
async function pageTarget(port, url = null) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = url
    ? targets.find((t) => t.type === 'page' && url.test(t.url))
    : targets.find((t) => t.type === 'page' && /index\.html/.test(t.url)) ||
      targets.find((t) => t.type === 'page');
  if (!page) throw new Error(`no page target on DevTools port ${port}`);
  return page;
}

async function rendererEval(port, expression, timeoutMs = 15000) {
  const page = await pageTarget(port);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('DevTools socket error'));
  });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('DevTools evaluate timed out')), timeoutMs);
      ws.onmessage = (msg) => {
        const data = JSON.parse(typeof msg.data === 'string' ? msg.data : msg.data.toString());
        if (data.id !== 1) return;
        clearTimeout(timer);
        const r = data.result || {};
        if (data.error) return reject(new Error(JSON.stringify(data.error)));
        if (r.exceptionDetails)
          return reject(new Error(JSON.stringify(r.exceptionDetails).slice(0, 400)));
        resolve(r.result ? r.result.value : undefined);
      };
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true },
        })
      );
    });
  } finally {
    ws.close();
  }
}

// Keys by name, as Input.dispatchKeyEvent wants them.
const KEYS = {
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 },
  Enter: {
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: '\r',
  },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 },
};
const CTRL = 2;

function keyFor(name, { ctrl = false } = {}) {
  if (KEYS[name]) return { ...KEYS[name], modifiers: ctrl ? CTRL : 0 };
  if (/^[a-z]$/.test(name)) {
    const code = name.toUpperCase().charCodeAt(0);
    return {
      key: name,
      code: `Key${name.toUpperCase()}`,
      windowsVirtualKeyCode: code,
      nativeVirtualKeyCode: code,
      modifiers: ctrl ? CTRL : 0,
      // With Ctrl held a letter types nothing.
      ...(ctrl ? {} : { text: name }),
    };
  }
  throw new Error(`no key called ${name}`);
}

/**
 * A DevTools session kept open for several calls, with real input: key presses
 * and typed text go in where the keyboard's would (Input.*), so the page sees
 * trusted events. A KeyboardEvent made by a script in the page is not one: it
 * types nothing and moves no focus, which is exactly what a check of Tab or
 * Escape needs to see.
 */
async function openSession(port, url = null) {
  const page = await pageTarget(port, url);
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('DevTools socket error'));
  });
  let last = 0;
  const waiting = new Map();
  ws.onmessage = (msg) => {
    const data = JSON.parse(typeof msg.data === 'string' ? msg.data : msg.data.toString());
    const entry = waiting.get(data.id);
    if (!entry) {
      session.onEvent?.(data);
      return;
    }
    waiting.delete(data.id);
    clearTimeout(entry.timer);
    if (data.error) entry.reject(new Error(JSON.stringify(data.error)));
    else entry.resolve(data.result || {});
  };
  const call = (method, params = {}, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = ++last;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`DevTools ${method} timed out`));
      }, timeoutMs);
      waiting.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression, timeoutMs) => {
    const r = await call(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      timeoutMs
    );
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result ? r.result.value : undefined;
  };
  // Keys go to the page even while its window is behind another one.
  await call('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  // Typed text (Input.insertText) goes nowhere until the page has been given
  // the keyboard, which the first key event does. A Shift let go types nothing.
  await call('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Shift',
    code: 'ShiftLeft',
    windowsVirtualKeyCode: 16,
    nativeVirtualKeyCode: 16,
  });
  const session = {
    /** What the page says by itself, once that was enabled: `{ method, params }`. */
    onEvent: null,
    call,
    evaluate,
    /** Press and release one key: 'Tab', 'Enter', 'Escape' or a letter. */
    async key(name, options) {
      const key = keyFor(name, options);
      await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
      if (key.text) await call('Input.dispatchKeyEvent', { type: 'char', ...key });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    },
    /** Type text into whatever has focus, a character at a time. */
    async type(text) {
      for (const ch of text) await call('Input.insertText', { text: ch });
    },
    close() {
      for (const entry of waiting.values()) clearTimeout(entry.timer);
      waiting.clear();
      ws.close();
    },
  };
  return session;
}

module.exports = { pageTarget, rendererEval, openSession };
