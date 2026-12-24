// ShowTrak Flow: the Web UI's Socket.IO wire, between the app
// (src/Modules/WebUI) and the browsers that open it.
//
// The page is cached by its service worker, so it can be older or newer than
// the host answering it: a browser must normalise every payload.

/** What a browser is told on connecting, and again when the passcode changes. */
export interface WebUIHello {
  Name: string;
  Version: string;
  PasswordProtection: boolean;
  /** Already admitted: no passcode is needed (or the browser signed in on this socket). */
  Authed: boolean;
}

/**
 * A sign-in ('auth:login'): the 4-digit passcode, or the token an earlier
 * sign-in returned. The host reads only a string `password`; anything else is
 * not a passcode.
 */
export type WebUILoginRequest = { password: string } | { token: string };

/**
 * The answer to a sign-in. `token` is returned while a passcode is in force;
 * keep it instead of the passcode. A wrong token is answered
 * 'invalid_password' too, and is not counted as a guess.
 */
export type WebUILoginResult =
  | { ok: true; token?: string }
  | { error: 'invalid_password' }
  | { error: 'rate_limited'; retryAfterMs: number };

/** Events the host sends to Web UI browsers. */
export interface WebUIServerToClientEvents {
  hello: (hello: WebUIHello) => void;
  /** How many browsers are signed in. */
  'clients:count': (payload: { count: number }) => void;
}

/** Events Web UI browsers send to the host. */
export interface WebUIClientToServerEvents {
  'auth:login': (credentials: WebUILoginRequest, ack: (result: WebUILoginResult) => void) => void;
}
