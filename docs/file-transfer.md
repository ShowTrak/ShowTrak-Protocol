# File transfer: the stream connection

How files and folders travel between ShowTrak Server and a client, in either
direction. The types are in `src/file-transfer.d.ts`, which also explains how a
transfer is asked for over the client's main connection. Both ends run the same code,
`src/runtime/file-transfer`; an app gets it with
`require('@showtrak/protocol/file-transfer')`, on the first transfer and not before.

## Using it for something new

A transfer is for a purpose. To move files for another feature:

1. Add its name to `FileTransferPurpose`, and to the server's validator
   (`IPCValidation/file-transfer-validators`) when a window may ask for it.
2. Client: `FileTransfer.AddPurpose(name, allows)` in `Modules/FileTransfer/purposes`.
   It is asked every time, with the direction and whether the connection is encrypted.
3. Server: `FileTransferManager.AddPurpose(name, { Label, Block })` in
   `Modules/FileTransferManager/purposes`. Then `Prepare` and `Start` to send, `Fetch`
   to get files from a client, `Watch` to show them, `Cancel`.

Above all of them is File Management in the client's config window. It is off
until somebody at the machine switches it on. While it is off, the client takes part in nothing, whatever a purpose allows, and says `Disabled` to the
server.

What the receiving machine does with the files is up to whoever starts the transfer:
`reveal` them in the file browser, `open` a single file with its own program, or
`nothing`.

Where they end up is a `FileDestination`. There are two: `TemporaryPlace`, a new folder for
every transfer, and `FolderPlace`, a folder that is there already. The purpose
`remote-desktop` uses the first. `files` uses the second and names the `Folder` and what to
do about `Conflicts` in its `FileTransferStart`: it is the way files come and go in the
Files tab (`docs/file-browser.md`).

## From one client to another

The server stands in the middle. It asks the one that has the files as it does for a
download (`to-server`, with `Sources`), the other as for an upload (`to-client`, with
`Folder` and `Conflicts`), under one `TransferID`, and `FileRelay` joins the two
connections. Neither client can tell, so an older one with the Files tab can take part.

- What comes in on one connection goes out on the other as it is. Nothing is written to
  the server's disk, and it holds 4 MB at most: when the receiver is slower, the sender
  waits.
- It only looks at `offer`, `progress`, `done` and `stop`, to say how far it is.
- When either connection is lost it hangs up on the other as well, and asks for both
  again. The ends then go on from where the receiver was, as they always do.
- A client takes part in one transfer at a time: one between two waits until it is the
  next for both.

On the server that is `FileTransferManager.Carry`. The view of such a transfer has
`Between`, with both clients; its `UUID` is the one that receives.

## Opening

1. The server sends `FileTransferStart` with a random token (32 bytes, hex). It keeps
   the token for 20 seconds, good for one connection.
2. The client connects to the server's own port over TLS, accepts the pinned
   certificate and nothing else, and asks for `GET /files/stream` with
   `Connection: Upgrade`, `Upgrade: showtrak-files` and `Authorization: Bearer <token>`.
3. The server answers 101, or 401 for a token it does not know and 400 for a connection
   that is not encrypted. After the 101 the connection carries frames, both ways.

It is not a WebSocket. Masking every byte costs more than encrypting it does.

## Frames

| Bytes | What                             |
| ----- | -------------------------------- |
| 0     | Kind: 1 a message, 2 file data   |
| 1-4   | Length of the rest, unsigned, BE |
| 5-    | The rest                         |

A message is a JSON object of at most 4 MB, typed `FileTransferMessage`. Data is the
number of the file (4 bytes), the position in it (8 bytes) and up to 1 MB of what is
there. Both numbers are big endian. A frame of another kind, or one that is too long,
ends the transfer.

## Order

| Sender                               | Receiver                               |
| ------------------------------------ | -------------------------------------- |
| `offer`: how many files, how much    |                                        |
|                                      | Checks the free space, makes a folder. |
|                                      | `accept`: what it has already          |
| `entries`: the list, in pieces       |                                        |
| Data, file after file, in list order | `progress`, ten times a second         |
| `skip`: this file cannot be read     |                                        |
| `end`                                |                                        |
|                                      | `done`: what arrived                   |

One `offer` and one `accept` on each connection, in that order. Another ends the
transfer.

A file is only sent as it was listed. When its size or its modification time is another
one, as it is opened or once all of it was read, the sender says `skip` and it counts as
failed: a file that somebody saves meanwhile never arrives as parts of two versions. The
server counts again before it sends when the first count is more than 5 seconds old.

Nothing waits for an answer between `accept` and `done`, so many small files travel as
fast as one large one. TCP itself holds a sender back: a receiver with more than 32 MB
that is not written yet stops reading.

Either end can send `stop` at any time, with a reason. The receiver then removes what
it had.

## A connection that is lost

Each end sends `ping` when it has said nothing for 3 seconds, and takes a connection for
lost that was silent for 12. Both keep what they have. The server asks the client again
at once, or after 2 seconds when nothing arrived over the connection before, and then
every 2 seconds: for 30 seconds at the start of a transfer, and for 10 minutes without
progress once one was under way. On the new connection the sender makes the same `offer`, and `accept`
says how many entries the receiver has and up to which byte of which file. The sender
goes on from there.

The client remembers a transfer that is over for longer than the server asks: the word
that everything arrived can get lost as well.

A client that was restarted no longer knows the transfer, and refuses it for good.

## What a receiver holds to

- What is listed never adds up to more files, folders or bytes than was offered: the free
  space was checked for that.
- It makes a folder of its own for every transfer, and only ever creates new files and
  folders below it. Nothing is overwritten. `FolderPlace` moves them from there into the
  folder they are for, once everything arrived: what was there is only touched then, and
  not at all by a transfer that is cut off.
- Names are taken apart and checked, one by one: no `..`, no absolute paths, no
  separators. What this system cannot have in a name is replaced, and two names that
  come out alike get a number.
- Links are made last, so that nothing is written through one, and only when they point
  at something in the same transfer.
- It leaves the disk 5 % free, or 500 MB where that is less. That is checked before the
  first file and after every loss.
- Large files are flushed to the disk while they come in. Otherwise hundreds of
  megabytes wait in memory, and an app that saves a setting meanwhile is held up until
  they are written, which can take long enough for a client to look offline.

`TemporaryPlace` puts the folders in `<app> Files` in the system's temporary folder, one
for every transfer, named after the date and time. While a transfer is not complete, a
hidden file beside its folder says so. Those that were cut off are removed when the app
starts. Complete ones stay until the system or the user clears them.
