// Names from another machine, made into names that are safe and possible on this one.
import { TransferProtocolError } from './link';

const MAX_PATH_CHARS = 8192;
const WINDOWS_FORBIDDEN = /[<>:"\\|?*\p{Cc}]/gu;
// With or without an extension, these are devices.
const WINDOWS_RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;

/** The parts of a path as it was sent. Throws for one that leads anywhere else. */
export function SentParts(Sent: unknown): string[] {
  if (typeof Sent !== 'string' || !Sent || Sent.length > MAX_PATH_CHARS || Sent.includes('\0')) {
    throw new TransferProtocolError('Bad path');
  }
  const Parts = Sent.split('/');
  if (Parts.some((Part) => !Part || Part === '.' || Part === '..')) {
    throw new TransferProtocolError('Bad path');
  }
  return Parts;
}

/** The name a file gets here. The same, unless Windows cannot have it. */
export function LocalName(Name: string, Platform: NodeJS.Platform = process.platform): string {
  if (Platform !== 'win32') return Name;
  let Local = Name.replace(WINDOWS_FORBIDDEN, '_').replace(/[. ]+$/, (End) =>
    '_'.repeat(End.length)
  );
  if (WINDOWS_RESERVED.test(Local)) Local = `_${Local}`;
  return Local;
}

/** `Report.pdf` as `Report (2).pdf`, for when there is one already. */
export function NumberedName(Name: string, Number: number): string {
  if (Number < 2) return Name;
  const Dot = Name.lastIndexOf('.');
  if (Dot <= 0) return `${Name} (${Number})`;
  return `${Name.slice(0, Dot)} (${Number})${Name.slice(Dot)}`;
}

/**
 * Whether a link in this folder of the transfer stays inside it. `..` only counts at the
 * front: after a folder that is itself a link it would lead somewhere else than it says.
 */
export function LinkStaysInside(FolderParts: string[], Target: unknown): Target is string {
  if (typeof Target !== 'string' || !Target || Target.length > MAX_PATH_CHARS) return false;
  if (/[\0\\:]/.test(Target) || Target.startsWith('/')) return false;
  const Parts = Target.split('/').filter((Part) => Part && Part !== '.');
  const Up = Parts.findIndex((Part) => Part !== '..');
  const Ups = Up === -1 ? Parts.length : Up;
  if (Parts.slice(Ups).includes('..')) return false;
  return Ups <= FolderParts.length;
}
