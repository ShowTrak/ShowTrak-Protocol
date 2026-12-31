# Which Clients a Server supports

A ShowTrak Server supports the newest minor version of ShowTrak Client and the
two before it. While 3.32 is the newest, that is 3.32, 3.31 and 3.30. The oldest
of them is the Server's **minimum Client version**.

The rule is about ShowTrak Client only. SDK apps (integrated clients), the
Companion module and show files or databases from older Servers are not covered:
those keep working, whatever their age.

## Where it is written down

| Where                                                 | What for                                      |
| ----------------------------------------------------- | --------------------------------------------- |
| `update-requirements.json` in the Server's repository | Published with each release                   |
| `src/common/client-support.ts` in the Server          | What the running Server goes by               |
| `electron-release.yml` here, the preflight job        | Refuses a Server release that breaks the rule |

A Server test checks that the first two say the same.

## Raising it

When the first Client of a new minor version comes out, the next Server release
has to move up with it (a stable Server goes by stable Clients, a pre-release by
all of them). The release workflow refuses the Server until it does and says
which version to write. Change both files. Then code in the Server that only
exists for the Clients that dropped out can go.

## What a Server does with an older Client

- It shows as **Outdated**, in amber. Nothing it reports is used, and nothing is
  sent to it except an update.
- It can be updated in the two ways it always could: from its own internet
  connection (Check for Updates), or from the Server (Update Manager).
- An installed Server will not update itself to a release that would leave a
  connected Client behind: Software Update lists the ones to update first.

## The part of the protocol that never changes

An outdated Client can only be updated if it and the Server still understand
each other that far. So this part stays as it is for every Client from 3.4.0 on,
and only ever gains optional fields:

- the connection itself: the `UUID` handshake query on port 3000, plain and
  encrypted;
- from the Client: `Heartbeat` with `Version`, `SystemInfo`,
  `AdoptionHeartbeat`, and `ScriptExecutionResponse` and
  `ScriptExecutionProgress` for the progress of an update;
- to the Client: `Adopt`, `UpdateSoftware`, and `UpdateSoftwareFromLAN` with
  `FeedPath` and `ReleaseVersion`;
- the HTTP folder the Server serves a downloaded Client release from.

The end-to-end checks (`e2e/`) connect as an outdated Client to test it.
