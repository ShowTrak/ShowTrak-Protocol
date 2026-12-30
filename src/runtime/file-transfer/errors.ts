// What went wrong with one file, for the person who sent it.
const SENTENCES: Record<string, string> = {
  EACCES: 'Permission denied',
  EPERM: 'Permission denied',
  EROFS: 'The disk is read-only',
  ENOENT: 'It is no longer there',
  EBUSY: 'Another program is using it',
  ETXTBSY: 'Another program is using it',
  ENAMETOOLONG: 'Its name is too long',
  EFBIG: 'It is too large for the disk',
  EIO: 'The disk could not be read or written',
  EMFILE: 'Too many files are open',
  ENFILE: 'Too many files are open',
  ENOSPC: 'The disk is full',
  EDQUOT: 'The disk is full',
};

/** One of ours: its message is already for people. */
export class FileProblem extends Error {}

export function ExplainFileError(Err: unknown): string {
  if (Err instanceof FileProblem) return Err.message;
  const Code = (Err as NodeJS.ErrnoException | null)?.code ?? '';
  return (
    SENTENCES[Code] ??
    (Code ? `It could not be transferred (${Code})` : 'It could not be transferred')
  );
}

export const IsDiskFull = (Err: unknown): boolean =>
  ['ENOSPC', 'EDQUOT'].includes((Err as NodeJS.ErrnoException | null)?.code ?? '');
