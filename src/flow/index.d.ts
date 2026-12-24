// @showtrak/protocol/flow: ShowTrak Flow's process-boundary contracts.
//
//   import type { FlowAPI, SceneView, InvokeChannel } from '@showtrak/protocol/flow';
//
// Separate from the package root because Flow's names overlap the Server's
// (SettingView, PreloaderAPI ... are different shapes in each app). Types only:
// the channel lists, constants and normalisers that go with them are runtime
// code and stay in the Flow repo, checked against these. The plumbing every app
// shares is re-exported from app.d.ts, and the alert rule shapes Flow has in
// common with ShowTrak Server from views.d.ts, so Flow needs one import path.

export type {
  AppMode,
  AppUpdateInfo,
  AppUpdateState,
  AppUpdateStatus,
  AssertTrue,
  ChannelListCheck,
  Failure,
  Ok,
  Result,
  ResultTuple,
  SettingDefinition,
  SettingGroup,
  SettingScope,
  SettingValue,
  ShowFileInfo,
  ShowFileOpenOutcome,
  ShowFileRequest,
  ShowFileRequestSource,
  ShowFileUpgrade,
  SquirrelPackage,
  Unsubscribe,
  UpdateChannel,
} from '../app';
export type {
  AlertActionSettingField,
  AlertActionType,
  AlertRuleActionView,
  AlertRuleScope,
  AlertRuleView,
  AlertTriggeredEvent,
  AlertTriggerType,
  ShowTrakAlert,
} from '../views';
export * from './api';
export * from './show';
export * from './webui';
