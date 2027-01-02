# Remote Desktop: the stream connection

How the client's picture source and ShowTrak Server talk during a live session.
The types are in `src/remote-desktop.d.ts`, which also explains how a session is
opened over the client's main connection.

## Opening

1. The server sends `RemoteDesktopOpen` with a random token (32 bytes, hex). It
   keeps the token for 20 seconds, good for one connection.
2. The client starts its picture source, which connects to
   `wss://<server address>:<server port>/remote-desktop/stream` with
   `Authorization: Bearer <token>`. It accepts the pinned certificate, byte for
   byte, and nothing else. No WebSocket compression.
3. The server answers 101, or 401 for a token it does not know and 400 for a
   connection that is not encrypted.
4. The source sends `config`, then `state` (Windows), then a key frame. The first picture arrives within 20 seconds of connecting (10 on macOS and Linux), or the session ends. `state` comes again whenever it changes; its `elevated` says that a program running as administrator is in front, which takes no input from a plain session.

A client can be sent `RemoteDesktopOpen` for another monitor while the first is
still opening: it sees Open A, Close A, Open B. A `Display.SessionID` that no
longer exists is refused rather than guessed at from the number.

## Messages

Text messages are JSON, one object each, typed `RemoteDesktopSourceMessage` (to the
server) and `RemoteDesktopSinkMessage` (to the source). A message whose `type` is
not known is ignored, in both directions. A text message is at most 256 KB.

Binary messages go to the server only and carry one frame:

| Bytes | What                                                            |
| ----- | --------------------------------------------------------------- |
| 0     | Kind: 1                                                         |
| 1     | Flags: bit 0 set when decoding can start here (a key frame)     |
| 2-3   | Reserved, 0                                                     |
| 4-7   | Sequence number, unsigned, big endian, from 1, one up per frame |
| 8-15  | Time of capture in microseconds, unsigned, big endian           |
| 16-   | The H.264 access unit, Annex B                                  |

Every key frame carries its SPS and PPS. There are no B-frames, and frames are never
reordered. The sequence number rises by one for the whole connection, through
preset changes too; a frame before the first `config`, or out of sequence, ends
the session. The mouse pointer is part of the picture. A frame is at most
8 MB. A new `config` is sent before the first frame it applies to (the size
changed, the encoder was replaced), and that frame is a key frame.

## Pace

The operator's window acknowledges every frame as it gives it to the display or
throws it away (`ack`). `seq` covers every frame up to it. A source has at most
`max(3, ceil(fps * 0.4))` frames unacknowledged. When it has that many, or its
socket still holds more than one frame unsent, it skips the capture and does not
compress anything: a frame that was compressed is always sent, so nothing ever has
to be repaired with a key frame, and an old picture is never delivered late.

A source sends nothing while the picture does not change. When it stops changing
it sends the same picture a few more times over about a second, starting one frame
interval later, so that the compression settles and text is crisp, and then stops.

The ceiling is an average: a source may run about one second ahead of it (a key
frame of a busy screen is large) and then waits until it is back under.

A source also limits the bytes on their way: no more than about 400 ms of what the
link has been seen to carry, and never less than 16 KB. One frame may always be on
its way, however large. Without this a slow link collects seconds of old pictures
while the count of frames is still within its limit.

With `auto` the Server may start at `minimal` and change the preset right after the
first frame, so a source must take a new preset at any moment of a session.

`rate` holds a source to fewer frames than its preset has, or with null no longer. The
size and the bandwidth stay as they are, and the newest picture is what is sent when a
frame is due. The Server uses it for a session that is not being worked with: 5 a second
in a window that is not the selected one, one every 2 seconds in a window nobody can see.
When it is lifted, the picture as it is then comes at once.

| Preset     | Shown as | Fits in   | Frames/s | Ceiling    |
| ---------- | -------- | --------- | -------- | ---------- |
| `sharp`    | High     | 2560x1440 | 30       | 8 Mbit/s   |
| `balanced` | Medium   | 1920x1080 | 20       | 3 Mbit/s   |
| `low`      | Low      | 1280x720  | 10       | 800 kbit/s |
| `minimal`  | Very Low | 960x540   | 4        | 300 kbit/s |

The picture keeps the monitor's shape, is never enlarged, and has an even width
and height. A portrait monitor fits in the same box turned on its side.

`auto` exists only on the server, which moves the preset.

A session can move from one of the server's windows to another. The source is not
told: it sees its frames acknowledged and is asked for a key frame.

Both ends send a WebSocket ping every 5 seconds and hang up after 15 seconds
without hearing anything.

## Control

A session starts showing the screen only. `control` with `on: true` asks for
control; the source answers with `control` saying whether it has it. Input that
arrives while it does not is dropped. The client's own preference decides, not the
server: a source is told by its client whether control is allowed, and letting go
of it, the end of the session and the end of the connection all release every key
and button held down.

Positions are fractions of the monitor being shown, so the pointer cannot leave
it. Keys are physical keys (`KeyboardEvent.code`), so the client's keyboard layout
decides what they type.

## The native program

`showtrak-desktop` (ShowTrakClient, `native/remote-desktop`) is the part Electron
cannot be. It reads JSON lines on its standard input and writes JSON lines on its
standard output. It ends when its input does.

- `showtrak-desktop input` (macOS, Linux): replays input for the Client's own capture
  host. The first line is
  `{"t":"init","bounds":{"x","y","width","height"}}`, the monitor in the system's
  own input coordinates. Then `{"t":"input","events":[...]}` and `{"t":"release"}`.
- `showtrak-desktop watch` (Linux on X11): says when a monitor changes, so that a
  capture can rest while it does not. Each `{"t":"watch","bounds"}` (`bounds` as for
  `input`) is answered with `{"t":"watching"}` and then, once, with `{"t":"changed"}`: the
  next time anything is drawn on that monitor, or the mouse moves on it or changes its
  shape. After that nothing is reported until it is asked again. The Client starts it
  when the screen first comes to rest, and it goes with the session. Without it, or once
  it has stopped, the capture never rests. Nothing of this reaches the server.
- `showtrak-desktop session` (Windows, macOS): the whole picture source. The first line is
  `{"t":"start","url","token","certificate","bounds","preset","allowControl"}`
  (`certificate` is PEM, `bounds` physical pixels on the virtual desktop, and points on macOS). Then `{"t":"allow-control","on"}` and `{"t":"stop","reason"}` (`reason` is optional). The Client's own capture host (Linux, and a Mac without this program) takes the same messages, with the Electron display id as `display` in `start`.
- `showtrak-desktop session --service` (Windows): the same to its caller, run by the
  desktop service instead, which can also show UAC prompts and the lock screen. When the service is missing, does not answer or holds another certificate, it falls back to a plain session and says so on standard error.
- `showtrak-desktop release` (Windows, macOS): lets go of every key and button that is down. The Client runs it when a session ended without its `exit` line.
- `showtrak-desktop service install --certificate-file <pem> --user <sid>`, `service uninstall` and `service status` (Windows). `status` needs no rights and prints one line: `t`, `state` (`installed` or `not-installed`), `version`, `programVersion`, `certificateSha256`, `user`, `running`.

Exit codes: 0 done, 1 failed, 2 wrong arguments, 5 no administrator rights.

Both kinds of session answer with `{"t":"connected"}` and at the end
`{"t":"exit","reason","error"}`. In between, once a second while it grows,
`{"t":"traffic","received","sent"}` says how many bytes the connection has carried so
far: it is not one of the client's own, and the client shows its traffic. Anything on standard error is for the log.

The desktop service runs as the system account, so it does not trust its caller. It
connects only to a server that holds the certificate recorded when the service was
installed (readable by all, writable by administrators), whatever certificate the
request names, and it takes input from that connection alone. Its program is a
copy in Program Files, because the client's own folder can be written by the user.
