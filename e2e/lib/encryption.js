'use strict';
// Client encryption checks for interop.js (Server 3.38.0+, Client 3.32.0+).
//
// What a pair must do depends on which side knows about encryption:
//
//   new Server + new Client    the client pins the server's certificate and moves
//                              to TLS on its own; it follows the setting through
//                              Required, Preferred and Off without going offline
//   new Server + older Client  the client carries on over plain HTTP, is refused
//                              while the setting is Required, and comes back by
//                              itself when it is Preferred again
//   older Server + new Client  nothing is offered, so nothing changes
const path = require('node:path');
const tls = require('node:tls');
const crypto = require('node:crypto');
const U = require('./util');
const A = require('./apps');
const { rendererEval } = require('./cdp');

// The first pre-releases count: a beta sorts before its release.
const SERVER_SINCE = '3.38.0-beta.1';
const CLIENT_SINCE = '3.32.0-beta.1';

// The certificate the server presents on its HTTP port, or null if it does not answer TLS.
function tlsPeer(port) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false });
    const done = (value) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 5000);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate(true);
      done(
        cert && cert.raw
          ? { fingerprint: cert.fingerprint256, protocol: socket.getProtocol() }
          : null
      );
    });
    socket.once('error', () => done(null));
  });
}

async function clientRow(stack) {
  const res = await fetch(`${stack.url}/API/Clients`);
  const body = await res.json();
  return body.Response.Data.find((c) => c.UUID === stack.uuid) || null;
}

function readTrust(stack) {
  const file = path.join(A.clientDataDir(stack.clientSandbox), 'Profile', 'ServerTrust.json');
  return U.readJson(file, null);
}

function fingerprintOf(pem) {
  try {
    return new crypto.X509Certificate(pem).fingerprint256;
  } catch {
    return null;
  }
}

/**
 * @param {object} o
 * @param {object} o.stack
 * @param {object} o.checks    U.Checks
 * @param {number} o.devtools  DevTools port of the server renderer
 * @param {object} o.result    run result, for extra detail
 * @param {Function|null} o.runScript  async () => execution | null; runs Console_Check
 */
async function checkEncryption({ stack, checks, devtools, result, runScript }) {
  const serverHas = U.atLeast(stack.server.version, SERVER_SINCE);
  const clientHas = U.atLeast(stack.client.version, CLIENT_SINCE);
  if (!serverHas) {
    if (clientHas) {
      checks.add(
        'a client that can encrypt pins nothing from an older server',
        readTrust(stack) === null,
        readTrust(stack) ? 'ServerTrust.json exists' : 'no ServerTrust.json'
      );
    } else {
      checks.skip('client encryption', `server ${stack.server.version} has none`);
    }
    return;
  }

  const setMode = async (mode) => {
    const reply = await rendererEval(
      devtools,
      `window.API.SetSetting('CLIENT_ENCRYPTION', ${JSON.stringify(mode)})`
    ).catch((err) => [String(err.message)]);
    return Array.isArray(reply) ? reply[0] : null;
  };
  const until = (predicate, timeoutMs) =>
    U.poll(
      async () => {
        const row = await clientRow(stack);
        return row && predicate(row) ? row : null;
      },
      timeoutMs,
      500
    );
  const brief = (row) =>
    row
      ? { Online: row.Online, Encrypted: row.Encrypted, EncryptionBlock: row.EncryptionBlock }
      : 'no row';

  const peer = await tlsPeer(stack.port);
  checks.add('server answers TLS on its HTTP port', !!peer, peer || 'no TLS answer');
  const plain = await fetch(`${stack.url}/API/Clients`).then(
    (r) => r.ok,
    () => false
  );
  checks.add('server still answers plain HTTP on the same port', plain);

  if (clientHas) {
    const row = await until((r) => r.Online && r.Encrypted === true, 30000);
    checks.add(
      'client moved to an encrypted connection',
      !!row,
      brief(row || (await clientRow(stack)))
    );
    const trust = readTrust(stack);
    checks.add(
      'client pinned the certificate the server presents',
      !!(trust && peer && fingerprintOf(trust.Certificate) === peer.fingerprint),
      { pinned: trust && fingerprintOf(trust.Certificate), served: peer && peer.fingerprint }
    );
    // A client that was replaced by a newer one (./outdated) was offline for that.
    const since = stack.steadySince || new Map();
    const handoffFlap = A.logsSince(stack.serverSandbox.dir, since, Infinity)
      .filter((line) => /Online updated to false/.test(line))
      .slice(0, 5);
    checks.add(
      'switching to TLS did not show the client offline',
      handoffFlap.length === 0,
      handoffFlap
    );
  } else {
    const row = await clientRow(stack);
    checks.add(
      'an older client stays connected without encryption',
      !!(row && row.Online && row.Encrypted === false),
      brief(row)
    );
  }

  // --- Required -----------------------------------------------------------------
  let err = await setMode('Required');
  checks.add('setting Client Encryption to Required is accepted', !err, err || 'ok');
  if (clientHas) {
    const required = await U.poll(
      () => {
        const trust = readTrust(stack);
        return trust && trust.Required === true ? trust : null;
      },
      15000,
      500
    );
    checks.add('client learns that encryption is required', !!required);
    // Past the point where plain connections are dropped.
    await U.sleep(18000);
    const row = await clientRow(stack);
    checks.add(
      'encrypted client stays online while encryption is required',
      !!(row && row.Online && row.Encrypted === true && !row.EncryptionBlock),
      brief(row)
    );
    if (runScript) {
      const exec = await runScript();
      checks.add(
        'script runs over the encrypted connection',
        !!(exec && exec.Status === 'Completed'),
        exec || 'no result'
      );
    }
  } else {
    const row = await until((r) => !r.Online && r.EncryptionBlock === 'required', 40000);
    checks.add(
      'an older client is refused while encryption is required',
      !!row,
      brief(row || (await clientRow(stack)))
    );
  }

  // --- Back to Preferred ----------------------------------------------------------
  err = await setMode('Preferred');
  checks.add('setting Client Encryption back to Preferred is accepted', !err, err || 'ok');
  if (clientHas) {
    const relaxed = await U.poll(
      () => {
        const trust = readTrust(stack);
        return trust && trust.Required === false ? trust : null;
      },
      15000,
      500
    );
    checks.add('client learns that encryption is no longer required', !!relaxed);
  } else {
    const row = await until((r) => r.Online && r.Encrypted === false && !r.EncryptionBlock, 40000);
    checks.add(
      'an older client comes back by itself once encryption is optional again',
      !!row,
      brief(row || (await clientRow(stack)))
    );
    return;
  }

  // --- Off, and on again (clients that encrypt) -----------------------------------
  err = await setMode('Off');
  checks.add('setting Client Encryption to Off is accepted', !err, err || 'ok');
  let row = await until((r) => r.Online && r.Encrypted === false, 30000);
  checks.add(
    'client goes back to plain HTTP when encryption is switched off',
    !!row,
    brief(row || (await clientRow(stack)))
  );
  const suspended = readTrust(stack);
  checks.add(
    'client keeps its pin while encryption is off',
    !!(suspended && suspended.Suspended === true && suspended.Certificate),
    suspended ? { Suspended: suspended.Suspended } : 'no ServerTrust.json'
  );
  err = await setMode('Preferred');
  row = await until((r) => r.Online && r.Encrypted === true, 30000);
  checks.add(
    'client encrypts again when encryption is switched back on',
    !err && !!row,
    err || brief(row || (await clientRow(stack)))
  );
  result.encryption = { fingerprint: peer && peer.fingerprint, protocol: peer && peer.protocol };
}

module.exports = { checkEncryption, SERVER_SINCE, CLIENT_SINCE };
