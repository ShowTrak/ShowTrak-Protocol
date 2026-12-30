// src/runtime/file-transfer: files and folders from one app to another, over real
// connections, onto a real disk.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { Duplex } = require('node:stream');

const {
  ScanSources,
  FileSender,
  FileReceiver,
  TemporaryPlace,
  ClearAbandonedTransfers,
  SpaceShortfall,
} = require('../../dist/runtime/file-transfer');
const {
  SentParts,
  LocalName,
  NumberedName,
  LinkStaysInside,
} = require('../../dist/runtime/file-transfer/names');
const { TransferLink } = require('../../dist/runtime/file-transfer/link');
const { DiskPace } = require('../../dist/runtime/file-transfer/pace');
const { PlanSlabs, SLAB_BYTES } = require('../../dist/runtime/file-transfer/reader');

const ON_WINDOWS = process.platform === 'win32';

function tempDir(t, Name = 'files') {
  const Dir = fs.mkdtempSync(path.join(os.tmpdir(), `st-${Name}-`));
  t.after(() => fs.rmSync(Dir, { recursive: true, force: true }));
  return Dir;
}

/** A folder that is there already, noting what became of it. */
function folderPlace(Folder) {
  return {
    Disk: Folder,
    Kept: false,
    Discarded: false,
    async Open() {
      return Folder;
    },
    async Keep() {
      this.Kept = true;
    },
    async Discard() {
      this.Discarded = true;
      for (const Name of fs.readdirSync(Folder)) {
        fs.rmSync(path.join(Folder, Name), { recursive: true });
      }
    },
  };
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

/** Run a transfer. `Wrap` may stand between the ends, and is told which attempt it is. */
async function transfer(t, Manifest, Place, { OnAttach, OnProgress, MaxAttempts = 200 } = {}) {
  let Sent;
  let Got;
  let Attempts = 0;
  let Detached = 0;
  const Join = async () => {
    Attempts += 1;
    if (Attempts > MaxAttempts) return Sender.Stop('lost', 'Too many attempts');
    const [Near, Far] = await connect(t);
    Receiver.Attach(Far);
    Sender.Attach(Near);
    OnAttach?.({ Near, Far, Attempt: Attempts, Sender, Receiver, Again });
  };
  const Again = () => {
    Detached += 1;
    if (Detached % 2 === 0) void Join();
  };
  const SentEnd = new Promise((Resolve) => (Sent = Resolve));
  const GotEnd = new Promise((Resolve) => (Got = Resolve));
  const Sender = new FileSender(Manifest, { OnEnd: Sent, OnDetached: Again, OnProgress });
  const Receiver = new FileReceiver(Place, { OnEnd: Got, OnDetached: Again });
  await Join();
  const [SentOutcome, GotOutcome] = await Promise.all([SentEnd, GotEnd]);
  return { Sent: SentOutcome, Got: GotOutcome, Attempts, Receiver };
}

const Digest = (File) => crypto.createHash('sha256').update(fs.readFileSync(File)).digest('hex');

/** Every path below a folder, with what is there. */
function Tree(Folder, Below = '') {
  const Found = {};
  for (const Entry of fs.readdirSync(path.join(Folder, Below), { withFileTypes: true })) {
    const Name = Below ? `${Below}/${Entry.name}` : Entry.name;
    const Full = path.join(Folder, Name);
    if (Entry.isSymbolicLink()) Found[Name] = `-> ${fs.readlinkSync(Full)}`;
    else if (Entry.isDirectory()) Object.assign(Found, { [Name]: 'folder' }, Tree(Folder, Name));
    else Found[Name] = Digest(Full);
  }
  return Found;
}

function writeTree(Root, Files) {
  for (const [Name, Content] of Object.entries(Files)) {
    const Full = path.join(Root, Name);
    if (Content === null) {
      fs.mkdirSync(Full, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(Full), { recursive: true });
    fs.writeFileSync(Full, Content);
  }
}

test('a folder arrives whole: subfolders, empty files and folders, times and names', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  writeTree(From, {
    'Show/readme.txt': 'hello',
    'Show/empty.txt': '',
    'Show/nothing here': null,
    'Show/Audio/Act 1/Überture ✓.wav': crypto.randomBytes(3_500_000),
    'Show/Audio/Act 1/cue.wav': crypto.randomBytes(1_048_576),
    'Show/Audio/Act 2/deep/deeper/deepest.bin': crypto.randomBytes(17),
  });
  const Time = new Date('2025-02-03T04:05:06Z');
  fs.utimesSync(path.join(From, 'Show/readme.txt'), Time, Time);
  const Manifest = await ScanSources([path.join(From, 'Show')]);
  assert.deepEqual(
    [Manifest.Files, Manifest.Folders, Manifest.Bytes],
    [5, 7, 5 + 3_500_000 + 1_048_576 + 17]
  );
  const Place = folderPlace(To);
  const { Sent, Got, Receiver } = await transfer(t, Manifest, Place);
  assert.equal(Got.Ok, true);
  assert.deepEqual(Sent.Result, Got.Result);
  assert.deepEqual(Got.Result, {
    Files: 5,
    Folders: 7,
    Bytes: Manifest.Bytes,
    Failed: 0,
    Problems: [],
  });
  assert.deepEqual(Tree(To), Tree(From));
  assert.equal(fs.statSync(path.join(To, 'Show/readme.txt')).mtimeMs, Time.getTime());
  assert.equal(Place.Kept, true);
  assert.deepEqual(Receiver.Received, {
    Folder: To,
    Only: { Path: path.join(To, 'Show'), IsFile: false },
  });
});

test('thousands of small files arrive, and progress ends at everything', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  const Files = {};
  for (let N = 0; N < 3000; N += 1) {
    Files[`Many/${N % 40}/file ${N}.dat`] = crypto.randomBytes(N % 7 === 0 ? 0 : N * 3);
  }
  writeTree(From, Files);
  const Manifest = await ScanSources([path.join(From, 'Many')]);
  const Seen = [];
  const { Got } = await transfer(t, Manifest, folderPlace(To), {
    OnProgress: (Bytes, Count) => Seen.push([Bytes, Count]),
  });
  assert.equal(Got.Result.Files, 3000);
  assert.deepEqual(Tree(To), Tree(From));
  assert.deepEqual(Seen.at(-1), [Manifest.Bytes, 3000]);
  assert.ok(Seen.every(([Bytes], At) => At === 0 || Bytes >= Seen[At - 1][0]));
});

test('a connection that is lost again and again only costs time', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  const Files = { 'Set/large.bin': crypto.randomBytes(24_000_000) };
  for (let N = 0; N < 400; N += 1) Files[`Set/small/${N}.bin`] = crypto.randomBytes(N * 40);
  writeTree(From, Files);
  const Manifest = await ScanSources([path.join(From, 'Set')]);
  const { Got, Attempts } = await transfer(t, Manifest, folderPlace(To), {
    // Cut after an uneven number of bytes, so that it falls anywhere in a frame.
    OnAttach({ Far, Attempt }) {
      let Left = 700_001 * Attempt + 13;
      Far.on('data', (Chunk) => {
        Left -= Chunk.length;
        if (Left < 0) Far.destroy();
      });
    },
  });
  assert.ok(Attempts > 3, `only ${Attempts} attempts`);
  assert.equal(Got.Ok, true);
  assert.deepEqual(Got.Result.Problems, []);
  assert.equal(Got.Result.Files, 401);
  assert.deepEqual(Tree(To), Tree(From));
});

test('the word that everything arrived can get lost too', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  writeTree(From, { 'one.txt': 'one' });
  const { Sent, Got, Attempts } = await (async () => {
    const Manifest = await ScanSources([path.join(From, 'one.txt')]);
    let Ends = [];
    let Resolve;
    const Both = new Promise((R) => (Resolve = R));
    const End = (Outcome) => {
      Ends.push(Outcome);
      if (Ends.length === 2) Resolve();
    };
    let Attempts = 0;
    const Join = async () => {
      Attempts += 1;
      const [Near, Far] = await connect(t);
      Receiver.Attach(Far);
      if (Attempts === 1) {
        // All the receiver says after `accept` never makes it.
        const Write = Far.write.bind(Far);
        let Said = 0;
        Far.write = (...Args) => ((Said += 1) === 1 ? Write(...Args) : Far.destroy());
      }
      Sender.Attach(Near);
    };
    const Sender = new FileSender(Manifest, { OnEnd: End, OnDetached: () => void Join() });
    const Receiver = new FileReceiver(folderPlace(To), { OnEnd: End });
    await Join();
    await Both;
    return { Sent: Ends[1], Got: Ends[0], Attempts };
  })();
  assert.equal(Attempts, 2);
  assert.equal(Got.Ok, true);
  assert.equal(Sent.Ok, true);
  assert.equal(Sent.Result.Files, 1);
  assert.equal(fs.readFileSync(path.join(To, 'one.txt'), 'utf8'), 'one');
});

test('a file that cannot be sent is left out, and named', { skip: ON_WINDOWS }, async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  writeTree(From, {
    'Set/a.txt': 'a',
    'Set/gone.txt': 'x'.repeat(100),
    'Set/shrunk.bin': crypto.randomBytes(5_000_000),
    'Set/z.txt': 'z',
  });
  const Manifest = await ScanSources([path.join(From, 'Set')]);
  fs.rmSync(path.join(From, 'Set/gone.txt'));
  fs.truncateSync(path.join(From, 'Set/shrunk.bin'), 2_000_000);
  const { Got } = await transfer(t, Manifest, folderPlace(To));
  assert.equal(Got.Ok, true);
  assert.equal(Got.Result.Files, 2);
  assert.equal(Got.Result.Failed, 2);
  assert.deepEqual(Got.Result.Problems, [
    { Path: 'Set/gone.txt', Error: 'It is no longer there' },
    { Path: 'Set/shrunk.bin', Error: 'It changed after it was picked' },
  ]);
  assert.deepEqual(Object.keys(Tree(To)), ['Set', 'Set/a.txt', 'Set/z.txt']);
});

test('a file that was saved again since it was listed is left out, whatever its size', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  const Later = new Date(Date.now() + 5000);
  for (const Name of ['grown.bin', 'same size.bin', 'left alone.bin']) {
    fs.writeFileSync(path.join(From, Name), crypto.randomBytes(3_000_000));
  }
  const Manifest = await ScanSources(fs.readdirSync(From).map((Name) => path.join(From, Name)));
  fs.appendFileSync(path.join(From, 'grown.bin'), 'more');
  fs.writeFileSync(path.join(From, 'same size.bin'), crypto.randomBytes(3_000_000));
  fs.utimesSync(path.join(From, 'same size.bin'), Later, Later);
  const { Got } = await transfer(t, Manifest, folderPlace(To));
  assert.equal(Got.Result.Files, 1);
  assert.deepEqual(
    Got.Result.Problems.map(({ Path }) => Path),
    ['grown.bin', 'same size.bin']
  );
  assert.deepEqual(Object.keys(Tree(To)), ['left alone.bin']);
});

test('a file that is saved while it is being read is left out', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  const File = path.join(From, 'big.bin');
  fs.writeFileSync(File, crypto.randomBytes(2_500_000));
  const Manifest = await ScanSources([File]);
  const RealOpen = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (Path, ...Args) => {
    const Handle = await RealOpen(Path, ...Args);
    if (Path !== File) return Handle;
    const RealRead = Handle.read.bind(Handle);
    Handle.read = async (Target, At, Length, Position) => {
      // The first piece is the last one to be read, after somebody saved the file.
      if (Position === 0) {
        await new Promise((Resolve) => setTimeout(Resolve, 100));
        fs.writeFileSync(File, crypto.randomBytes(2_500_000));
        fs.utimesSync(File, new Date(), new Date(Date.now() + 5000));
      }
      return RealRead(Target, At, Length, Position);
    };
    return Handle;
  });
  const { Got } = await transfer(t, Manifest, folderPlace(To));
  assert.equal(Got.Result.Files, 0);
  assert.equal(Got.Result.Problems[0].Error, 'It changed after it was picked');
  assert.deepEqual(Tree(To), {});
});

test('a file that changed while the connection was away is not stitched together', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  const File = path.join(From, 'big.bin');
  fs.writeFileSync(File, crypto.randomBytes(20_000_000));
  const Manifest = await ScanSources([File]);
  const { Got } = await transfer(t, Manifest, folderPlace(To), {
    OnAttach({ Far, Attempt }) {
      if (Attempt > 1) return;
      let Left = 5_000_000;
      Far.on('data', (Chunk) => {
        Left -= Chunk.length;
        if (Left >= 0) return;
        fs.writeFileSync(File, crypto.randomBytes(20_000_000));
        fs.utimesSync(File, new Date(), new Date(Date.now() + 5000));
        Far.destroy();
      });
    },
  });
  assert.equal(Got.Result.Files, 0);
  assert.deepEqual(Got.Result.Problems, [
    { Path: 'big.bin', Error: 'It changed after it was picked' },
  ]);
  assert.deepEqual(Tree(To), {});
});

test('two files of the same name both arrive', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  writeTree(From, { 'a/show.txt': 'one', 'b/show.txt': 'two' });
  const Manifest = await ScanSources([
    path.join(From, 'a/show.txt'),
    path.join(From, 'b/show.txt'),
  ]);
  await transfer(t, Manifest, folderPlace(To));
  assert.equal(fs.readFileSync(path.join(To, 'show.txt'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(To, 'show (2).txt'), 'utf8'), 'two');
});

test('what is there already is never written over', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  writeTree(From, { 'notes.txt': 'new' });
  writeTree(To, { 'notes.txt': 'old' });
  await transfer(t, await ScanSources([path.join(From, 'notes.txt')]), folderPlace(To));
  assert.equal(fs.readFileSync(path.join(To, 'notes.txt'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(To, 'notes (2).txt'), 'utf8'), 'new');
});

test(
  'links inside stay links, and links to outside are followed',
  { skip: ON_WINDOWS },
  async (t) => {
    const From = tempDir(t);
    const To = tempDir(t);
    writeTree(From, {
      'outside.txt': 'outside',
      'elsewhere/x.txt': 'x',
      'App/Versions/A/lib': 'code',
    });
    const App = path.join(From, 'App');
    fs.symlinkSync('A', path.join(App, 'Versions/Current'));
    fs.symlinkSync('Versions/Current/lib', path.join(App, 'lib'));
    fs.symlinkSync('../../lib', path.join(App, 'Versions/A/up'));
    fs.symlinkSync('../outside.txt', path.join(App, 'out'));
    fs.symlinkSync('../elsewhere', path.join(App, 'folder'));
    fs.symlinkSync('/nowhere/at/all', path.join(App, 'broken'));
    fs.chmodSync(path.join(App, 'Versions/A/lib'), 0o755);
    const { Got } = await transfer(t, await ScanSources([App]), folderPlace(To));
    assert.equal(fs.readlinkSync(path.join(To, 'App/Versions/Current')), 'A');
    assert.equal(fs.readFileSync(path.join(To, 'App/lib'), 'utf8'), 'code');
    assert.equal(fs.readlinkSync(path.join(To, 'App/Versions/A/up')), '../../lib');
    assert.equal(fs.readFileSync(path.join(To, 'App/out'), 'utf8'), 'outside');
    assert.ok(fs.statSync(path.join(To, 'App/Versions/A/lib')).mode & 0o100);
    assert.deepEqual(Got.Result.Problems, [
      { Path: 'App/broken', Error: 'It is no longer there' },
      { Path: 'App/folder', Error: 'It is a link to a folder somewhere else' },
    ]);
  }
);

test('no room for it: nothing is written, and both ends know why', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  writeTree(From, { 'a.txt': 'a' });
  const Manifest = await ScanSources([path.join(From, 'a.txt')]);
  Manifest.Bytes = 9e15;
  const Place = folderPlace(To);
  let Opened = false;
  Place.Open = async () => {
    Opened = true;
    return To;
  };
  const { Sent, Got } = await transfer(t, Manifest, Place);
  assert.equal(Got.Code, 'space');
  assert.deepEqual(Sent, Got);
  assert.match(Sent.Error, /^Not enough disk space: 8185 TB needed, .+ free$/);
  assert.equal(Opened, false);
});

test('some room is left for the machine', () => {
  const GB = 1e9;
  const One = { Files: 1, Folders: 0, Bytes: GB };
  assert.equal(SpaceShortfall(One, { Free: 2 * GB, Total: 500 * GB }), null);
  assert.equal(
    SpaceShortfall(One, { Free: 1.2 * GB, Total: 500 * GB }),
    'Not enough disk space: 1.4 GB needed, 1.1 GB free'
  );
  // Small files take up more than is in them.
  const Small = { Files: 1_000_000, Folders: 0, Bytes: 1000 };
  assert.notEqual(SpaceShortfall(Small, { Free: 3 * GB, Total: 100 * GB }), null);
});

test('a disk that fills up half way ends it, and gives the space back', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  writeTree(From, { 'a.bin': crypto.randomBytes(9_000_000), 'b.bin': 'b' });
  const Manifest = await ScanSources(['a.bin', 'b.bin'].map((Name) => path.join(From, Name)));
  const RealOpen = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (File, ...Args) => {
    const Handle = await RealOpen(File, ...Args);
    if (!File.startsWith(To)) return Handle;
    let Writes = 0;
    const Write = Handle.write.bind(Handle);
    Handle.write = async (...With) => {
      if ((Writes += 1) > 3) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      return Write(...With);
    };
    return Handle;
  });
  const Place = folderPlace(To);
  const { Sent, Got } = await transfer(t, Manifest, Place);
  assert.deepEqual(Got, { Ok: false, Code: 'space', Error: 'The disk is full' });
  assert.deepEqual(Sent, Got);
  assert.equal(Place.Discarded, true);
  assert.deepEqual(fs.readdirSync(To), []);
});

for (const Who of ['Sender', 'Receiver']) {
  test(`stopped by the ${Who.toLowerCase()}, what arrived goes`, async (t) => {
    const From = tempDir(t);
    const To = tempDir(t);
    writeTree(From, { 'big.bin': crypto.randomBytes(30_000_000) });
    const Place = folderPlace(To);
    const { Sent, Got } = await transfer(
      t,
      await ScanSources([path.join(From, 'big.bin')]),
      Place,
      {
        OnAttach(Ends) {
          let Seen = 0;
          Ends.Far.on('data', (Chunk) => {
            Seen += Chunk.length;
            if (Seen > 4_000_000) Ends[Who].Stop('cancelled', 'Cancelled');
          });
        },
      }
    );
    assert.deepEqual(Sent, { Ok: false, Code: 'cancelled', Error: 'Cancelled' });
    assert.deepEqual(Got, Sent);
    assert.equal(Place.Discarded, true);
    assert.deepEqual(fs.readdirSync(To), []);
  });
}

test('one end that did not hear that it is over is told on the next connection', async (t) => {
  for (const Who of ['Sender', 'Receiver']) {
    const From = tempDir(t);
    const To = tempDir(t);
    writeTree(From, { 'big.bin': crypto.randomBytes(9_000_000) });
    const { Sent, Got, Attempts } = await transfer(
      t,
      await ScanSources([path.join(From, 'big.bin')]),
      folderPlace(To),
      {
        OnAttach(Ends) {
          if (Ends.Attempt > 1) return;
          Ends[Who].Stop('refused', 'Not any more');
          Ends.Near.destroy();
          Ends.Far.destroy();
          // The one that stopped does not come back by itself.
          Ends.Again();
        },
      }
    );
    assert.equal(Attempts, 2);
    assert.deepEqual(Sent, { Ok: false, Code: 'refused', Error: 'Not any more' });
    assert.deepEqual(Got, Sent);
    assert.deepEqual(fs.readdirSync(To), []);
  }
});

test('stopped while it was finishing, nothing is kept and nobody is told it arrived', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  writeTree(From, { 'one.txt': 'one' });
  const Place = folderPlace(To);
  let End;
  Place.Keep = async () => End.Stop('cancelled', 'Cancelled');
  const { Sent, Got } = await transfer(t, await ScanSources([path.join(From, 'one.txt')]), Place, {
    OnAttach: ({ Receiver }) => (End = Receiver),
  });
  assert.deepEqual(Sent, { Ok: false, Code: 'cancelled', Error: 'Cancelled' });
  assert.deepEqual(Got, Sent);
  assert.equal(Place.Discarded, true);
  assert.deepEqual(fs.readdirSync(To), []);
});

test('a long list waits for the disk too', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  const Folders = {};
  for (let N = 0; N < 4000; N += 1) Folders[`Set/${N}`] = null;
  writeTree(From, Folders);
  const RealMkdir = fs.promises.mkdir;
  let Release;
  const Slow = new Promise((Resolve) => (Release = Resolve));
  t.mock.method(fs.promises, 'mkdir', async (...Args) => (await Slow, RealMkdir(...Args)));
  let Socket;
  const Done = transfer(t, await ScanSources([path.join(From, 'Set')]), folderPlace(To), {
    OnAttach: ({ Far }) => (Socket = Far),
  });
  await new Promise((Resolve) => setTimeout(Resolve, 300));
  assert.equal(Socket.isPaused(), true);
  Release();
  assert.equal((await Done).Got.Result.Folders, 4001);
});

test('a slow disk makes the network wait instead of filling the memory', async (t) => {
  const From = tempDir(t);
  const To = tempDir(t);
  writeTree(From, { 'big.bin': crypto.randomBytes(80_000_000) });
  const RealOpen = fs.promises.open;
  let Release;
  const Slow = new Promise((Resolve) => (Release = Resolve));
  t.mock.method(fs.promises, 'open', async (File, ...Args) => {
    if (File.startsWith(To)) await Slow;
    return RealOpen(File, ...Args);
  });
  let Arrived = 0;
  const Done = transfer(t, await ScanSources([path.join(From, 'big.bin')]), folderPlace(To), {
    OnAttach: ({ Far }) => Far.on('data', (Chunk) => (Arrived += Chunk.length)),
  });
  await new Promise((Resolve) => setTimeout(Resolve, 700));
  assert.ok(Arrived < 36_000_000, `${Arrived} bytes taken while nothing was written`);
  Release();
  assert.equal((await Done).Got.Result.Bytes, 80_000_000);
  assert.deepEqual(Tree(To), Tree(From));
});

// --- What the receiver does with somebody who does not play by the rules ------------

/** A receiver, and what a sender said to it: message objects, or [index, offset, bytes]. */
async function tell(t, ...Said) {
  const To = tempDir(t, 'attacked');
  const Inside = path.join(To, 'inside');
  fs.mkdirSync(Inside);
  let End;
  const Ended = new Promise((Resolve) => (End = Resolve));
  const Receiver = new FileReceiver(folderPlace(Inside), { OnEnd: End });
  const [Near, Far] = await connect(t);
  Near.on('error', () => {});
  Receiver.Attach(Far);
  const Say = (Message) => {
    let Body;
    if (Array.isArray(Message)) {
      const Head = Buffer.alloc(12);
      Head.writeUInt32BE(Message[0], 0);
      Head.writeUInt32BE(Message[1], 8);
      Body = Buffer.concat([Head, Buffer.from(Message[2])]);
    } else {
      Body = Buffer.from(JSON.stringify(Message));
    }
    const Frame = Buffer.alloc(5);
    Frame[0] = Array.isArray(Message) ? 2 : 1;
    Frame.writeUInt32BE(Body.length, 1);
    Near.write(Buffer.concat([Frame, Body]));
  };
  if (Said[0].type !== 'offer') Said.unshift(offer(1, 1, 10));
  Say(Said.shift());
  await once(Near, 'data');
  for (const Message of Said) Say(Message);
  const Outcome = await Ended;
  return { Outcome, Inside: Tree(Inside), Outside: fs.readdirSync(To) };
}

const offer = (Files, Folders, Bytes) => ({ type: 'offer', version: 1, Files, Folders, Bytes });
const entries = (...List) => ({ type: 'entries', from: 0, list: List });
const END = { type: 'end', failed: 0, problems: [] };

for (const [Name, ...Said] of [
  ['a path upwards', entries({ p: '../evil', k: 'f', s: 0 })],
  ['a path upwards further in', entries({ p: 'a', k: 'd' }, { p: 'a/../../evil', k: 'f', s: 0 })],
  ['an absolute path', entries({ p: '/evil', k: 'f', s: 0 })],
  ['a path with a zero byte', entries({ p: 'a\0b', k: 'f', s: 0 })],
  ['no path', entries({ k: 'f', s: 0 })],
  ['a folder that was never sent', entries({ p: 'nowhere/evil', k: 'f', s: 0 })],
  ['a negative size', entries({ p: 'evil', k: 'f', s: -1 })],
  ['another kind of thing', entries({ p: 'evil', k: 'x' })],
  ['another offer on the same connection', offer(1, 1, 10), offer(1, 1, 10)],
  ['more files than offered', entries({ p: 'a', k: 'f', s: 0 }, { p: 'b', k: 'f', s: 0 })],
  ['more folders than offered', entries({ p: 'a', k: 'd' }, { p: 'b', k: 'd' })],
  ['more bytes than offered', entries({ p: 'a', k: 'f', s: 11 })],
  ['a link to nothing at all', entries({ p: 'a', k: 'd' }, { p: 'a/b', k: 'l' })],
  ['a list with a gap', { type: 'entries', from: 3, list: [] }],
  ['contents of a file that is not listed', [4, 0, 'evil']],
  ['contents of a folder', entries({ p: 'a', k: 'd' }), [0, 0, 'evil']],
  ['more than the file holds', entries({ p: 'a', k: 'f', s: 2 }), [0, 0, 'evil']],
  ['contents with a gap', entries({ p: 'a', k: 'f', s: 9 }), [0, 2, 'evil']],
  ['an end within a file', entries({ p: 'a', k: 'f', s: 9 }), [0, 0, 'evil'], END],
]) {
  test(`refused: ${Name}`, async (t) => {
    const { Outcome, Inside, Outside } = await tell(t, ...Said);
    assert.equal(Outcome.Ok, false);
    assert.equal(Outcome.Error, 'The other end sent something that makes no sense');
    assert.deepEqual(Inside, {});
    assert.deepEqual(Outside, ['inside']);
  });
}

test('a receiver that accepts twice, or before anything was offered, is not believed', async (t) => {
  const From = tempDir(t);
  writeTree(From, { 'big.bin': crypto.randomBytes(9_000_000) });
  const accept = { type: 'accept', entries: 0, index: 0, offset: 0 };
  for (const Early of [true, false]) {
    let Offer;
    const Listing = new Promise((Resolve) => (Offer = Resolve));
    let End;
    const Ended = new Promise((Resolve) => (End = Resolve));
    const Sender = new FileSender(Listing, { OnEnd: End });
    const [Near, Far] = await connect(t);
    Far.on('error', () => {});
    const Say = () => {
      const Body = Buffer.from(JSON.stringify(accept));
      const Head = Buffer.alloc(5);
      Head[0] = 1;
      Head.writeUInt32BE(Body.length, 1);
      Far.write(Buffer.concat([Head, Body]));
    };
    Sender.Attach(Near);
    const Manifest = await ScanSources([path.join(From, 'big.bin')]);
    if (Early) {
      Say();
    } else {
      Offer(Manifest);
      await once(Far, 'data');
      Say();
      Say();
    }
    assert.equal((await Ended).Error, 'The other end sent something that makes no sense');
  }
});

test(
  'a link never leads out, and nothing is written through one',
  { skip: ON_WINDOWS },
  async (t) => {
    const { Outcome, Inside } = await tell(
      t,
      entries(
        { p: 'a', k: 'd' },
        { p: 'a/up', k: 'l', t: '../../..' },
        { p: 'a/root', k: 'l', t: '/etc' },
        { p: 'a/round', k: 'l', t: 'ok/../../..' },
        { p: 'top', k: 'l', t: 'a' },
        { p: 'a/ok', k: 'l', t: 'missing' },
        // The same name as a link before it: a file of its own.
        { p: 'a/ok', k: 'f', s: 4 }
      ),
      [6, 0, 'file'],
      END
    );
    assert.equal(Outcome.Ok, true);
    assert.equal(Outcome.Result.Failed, 4);
    assert.deepEqual(Object.keys(Inside).sort(), ['a', 'a/ok', 'a/ok (2)']);
    assert.equal(Inside['a/ok (2)'], '-> missing');
  }
);

test('two folders that are one here are kept apart', { skip: !ON_WINDOWS }, async (t) => {
  const { Inside } = await tell(
    t,
    offer(1, 2, 0),
    entries({ p: 'Audio', k: 'd' }, { p: 'audio', k: 'd' }, { p: 'audio/x', k: 'f', s: 0 }),
    END
  );
  assert.deepEqual(Object.keys(Inside).sort(), ['Audio', 'audio (2)', 'audio (2)/x']);
});

// --- Parts ------------------------------------------------------------------------------

test('names Windows cannot have', () => {
  assert.equal(LocalName('a:b?.txt', 'win32'), 'a_b_.txt');
  assert.equal(LocalName('back\\slash', 'win32'), 'back_slash');
  assert.equal(LocalName('ends. .', 'win32'), 'ends___');
  assert.equal(LocalName('CON.txt', 'win32'), '_CON.txt');
  assert.equal(LocalName('nul', 'win32'), '_nul');
  assert.equal(LocalName('console.txt', 'win32'), 'console.txt');
  assert.equal(LocalName('a:b?.', 'linux'), 'a:b?.');
  assert.equal(NumberedName('Report.pdf', 2), 'Report (2).pdf');
  assert.equal(NumberedName('.profile', 3), '.profile (3)');
  assert.throws(() => SentParts('a//b'));
  assert.equal(LinkStaysInside(['a'], '..'), true);
  assert.equal(LinkStaysInside([], '..'), false);
  assert.equal(LinkStaysInside(['a'], 'x/../../..'), false);
  assert.equal(LinkStaysInside([], 'C:\\Windows'), false);
});

test('slabs hold every byte once, in order', () => {
  const Sizes = [10, 0, SLAB_BYTES * 2 + 5, 100_000, SLAB_BYTES - 34, 1];
  const Entries = Sizes.map((s, N) => ({ p: String(N), k: 'f', s }));
  const Seen = Sizes.map(() => 0);
  let Last = 0;
  for (const Slab of PlanSlabs(Entries, { Index: 0, Offset: 0 })) {
    assert.ok(Slab.Bytes <= SLAB_BYTES);
    for (const { Index, Offset, Length } of Slab.Pieces) {
      assert.ok(Index >= Last && Length > 0);
      assert.equal(Offset, Seen[Index]);
      Seen[Index] += Length;
      Last = Index;
    }
  }
  assert.deepEqual(Seen, Sizes);
});

test('the temporary folder is private, and one that was cut off is cleared', async (t) => {
  const App = `ShowTrak Test ${process.pid}`;
  const Cut = TemporaryPlace(App);
  const Folder = await Cut.Open();
  t.after(() => fs.rmSync(path.dirname(Folder), { recursive: true, force: true }));
  fs.writeFileSync(path.join(Folder, 'half'), 'x');
  const Kept = TemporaryPlace(App);
  const KeptFolder = await Kept.Open();
  assert.notEqual(KeptFolder, Folder);
  await Kept.Keep();
  if (!ON_WINDOWS) assert.equal(fs.statSync(path.dirname(Folder)).mode & 0o777, 0o700);
  assert.equal(await ClearAbandonedTransfers(App), 1);
  assert.deepEqual(fs.readdirSync(path.dirname(Folder)), [path.basename(KeptFolder)]);
  const Third = TemporaryPlace(App);
  await Third.Open();
  await Third.Discard();
  assert.deepEqual(fs.readdirSync(path.dirname(Folder)), [path.basename(KeptFolder)]);
});

test('large files are flushed as they come in, and never far ahead of the disk', async () => {
  const MB = 1024 * 1024;
  const pace = new DiskPace();
  assert.equal(pace.Ahead, 50 * MB, 'until it is known what the disk can do');
  let running = 0;
  let most = 0;
  const slow = {
    datasync: async () => {
      most = Math.max(most, ++running);
      await new Promise((resolve) => setTimeout(resolve, 100));
      running -= 1;
    },
  };
  pace.Wrote(60 * MB);
  assert.equal(pace.TooFar, true);
  await Promise.all([1, 2, 3, 4, 5, 6].map(() => pace.Flush(slow, 10 * MB)));
  assert.equal(most, 2, 'two at a time');
  assert.equal(pace.TooFar, false);
  assert.ok(pace.Ahead >= 16 * MB && pace.Ahead < 52 * MB, `a slow disk: ${pace.Ahead}`);

  const cannot = (code) => ({
    datasync: () => Promise.reject(Object.assign(new Error(), { code })),
  });
  await pace.Flush(cannot('EINVAL'), 0);
  await assert.rejects(pace.Flush(cannot('EIO'), 0));
  await pace.Flush(slow, 0);
  assert.equal(running, 0, 'a disk that failed holds nobody up');
});

test('a connection that goes in the middle of a write holds nothing up', async () => {
  const stuck = new Duplex({ read() {}, write() {} });
  const nothing = () => {};
  const link = new TransferLink(stuck, {
    Message: nothing,
    Data: nothing,
    Broken: nothing,
    Lost: nothing,
  });
  const sent = Promise.all([link.SendFrames(Buffer.alloc(9)), link.SendFrames(Buffer.alloc(9))]);
  stuck.destroy();
  await sent;
  await link.SendFrames(Buffer.alloc(9));
});
