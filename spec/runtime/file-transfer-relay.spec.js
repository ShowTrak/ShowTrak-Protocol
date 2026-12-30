// src/runtime/file-transfer/relay: a transfer between two ends that never meet, passed on
// by a third over real connections, with real files.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const {
  FileReceiver,
  FileRelay,
  FileSender,
  FolderPlace,
  ScanSources,
} = require('../../dist/runtime/file-transfer');
const { MessageFinder } = require('../../dist/runtime/file-transfer/relay');

function tempDir(t) {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-relay-'));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  return Dir;
}

async function connect(t) {
  const Server = net.createServer();
  Server.listen(0, '127.0.0.1');
  await once(Server, 'listening');
  const Accepted = once(Server, 'connection');
  const Near = net.connect(Server.address().port, '127.0.0.1');
  const [Far] = await Accepted;
  Server.close();
  t.after(() => {
    Near.destroy();
    Far.destroy();
  });
  return [Near, Far];
}

/** Three machines. `OnJoin` hears of every attempt, with both ends' own connections. */
async function carry(t, Sources, Folder, { OnJoin } = {}) {
  const heard = { offers: 0, detached: 0, progress: [], ends: {} };
  const over = {};
  const ended = {};
  for (const Who of ['Sender', 'Receiver', 'Relay']) {
    over[Who] = new Promise((Done) => {
      ended[Who] = (Outcome) => {
        assert.equal(heard.ends[Who], undefined, `${Who} said twice that it is over`);
        heard.ends[Who] = Outcome;
        Done(Outcome);
      };
    });
  }
  const Sender = new FileSender(ScanSources(Sources), { OnEnd: ended.Sender });
  const Receiver = new FileReceiver(FolderPlace('Test', Folder, 'keep-both'), {
    OnEnd: ended.Receiver,
  });
  let Attempt = 0;
  const join = async (Which) => {
    const [Near, Far] = await connect(t);
    if (Which === 'sender') Sender.Attach(Near);
    else Receiver.Attach(Near);
    Relay.Attach(Far, Which);
    return Near;
  };
  const joinBoth = async () => {
    Attempt += 1;
    assert.ok(Attempt < 200, 'it never got any further');
    const Order = Attempt % 2 ? ['receiver', 'sender'] : ['sender', 'receiver'];
    const Nears = {};
    for (const Which of Order) if (!Relay.Has(Which)) Nears[Which] = await join(Which);
    OnJoin?.({ Attempt, Nears, Sender, Receiver, Relay });
  };
  const Relay = new FileRelay({
    OnOffer: (Totals) => {
      heard.offers += 1;
      heard.total = Totals;
    },
    OnProgress: (Bytes, Files) => heard.progress.push([Bytes, Files]),
    OnDetached: () => {
      heard.detached += 1;
      setImmediate(joinBoth);
    },
    OnEnd: ended.Relay,
  });
  t.after(() => Relay.Stop('cancelled', 'The test is over'));
  await joinBoth();
  return { heard, over, Sender, Receiver, Relay, all: Promise.all(Object.values(over)) };
}

function makeShow(Dir) {
  const Show = path.join(Dir, 'Show');
  fs.mkdirSync(path.join(Show, 'Act 1', 'empty'), { recursive: true });
  fs.writeFileSync(path.join(Show, 'large.bin'), crypto.randomBytes(9_000_000));
  fs.writeFileSync(path.join(Show, 'nothing.txt'), '');
  for (let i = 0; i < 300; i += 1) {
    fs.writeFileSync(path.join(Show, 'Act 1', `cue ${i}.wav`), crypto.randomBytes(i * 37));
  }
  return Show;
}

function listing(Dir) {
  return fs
    .readdirSync(Dir, { recursive: true, withFileTypes: true })
    .map((Item) => {
      const Full = path.join(Item.parentPath, Item.name);
      const Hash = Item.isFile()
        ? crypto.createHash('sha1').update(fs.readFileSync(Full)).digest('hex')
        : 'folder';
      return `${path.relative(Dir, Full)} ${Hash}`;
    })
    .sort();
}

test('a folder goes from one end to the other, and the middle knows how far it is', async (t) => {
  const Dir = tempDir(t);
  const Show = makeShow(Dir);
  const Folder = path.join(Dir, 'there');
  fs.mkdirSync(Folder);
  const { heard, all } = await carry(t, [Show], Folder);
  for (const Outcome of await all) assert.equal(Outcome.Ok, true);
  assert.deepEqual(listing(path.join(Folder, 'Show')), listing(Show));
  assert.equal(heard.offers, 1);
  assert.equal(heard.total.Files, 302);
  assert.deepEqual(heard.progress.at(-1), [heard.total.Bytes, 302]);
  assert.deepEqual(heard.ends.Relay, heard.ends.Receiver);
  assert.equal(heard.detached, 0);
});

test('either connection may be lost, again and again', async (t) => {
  const Dir = tempDir(t);
  const Show = makeShow(Dir);
  const Folder = path.join(Dir, 'there');
  fs.mkdirSync(Folder);
  const { heard, all } = await carry(t, [Show], Folder, {
    OnJoin: ({ Attempt, Nears }) => {
      if (Attempt > 12) return;
      const Victim = Nears[Attempt % 3 ? 'sender' : 'receiver'];
      let Left = 700_000;
      const Count = (Chunk) => {
        Left -= Chunk.length;
        if (Left < 0) Victim.destroy();
      };
      if (Attempt % 3) setTimeout(() => Victim.destroy(), 3 + Attempt * 2);
      else Victim.on('data', Count);
    },
  });
  for (const Outcome of await all) assert.equal(Outcome.Ok, true);
  assert.ok(heard.detached >= 6, `only ${heard.detached} times`);
  assert.deepEqual(listing(path.join(Folder, 'Show')), listing(Show));
});

for (const Who of ['Sender', 'Receiver', 'Relay']) {
  test(`stopped by the ${Who.toLowerCase()}, nothing of it stays`, async (t) => {
    const Dir = tempDir(t);
    // Large enough to be in the middle of it.
    const Large = path.join(Dir, 'large.bin');
    fs.writeFileSync(Large, '');
    fs.truncateSync(Large, 1_500_000_000);
    const Folder = path.join(Dir, 'there');
    fs.mkdirSync(Folder);
    const Parts = await carry(t, [Large], Folder);
    while (!Parts.heard.progress.length) await new Promise((Done) => setTimeout(Done, 2));
    Parts[Who].Stop('cancelled', 'Enough');
    assert.deepEqual(await Parts.over.Relay, { Ok: false, Code: 'cancelled', Error: 'Enough' });
    if (Who === 'Relay') {
      // Both only find their connection gone; the app tells them on another.
      Parts.Sender.Stop('cancelled', 'Enough');
      Parts.Receiver.Stop('cancelled', 'Enough');
    }
    await Parts.all;
    assert.deepEqual(fs.readdirSync(Folder), []);
    assert.equal(Parts.heard.detached, 0);
  });
}

test('a receiver that takes nothing holds the sender back, not the memory', async (t) => {
  const Dir = tempDir(t);
  const Large = path.join(Dir, 'large.bin');
  fs.writeFileSync(Large, Buffer.alloc(60_000_000));
  const Relay = new FileRelay({ OnEnd: () => undefined, OnDetached: () => undefined });
  t.after(() => Relay.Stop('cancelled', 'The test is over'));
  const Sender = new FileSender(ScanSources([Large]), { OnEnd: () => undefined });
  const [SenderNear, SenderFar] = await connect(t);
  const [Near, Far] = await connect(t);
  Relay.Attach(Far, 'receiver');
  Relay.Attach(SenderFar, 'sender');
  const Accept = Buffer.from('{"type":"accept","entries":0,"index":0,"offset":0}');
  const Frame = Buffer.alloc(5 + Accept.length);
  Frame.writeUInt8(1, 0);
  Frame.writeUInt32BE(Accept.length, 1);
  Accept.copy(Frame, 5);
  Sender.Attach(SenderNear);
  await once(Near, 'readable');
  Near.write(Frame);
  // Reads the offer, and nothing after it.
  let Before = -1;
  while (SenderFar.bytesRead !== Before) {
    Before = SenderFar.bytesRead;
    await new Promise((Done) => setTimeout(Done, 250));
  }
  assert.ok(Before > 1_000_000 && Before < 30_000_000, `${Before} bytes`);
  assert.ok(Far.writableLength < 6_000_000, `${Far.writableLength} bytes held`);
});

test('an end that comes when it is over is told how it ended', async (t) => {
  const Relay = new FileRelay({ OnEnd: () => undefined });
  Relay.Stop('cancelled', 'Enough');
  const [Near, Far] = await connect(t);
  Relay.Attach(Far, 'receiver');
  const Said = [];
  Near.on('data', (Chunk) => Said.push(Chunk));
  await once(Near, 'end');
  assert.match(Buffer.concat(Said).toString(), /"type":"stop","code":"cancelled","error":"Enough"/);
});

test('messages are found wherever the pieces are cut, and nonsense is not taken', () => {
  const frame = (Kind, Body) => {
    const Head = Buffer.alloc(5);
    Head.writeUInt8(Kind, 0);
    Head.writeUInt32BE(Body.length, 1);
    return Buffer.concat([Head, Body]);
  };
  const said = (Message) => frame(1, Buffer.from(JSON.stringify(Message)));
  const All = Buffer.concat([
    said({ type: 'ping' }),
    said({ type: 'entries', from: 0, list: [{ p: 'a', k: 'f' }] }),
    // What is in a file may look like anything.
    frame(2, Buffer.concat([Buffer.alloc(12), said({ type: 'stop' })])),
    said({ type: 'progress', bytes: 5, files: 1 }),
  ]);
  for (let Size = 1; Size < All.length; Size += 1) {
    const Found = [];
    const Finder = new MessageFinder((Message) => Found.push(Message.type));
    for (let At = 0; At < All.length; At += Size) Finder.Read(All.subarray(At, At + Size));
    assert.deepEqual(Found, ['ping', 'progress']);
  }
  const reads = (Bytes) => () => new MessageFinder(() => undefined).Read(Bytes);
  assert.throws(reads(frame(3, Buffer.alloc(4))), /Bad frame/);
  assert.throws(reads(frame(1, Buffer.from('no'))), /Bad message/);
  assert.throws(reads(Buffer.from([1, 0xff, 0xff, 0xff, 0xff])), /Bad frame/);
  assert.throws(reads(Buffer.from([2, 0xff, 0xff, 0xff, 0xff])), /Bad frame/);
});
