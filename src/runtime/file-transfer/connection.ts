// Getting a connection for a transfer: an HTTP upgrade on the server's own port, which
// leaves both ends with the bare encrypted connection.
import http from 'http';
import https from 'https';
import type { Duplex } from 'stream';
import type { ConnectionOptions } from 'tls';

export const FILE_TRANSFER_STREAM_PATH = '/files/stream';
const UPGRADE = 'showtrak-files';
const CONNECT_TIMEOUT_MS = 10_000;

function Bare(Socket: Duplex, Head: Buffer): Duplex {
  // What was read together with the answer belongs to the stream.
  if (Head.length) Socket.unshift(Head);
  // A lost connection is found out from its silence (./link), not from a timer of HTTP's.
  const Plain = Socket as Duplex & {
    setTimeout?(Ms: number): void;
    setNoDelay?(On: boolean): void;
  };
  Plain.setTimeout?.(0);
  Plain.setNoDelay?.(true);
  return Socket;
}

/** The client's side: connect with the token it was given. */
export function DialFileStream(Options: {
  Address: string;
  Port: number;
  Token: string;
  /** What holds the connection to the one certificate. */
  Tls: ConnectionOptions;
  Signal?: AbortSignal;
}): Promise<Duplex> {
  return new Promise((Resolve, Reject) => {
    const Request = https.request({
      ...Options.Tls,
      host: Options.Address,
      port: Options.Port,
      path: FILE_TRANSFER_STREAM_PATH,
      agent: false,
      timeout: CONNECT_TIMEOUT_MS,
      signal: Options.Signal,
      headers: {
        Connection: 'Upgrade',
        Upgrade: UPGRADE,
        Authorization: `Bearer ${Options.Token}`,
      },
    });
    Request.on('upgrade', (_Response, Socket, Head) => Resolve(Bare(Socket, Head)));
    Request.on('response', (Response) => {
      Response.resume();
      Request.destroy();
      Reject(new Error(`The server refused the connection (${Response.statusCode})`));
    });
    Request.on('timeout', () => Request.destroy(new Error('The server did not answer')));
    Request.on('error', Reject);
    Request.end();
  });
}

/** The token an upgrade request brings, or null when it is not one of these. */
export function FileStreamToken(Request: http.IncomingMessage): string | null {
  if (String(Request.headers.upgrade).toLowerCase() !== UPGRADE) return null;
  return /^Bearer ([0-9a-f]{64})$/.exec(Request.headers.authorization ?? '')?.[1] ?? null;
}

/** The server's side: say yes to an upgrade whose token was found to be good. */
export function AcceptFileStream(Socket: Duplex, Head: Buffer): Duplex {
  Socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${UPGRADE}\r\n\r\n`
  );
  return Bare(Socket, Head);
}
