# The files of a client

How ShowTrak Server looks through the files of a client and works with them there: the
Files tab. The types, and what each request is for, are in `src/file-browser.d.ts`. Files
that come or go are transfers (`docs/file-transfer.md`) with the purpose `files`.

## Who may

- Over an encrypted connection only.
- Only while File Management is allowed in the client's config window. The client says so
  with `Browse` in `FileTransferAvailability`, and checks it again for every request.
- Only from a window of ShowTrak Server, never from the Web UI: what is sent are files of
  that machine.

The client does everything as the user that is signed in. Where that user may not and the
administrator helper is installed, the helper does it. Without one, what cannot be opened
has the flag `x` and is shown grey; with one it has the flag `a` instead.

## Asking

`FileRequest` is acknowledged with its `FileReply`. The server waits up to a minute: a
share that is gone takes half of that to say so, and macOS may ask the user first.

A listing of more than about 200,000 characters comes in pages. The server asks for the
next one `From` where the last ended, with the `Stamp` as `Unless`. If the client no longer
has that listing, the server begins again.

The stamp also makes looking again cheap: the server's window asks every few seconds with
the stamp it has, and `Same` is the answer as long as nothing changed. It only asks while
somebody looks at the tab.

macOS keeps the Desktop, Documents and Downloads folders, other disks, shares and cloud
drives from every app until somebody at the machine says yes. The client has it ask when
File Management is switched on, and says in its config window which of the three folders
were refused.

## Jobs

Copying, moving and deleting on the client. `FileJobStart` is acknowledged when the job is
taken. Then `FileJobProgress` says how far it is, ten times a second at most, and how it
ended. `FileJobCancel` stops it: files that are complete stay, a half-written one goes.

A job belongs to the client. It goes on when the connection is lost, and the client says
where every job stands as soon as there is a connection again. A server that hears nothing
of one within 5 seconds of that takes it for lost with a restart of the client.

`delete` moves things to the Recycle Bin or Trash. What cannot go there is left alone and
named in `NotBinned`; the server asks its user again, and sends a second job with
`Forever`.

## From one client to another

Files copied or cut on one client and pasted on another are not a job but a transfer
(`docs/file-transfer.md`). What was cut goes to the Recycle Bin or Trash of the client it
came from, once all of it arrived. What cannot go there is deleted for good, without
another question. When anything is missing on the other side it all stays, and when
something cannot be deleted the server says so.

## The program

The client starts `showtrak-desktop files` (`native/remote-desktop` in ShowTrakClient) with
the first request and ends it after a minute without one. The administrator helper starts a
second one, only when it is needed.
