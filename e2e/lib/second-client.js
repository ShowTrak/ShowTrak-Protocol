'use strict';
// A second real client for the stack: with a sandbox and an identity of its own, adopted
// by the server as somebody would do it.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const A = require('./apps');
const U = require('./util');

async function startSecondClient(stack, page) {
  const box = A.makeSandbox(path.join(stack.work, 'client-2'));
  const folder = path.join(A.clientDataDir(box), 'Profile');
  fs.mkdirSync(folder, { recursive: true });
  const write = (name, value) => fs.writeFileSync(path.join(folder, name), JSON.stringify(value));
  // Both run on one machine. A client that once made up its identity keeps it.
  const uuid = randomUUID();
  const ResolvedAt = Date.now();
  write('Profile.json', {
    UUID: uuid,
    Adopted: false,
    Identity: { Version: 1, Source: 'random', Witness: null, ResolvedAt },
  });
  write('ManualServer.json', { Host: '127.0.0.1', Port: stack.port });
  write('FileManagement.json', { Allowed: true });
  const launch = A.launchApp({
    appDir: stack.client.dir,
    sandbox: box,
    logFile: path.join(box.dir, 'client.log'),
  });
  stack.launches.push(launch);
  const online = async () => {
    await page.evaluate(`window.API.AdoptDevice(${JSON.stringify(uuid)})`).catch(() => null);
    const res = await fetch(`${stack.url}/API/Clients`);
    const clients = (await res.json()).Response.Data;
    return clients.some((client) => client.UUID === uuid && client.Online);
  };
  const isOnline = !!(await U.poll(online, 60000, 1000));
  return { uuid, box, launch, isOnline };
}

module.exports = { startSecondClient };
