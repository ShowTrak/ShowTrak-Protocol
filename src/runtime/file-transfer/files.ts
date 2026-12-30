// The disk as it is. In Electron, `fs` shows an .asar file as a folder with things in
// it, and most of the apps one might send have such a file.
import fs from 'fs';

const Plain =
  'electron' in process.versions ? (require('original-fs') as unknown as typeof fs) : fs;

export const LocalFiles = Plain.promises;
