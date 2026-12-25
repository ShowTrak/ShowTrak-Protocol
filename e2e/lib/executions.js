'use strict';
// The script executions a server reports, as an /sdk subscriber hears of them.
//
// The server pushes its whole list whenever a row changes, and a later list can
// lack a row an earlier one had: a deployment of the scripts (one follows every
// change to a script by itself, about half a second later) clears every row
// that has finished. A finished row can be the newest list for as little as
// 150 ms, so a check that looks at the newest list every 200 ms can miss a
// run it asked for: a refused run is finished the moment it is queued. Every row
// is therefore kept here as it was last pushed, and the lists themselves for
// the day a check has to say what it saw.
const U = require('./util');

// The name the server gives the row of a script deployment to one client.
const DEPLOYMENT = 'Deploying Scripts';

// How many pushed lists are kept for timeline(). A whole run pushes a few
// hundred.
const KEPT = 500;

const scriptOf = (row) => (row.Script && (row.Script.ID || row.Script.Name)) || '?';

class Executions {
  constructor() {
    this.rows = new Map(); // RequestID -> the row as it was last pushed
    this.pushes = []; // { at, rows: ['<script> <status>'] }, the newest KEPT
  }

  // One UpdateScriptExecutions payload.
  record(list, at = Date.now()) {
    if (!Array.isArray(list)) return;
    const rows = list.filter((row) => row && row.RequestID);
    for (const row of rows) this.rows.set(row.RequestID, row);
    this.pushes.push({ at, rows: rows.map((row) => `${scriptOf(row)} ${row.Status}`) });
    if (this.pushes.length > KEPT) this.pushes.shift();
  }

  // The first row, as it was last pushed, that passes the test.
  find(test) {
    for (const row of this.rows.values()) if (test(row)) return row;
    return undefined;
  }

  // Waits for such a row. Null when there is none after timeoutMs.
  until(test, timeoutMs, intervalMs = 100) {
    return U.poll(() => this.find(test), timeoutMs, intervalMs);
  }

  // Waits for the deployment that follows a change to a script (made at
  // `since` or later) to finish on one client, and hands back its row.
  //
  // A run asked for while that deployment is still to come can finish and be
  // cleared by it before the server has pushed the row even once: the server
  // sends at most one list every 150 ms, the newest. Nobody listening can know
  // of such a run, so a check that changed a script waits here before it asks
  // for the next run.
  untilDeployed(uuid, since, timeoutMs = 20000) {
    return this.until(
      (row) =>
        row.Internal === true &&
        scriptOf(row) === DEPLOYMENT &&
        row.Status !== 'Pending' &&
        !!row.Client &&
        row.Client.UUID === uuid &&
        !!row.Timer &&
        row.Timer.Start >= since,
      timeoutMs
    );
  }

  // The lists pushed since `since`, one line each with the time it arrived: what
  // a check that found no row has to show for it.
  timeline(since) {
    return this.pushes
      .filter((push) => push.at >= since)
      .map((push) => `${U.clock(push.at)}  ${push.rows.join(', ') || '(empty list)'}`);
  }
}

module.exports = { Executions };
