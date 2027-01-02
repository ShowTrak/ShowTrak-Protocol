# ShowTrak end-to-end checks

Checks that run **real built apps** against each other, across repos and across
versions. Unit tests in each app prove that app on its own. These prove the pieces
still work together, especially the rule that a new Server must keep working with
the older Clients, SDK, Companion modules and QLab definitions people already have
installed. (For Clients that goes as far back as
[docs/client-support.md](../docs/client-support.md) says. An older one only has to be
updatable.)

| Script                   | What it checks                                                                                                                                                                                                                                                    | Needs                     |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `interop.js`             | One Server + one Client adopted by it: the client comes online, telemetry reaches an `/sdk` subscriber, scripts deploy, run and fail properly, the execution console streams output, nothing dies, and neither log shows rejections or crashes. Any version pair. | Server + Client           |
| `matrix.js`              | `interop.js` for every pairing an upgrade produces: new + new, new Server + older Clients, older Servers + new Client.                                                                                                                                            | Server + Client, x2       |
| `companion/run.js`       | Released Companion modules and the new one against a live Server and Client: connection, variables, feedbacks, actions, executions, alerts, and that an API key never gets device-only pushes.                                                                    | Server + Client + modules |
| `qlab/check.js`          | Every OSC message the QLab definition can send (all menu combinations, every Monitor action) is accepted by the Server's routes, action catalogue and argument rules. Static, no Electron.                                                                        | Server (built) + NDD file |
| `remote-desktop-link.js` | Remote Desktop over a slow, lossy line: how soon the first picture is there, how far it is behind, what Auto settles on, and that the client stays online. By hand; see [Remote Desktop](#remote-desktop).                                                        | Linux, sudo               |
| `file-transfer-link.js`  | Files dropped on a client's screen: how fast they travel, a cable that is pulled out half way, cancelling, and that the client stays online while they travel over a slow line. By hand; see [File transfers](#file-transfers).                                   | Linux, sudo               |
| `perf/`                  | CPU, memory and traffic harnesses for Server (simulated clients) and Client. Run by hand on a Mac; see [perf/README.md](perf/README.md).                                                                                                                          | macOS                     |

Each script exits 0 when every check passes, 1 when one fails and 2 when the run
itself broke, and prints one `PASS` / `FAIL` / `SKIP` line per check. Checks a
version cannot support (for example the execution console on a Server before 3.32)
are skipped, never failed.

## Setup

Node 22.13 or later (the harness uses the built-in `node:sqlite`, `fetch` and
`WebSocket`).

```sh
cd e2e
npm ci
```

The scripts take **built app dirs**: a checkout after `npm ci && npm run build`.
Use your working copies, or build any version with `prepare.js`:

```sh
node prepare.js --app server --ref main   --dest /tmp/st/server-main
node prepare.js --app client --ref latest --dest /tmp/st/client-latest   # newest release
node prepare.js --app companion --ref v1.1.0 --dest /tmp/st/module-v1.1.0
```

`--ref` takes a branch, tag or SHA, or one of two names that are looked up:
`latest` is the newest published release, and `beta` is the app's pre-release
line (its newest `beta/x.y.z` branch while that version is still ahead of the
newest release, otherwise `main`). A dest that already holds that commit is
reused.

## Running

```sh
# One pair
node interop.js --server ../../ShowTrakServer --client /tmp/st/client-latest

# One pair, with the Client run as a packaged app (after `npm run package` in
# the Client; --client is still the dir it was packaged from). This is what
# catches a native module that works from source and not from the archive.
node interop.js --server ../../ShowTrakServer --client ../../ShowTrakClient \
  --client-exe "../../ShowTrakClient/out/ShowTrak Client-darwin-arm64/ShowTrak Client.app/Contents/MacOS/showtrak-client"

# One pair, trying out "Run as Administrator" on a machine where the Client has
# no way to get administrator rights (see "Run as administrator" below)
node interop.js --server ../../ShowTrakServer --client ../../ShowTrakClient --elevation direct

# The matrix
node matrix.js --server ../../ShowTrakServer --client ../../ShowTrakClient \
  --old-server /tmp/st/server-latest --old-client /tmp/st/client-latest

# Companion modules (old ones first, then the new one)
node companion/run.js --server ../../ShowTrakServer --client ../../ShowTrakClient \
  --module ../../companion-module-showtrak-server \
  --old-modules /tmp/st/module-v1.0.0,/tmp/st/module-v1.1.0

# QLab definition(s) against a server
node qlab/check.js --server ../../ShowTrakServer \
  --ndd ../../ShowTrak-QLabNetworkDeviceDescription/showtrak-server.json
```

On Linux the apps need a display: prefix the command with `xvfb-run -a`.

Run output (sandboxes, app logs, `result.json`) goes to `e2e/work/`, or
`$ST_E2E_WORK`. It is gitignored: it holds the machine's hostname, addresses and
paths.

## Outdated Clients

With a Client older than the Server supports, `interop.js` checks what the Server does
with one: it is amber and says so, nothing it reports is kept, no script reaches it, and
it can still be told to update. With `--update-to <built client dir>` that Client then
takes its place, with everything the old one kept, and all the other checks are run on
it. `matrix.js` does that by itself.

```sh
node prepare.js --app client --ref v3.28.2 --dest /tmp/st/client-3.28.2
node interop.js --server ../../ShowTrakServer --client /tmp/st/client-3.28.2 \
  --update-to ../../ShowTrakClient
```

The download and the installer are not part of it: those need a packaged Client on
Windows or macOS.

## Run as administrator

From Server 3.38 and Client 3.32, `interop.js` also checks scripts that are set to
run as administrator. How far it gets depends on the machine it runs on:

| The machine                                               | What is checked                                                                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sudo` needs no password (CI runners, most dev boxes)     | The script really runs as root, through the Client's helper, and nothing owned by root is left in the Client's folders.                                       |
| The Client's helper is installed for the sandboxed Client | The same, with real administrator rights. On Windows that is the scheduled task the Client describes; pass `--work <dir>` so its paths stay the same per run. |
| `--elevation direct`                                      | The helper is started as the account running the check, so everything but the rights: the launch, the output, the exit code, the refusals.                    |
| Anything else                                             | The Client says it cannot, the script is refused with the reason, and it is never run without the rights.                                                     |

Every case also checks that the setting can be switched from the Script Manager,
that an ordinary script is never started by the helper, and that nothing runs as
administrator over an unencrypted connection. `--elevation direct` works for a
Client run from source only: a packaged Client ignores it.

## Remote Desktop

From Server 3.38.1 and Client 3.32.1, `interop.js` opens the client's screen in the
Server's own window and works it the way an operator would: it looks at the pixels of
the picture, and clicks and types on it. For that it has to know what is on the
client's screen, and the Server's window must not cover it, so the client gets a
display of its own:

| The machine                      | What is checked                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Linux with Xorg's dummy driver   | Everything, on a client with two monitors of different sizes.                                          |
| Linux with only Xvfb             | The same, but for the checks that need a second monitor.                                               |
| macOS, Windows, or none of these | That a session opens, shows a picture and leaves nothing running, or that it is refused with a reason. |

```sh
sudo apt-get install --no-install-recommends \
  xvfb xserver-xorg-core xserver-xorg-video-dummy x11-xserver-utils
```

Taking control needs the Client's own program, which is written in Rust and is not
part of `npm run build`: run `npm run build:native` in the Client once (`prepare.js`
does, where there is Rust). Without it those checks are skipped. The run also leaves
`remote-desktop-*.png` in its work dir: the Server's window with a live session, in
control, the client in a window of its own, and the wall (Multiview).

What it is like on a bad line is measured by hand, not in CI. The client is put into
a network namespace behind a pair of virtual interfaces that `tc netem` slows down;
no real interface is touched, and it is all removed at the end:

```sh
xvfb-run -a node remote-desktop-link.js --server ../../ShowTrakServer \
  --client ../../ShowTrakClient --lines 1000/80/1,300/150/0   # kbit/s, ms, % lost
```

## File transfers

Where both apps have it, the Remote Desktop checks also drop a folder on the client's
screen, with everything in it that a file system can hold, and compare what arrives byte
for byte. Speed, a cable that is pulled out and a slow line need the same virtual line as
above, so that is done by hand:

```sh
xvfb-run -a node file-transfer-link.js --server ../../ShowTrakServer \
  --client ../../ShowTrakClient --only speed,cut,slow,cancel --mb 1000
```

## Files

Where both apps have the Files tab, `interop.js` works in it with a real mouse and real
keys: it opens a folder made for the check, renames, makes a folder, copies, moves,
drops a folder of this machine on one of the Client, downloads one and deletes a file.
That file goes to the bin of the account, with a `HOME` in the work dir. An older Client is
only looked at: the tab says which version it takes.

Then a second client is started, with an identity of its own, and files are copied and cut
on one and pasted on the other (`lib/files-between-clients.js`).

## Services

`interop.js` also checks service monitoring where both apps have it: the Client's
services arrive, one can be monitored, and it is a fault when it is not what it
should be. On Linux, where the account has a systemd of its own, a service made for
the check is stopped and started again too, by itself and by asking the Server to
stop, start and restart it. Nothing of the machine's is touched.

## Applications

On Linux, where both apps have it, the Server also stops, starts and restarts a
program made for the check, is told that it is still open when it ignores being asked
to close, and then force stops it. An older Client is not asked anything.

## How a run is sandboxed

- The app's `dist/` is copied into the work dir first (with `node_modules` linked),
  so rebuilding the source mid-run changes nothing.
- The Server's compiled-in port is rewritten in that copy to a free one, so it never
  collides with, or adopts clients from, a real Server on 3000.
- `HOME`, `APPDATA` and Electron's `--user-data-dir` point into the work dir, so no
  real show, profile or setting is read or written.
- Adoption is seeded into the Server's database, keyed by the hardware UUID the
  Client derives (computed by the Client's own module), and the Client boots with
  an adopted profile pointing at the sandboxed Server. That works on every version
  without driving the UI.
- Everything is killed with SIGKILL (its whole process group) at the end, so no
  quit or save flow runs.

## CI

[`.github/workflows/e2e.yml`](../.github/workflows/e2e.yml) runs on Linux:

- nightly against `main` of every repo, paired with the latest releases;
- on every push that changes `e2e/`;
- by hand (Actions -> E2E -> Run workflow) with any refs;
- from the Server and Client release workflows (`workflow_call`), with the commit
  being released, so a release that breaks an older install is not published.
  A pre-release is paired with the other app's pre-release line (`beta`), a
  stable release with the other app's `main`; both are also paired with the
  latest releases.

A failed run uploads the app logs and `result.json` files as an artifact.

## Adding checks

- Keep new checks version-aware: gate them on `U.atLeast(version, 'x.y.z')` and
  `checks.skip(...)` older versions, rather than failing them.
- A check that changes a script waits for the Server to deploy it again
  (`executions.untilDeployed` in `lib/executions.js`) before it asks for a run.
  That deployment follows the change by about half a second and clears every
  finished execution from the Server's list, so a run asked for just before it
  can end and disappear without the Server ever reporting it. A run that gets no
  result within 30 s is reported with every list the Server pushed meanwhile and
  what both apps logged.
- The Companion scenario's `new` checks track `companion-module-showtrak-server`
  `main`. When the module gains a feature, add its checks to
  `companion/scenario.mjs` in the same change.
- Do not name files `*.test.js` or put them in a `test/` folder: the apps check this
  repo out as `shared/`, and ShowTrak Client's `node --test` would pick them up.
  Files here are also linted and format-checked by ShowTrak Server, which lints
  `shared/` with its own rules.
