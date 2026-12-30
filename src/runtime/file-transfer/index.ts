// Files and folders streamed from one ShowTrak app to another (docs/file-transfer.md).
//
// The app decides who may transfer what, opens the connection, and shows the
// progress. In between:
//
//   const Sender = new FileSender(ScanSources(Paths), Hooks);      // this end sends
//   const Receiver = new FileReceiver(TemporaryPlace(...), Hooks); // or receives
//   Sender.Attach(Connection);   // and again after every OnDetached
//   new FileRelay(Hooks)         // or stands between two others (./relay)
export { ScanSources, type FileManifest } from './scan';
export { FileSender } from './sender';
export { FileReceiver, type FileDestination, type ReceivedItem } from './receiver';
export { FileRelay, type RelayEnd } from './relay';
export {
  ClearAbandonedTransfers,
  FolderPlace,
  TemporaryPlace,
  type PickedFolder,
  type TemporaryFolder,
} from './place';
export { MAX_PROBLEMS } from './scan';
export { ExplainFileError, FileProblem } from './errors';
export { FreeSpace, SpaceNeeded, SpaceShortfall } from './disk';
export {
  FILE_TRANSFER_STREAM_PATH,
  AcceptFileStream,
  DialFileStream,
  FileStreamToken,
} from './connection';
export type { TransferHooks, TransferOutcome } from './link';
