// ShowTrak Flow: the contract between its main process and its desktop
// renderer. The IPC channels (what each takes and answers, what each push
// carries), and `window.API` as the preload bridges expose it.
//
// The channel lists themselves are runtime values and stay in the Flow repo
// (INVOKE_CHANNELS / PUSH_CHANNELS in src/common/api.ts, and the copies the
// sandboxed preload inlines). Check each against the unions here, both ways:
//
//   type _InvokeComplete = AssertTrue<ChannelListCheck<InvokeChannel, typeof INVOKE_CHANNELS>>;
//   type _PushComplete = AssertTrue<ChannelListCheck<PushChannel, typeof PUSH_CHANNELS>>;

import type {
  AppMode,
  AppUpdateStatus,
  ResultTuple,
  Setting,
  SettingGroup,
  SettingType as AnySettingType,
  SettingValue,
  ShowFileOpenOutcome,
  ShowFileRequest,
  ShowFileUpgrade,
  Unsubscribe,
} from '../app';
import type {
  AlertActionType,
  AlertRuleView,
  AlertTriggeredEvent,
  AlertTriggerType,
  ShowTrakAlert,
} from '../views';
import type {
  ChatMessageView,
  ChatRoomPatchView,
  ChatRoomRef,
  ChatRoomType,
  ChatRoomView,
  FlagPatchView,
  FlagView,
  FlowGroupView,
  FlowPatchView,
  FlowView,
  GroupPatchView,
  QueueGroupView,
  QueueMoveView,
  RemoteUserPatchView,
  RemoteUserView,
  ScenePatchView,
  SceneView,
  ShowColourPatchView,
  ShowColourView,
} from './show';

// ---- View models ------------------------------------------------------------

/** What `GetConfig` answers (the main window and the splash window both ask). */
export interface AppConfigView {
  Application: { Name: string; Version: string };
  /** Node's `process.platform`. */
  Platform: string;
  IsPackaged: boolean;
}

/** The external pages the app can open in the default browser. */
export type ExternalLink = 'discord' | 'website' | 'github';

/**
 * The setting types ShowTrak Flow uses. It has no PASSWORD settings: its one
 * secret, the Web UI passcode, is a STRING setting.
 */
export type SettingType = Exclude<AnySettingType, 'PASSWORD'>;

/** A setting as the renderer receives it (`GetSettings`, `Settings:Updated`). */
export interface SettingView extends Setting<SettingType> {
  /**
   * Edited with an explicit Save button rather than applied as typed: network
   * settings, where every keystroke would otherwise rebind a socket.
   */
  RequiresSave: boolean;
}

/** A settings group as the renderer receives it. Flow groups have no ShowWhen or Parent. */
export type SettingGroupView = Pick<SettingGroup, 'Name' | 'Title'>;

/** What the title bar shows about the open show file. */
export interface ShowFileStateView {
  FilePath: string | null;
  Unsaved: boolean;
  /** Goes up each time another show is loaded (open, new, a declined upgrade). */
  Generation: number;
}

/**
 * An upgrade the operator accepted (Show:ResolveUpgrade): the original was
 * copied to BackupPath, then the file was upgraded (or, when it is the show
 * already open, is upgraded by its next save).
 */
export interface ShowFileUpgradeAcceptedView {
  FilePath: string;
  BackupPath: string;
}

/**
 * An upgrade the operator declined (Show:ResolveUpgrade). The file is left
 * untouched. Cleared: the working show was cleared, as it is when the declined
 * file was the show left open last session (the renderer then starts a new
 * show file); otherwise the show already open stays open.
 */
export interface ShowFileUpgradeDeclinedView {
  Cleared: boolean;
}

/** Fields an alert rule create or update may carry; the main process checks them. */
export type AlertRulePatchView = Partial<
  Pick<AlertRuleView, 'Title' | 'TriggerTypes' | 'TriggerConfig' | 'Actions' | 'Enabled'>
>;

/** A sound an alert plays: one of the built-in ones, by name. */
export interface AlertSoundView {
  Name: string;
  /** A percentage, 0-100. */
  Volume: number;
}

export interface ServiceStatus {
  Enabled: boolean;
  Running: boolean;
  Host: string | null;
  Port: number | null;
}

/** The OSC listener and the Web UI, as the status bar shows them. */
export interface ServicesStatusView {
  OSC: ServiceStatus;
  WebUI: ServiceStatus & {
    /** http:// addresses the Web UI can be opened at from another device. */
    URLs: string[];
    /** Browsers signed in. */
    Clients: number;
  };
}

/** One entry of the OSC reference. */
export interface OscRouteView {
  Path: string;
  Title: string;
}

/** One entry of the About modal's dependency list. */
export interface DependencyView {
  name: string;
  version: string;
}

// ---- Channels ---------------------------------------------------------------

/** Every invoke channel: what the renderer sends with it, and what the main process answers. */
export interface InvokeMap {
  'Config:Get': { Args: []; Result: AppConfigView };
  Loaded: { Args: []; Result: void };
  'Settings:Get': { Args: []; Result: SettingView[] };
  'Settings:Set': { Args: [Key: string, Value: SettingValue]; Result: ResultTuple<SettingView> };
  'Mode:Get': { Args: []; Result: AppMode };
  'Mode:Set': { Args: [Mode: AppMode]; Result: AppMode };
  'Flows:List': { Args: []; Result: FlowView[] };
  'Flow:Create': { Args: [Patch: FlowPatchView]; Result: ResultTuple<FlowView> };
  'Flow:Update': { Args: [FlowID: number, Patch: FlowPatchView]; Result: ResultTuple<FlowView> };
  'Flow:Delete': { Args: [FlowID: number]; Result: ResultTuple<true> };
  'Flows:Reorder': { Args: [FlowIDs: number[]]; Result: ResultTuple<true> };
  'FlowGroups:List': { Args: [FlowID: number]; Result: ResultTuple<FlowGroupView[]> };
  'FlowGroup:Create': {
    Args: [FlowID: number, Patch: GroupPatchView];
    Result: ResultTuple<FlowGroupView>;
  };
  'FlowGroup:Update': {
    Args: [RowID: number, Patch: GroupPatchView];
    Result: ResultTuple<FlowGroupView>;
  };
  'FlowGroup:Delete': { Args: [RowID: number]; Result: ResultTuple<true> };
  'FlowGroups:Reorder': { Args: [FlowID: number, RowIDs: number[]]; Result: ResultTuple<true> };
  'Queue:List': { Args: []; Result: QueueGroupView[] };
  /** Replace the whole running show with a copy of a flow's groups. */
  'Queue:LoadFlow': { Args: [FlowID: number]; Result: ResultTuple<true> };
  /** Move the next group in the queue to the front of the first scene. */
  'Queue:LoadNext': { Args: []; Result: ResultTuple<QueueGroupView> };
  'Queue:Add': { Args: [Patch: GroupPatchView]; Result: ResultTuple<QueueGroupView> };
  'Queue:Update': {
    Args: [InstanceID: number, Patch: GroupPatchView];
    Result: ResultTuple<QueueGroupView>;
  };
  'Queue:Move': {
    Args: [InstanceID: number, To: QueueMoveView];
    Result: ResultTuple<QueueGroupView>;
  };
  'Queue:Delete': { Args: [InstanceID: number]; Result: ResultTuple<true> };
  'Queue:Reorder': { Args: [InstanceIDs: number[]]; Result: ResultTuple<true> };
  /** Clear the running show: the queue, and every group in a scene. */
  'Queue:Reset': { Args: []; Result: ResultTuple<true> };
  'Scenes:List': { Args: []; Result: SceneView[] };
  'Scene:Create': { Args: [Patch: ScenePatchView]; Result: ResultTuple<SceneView> };
  'Scene:Update': {
    Args: [SceneID: number, Patch: ScenePatchView];
    Result: ResultTuple<SceneView>;
  };
  'Scene:Duplicate': { Args: [SceneID: number]; Result: ResultTuple<SceneView> };
  /** Its groups go back to the queue, and its chat messages are deleted. */
  'Scene:Delete': { Args: [SceneID: number]; Result: ResultTuple<true> };
  'Scenes:Reorder': { Args: [SceneIDs: number[]]; Result: ResultTuple<true> };
  'Scene:StartTimer': { Args: [SceneID: number]; Result: ResultTuple<SceneView> };
  'Flags:List': { Args: []; Result: FlagView[] };
  'Flag:Create': { Args: [Patch: FlagPatchView]; Result: ResultTuple<FlagView> };
  'Flag:Update': { Args: [FlagID: number, Patch: FlagPatchView]; Result: ResultTuple<FlagView> };
  'Flag:Delete': { Args: [FlagID: number]; Result: ResultTuple<true> };
  'Flags:Reorder': { Args: [FlagIDs: number[]]; Result: ResultTuple<true> };
  'RemoteUsers:List': { Args: []; Result: RemoteUserView[] };
  'RemoteUser:Create': { Args: [Patch: RemoteUserPatchView]; Result: ResultTuple<RemoteUserView> };
  'RemoteUser:Update': {
    Args: [RemoteUserID: number, Patch: RemoteUserPatchView];
    Result: ResultTuple<RemoteUserView>;
  };
  'RemoteUser:Delete': { Args: [RemoteUserID: number]; Result: ResultTuple<true> };
  'ShowColours:List': { Args: []; Result: ShowColourView[] };
  'ShowColour:Create': { Args: [Patch: ShowColourPatchView]; Result: ResultTuple<ShowColourView> };
  'ShowColour:Update': {
    Args: [ShowColourID: number, Patch: ShowColourPatchView];
    Result: ResultTuple<ShowColourView>;
  };
  'ShowColour:Delete': { Args: [ShowColourID: number]; Result: ResultTuple<true> };
  'ShowColours:Reset': { Args: []; Result: ResultTuple<true> };
  'ChatRooms:List': { Args: []; Result: ChatRoomView[] };
  'ChatRoom:Create': { Args: [Patch: ChatRoomPatchView]; Result: ResultTuple<ChatRoomView> };
  'ChatRoom:Update': {
    Args: [RoomID: number, Patch: ChatRoomPatchView];
    Result: ResultTuple<ChatRoomView>;
  };
  'ChatRoom:Delete': { Args: [RoomID: number]; Result: ResultTuple<true> };
  'Chat:GetMessages': {
    Args: [RoomType: ChatRoomType, RoomID: number];
    Result: ResultTuple<ChatMessageView[]>;
  };
  'Chat:Send': {
    Args: [RoomType: ChatRoomType, RoomID: number, Message: string];
    Result: ResultTuple<ChatMessageView>;
  };
  'Alerts:GetTriggers': { Args: []; Result: AlertTriggerType[] };
  'Alerts:GetActionTypes': { Args: []; Result: AlertActionType[] };
  'Alerts:List': { Args: []; Result: AlertRuleView[] };
  'Alert:Create': { Args: [Patch: AlertRulePatchView]; Result: ResultTuple<AlertRuleView> };
  'Alert:Update': {
    Args: [RuleID: number, Patch: AlertRulePatchView];
    Result: ResultTuple<AlertRuleView>;
  };
  'Alert:Delete': { Args: [RuleID: number]; Result: ResultTuple<true> };
  'Alerts:GetActionsEnabled': { Args: []; Result: boolean };
  'Alerts:SetActionsEnabled': { Args: [Enabled: boolean]; Result: boolean };
  'Show:GetCurrentFile': { Args: []; Result: string | null };
  'Show:New': { Args: []; Result: ResultTuple<string> };
  'Show:Open': { Args: []; Result: ResultTuple<ShowFileOpenOutcome> };
  'Show:Save': { Args: []; Result: ResultTuple<string> };
  'Show:SaveAs': { Args: []; Result: ResultTuple<string> };
  'Show:CheckUpgrade': { Args: []; Result: ResultTuple<ShowFileUpgrade | null> };
  'Show:ResolveUpgrade': {
    Args: [Accept: boolean];
    Result: ResultTuple<ShowFileUpgradeAcceptedView | ShowFileUpgradeDeclinedView>;
  };
  'Show:HasUnsavedData': { Args: []; Result: boolean };
  'Show:EnsureFileExists': {
    Args: [];
    Result: ResultTuple<{ Missing: boolean; FilePath?: string }>;
  };
  /** The show file the operating system asked to open, if one is waiting. */
  'Show:TakeOpenRequest': { Args: []; Result: ResultTuple<ShowFileRequest | null> };
  /** Open the file Show:TakeOpenRequest returned, once the operator has agreed. */
  'Show:OpenRequested': { Args: []; Result: ResultTuple<ShowFileOpenOutcome> };
  'App:OpenBackupsFolder': { Args: []; Result: void };
  'Services:GetStatus': { Args: []; Result: ServicesStatusView };
  'OSC:GetRoutes': { Args: []; Result: OscRouteView[] };
  'App:OpenLogsFolder': { Args: []; Result: void };
  'App:OpenExternal': { Args: [Link: ExternalLink]; Result: void };
  'App:GetDependencies': { Args: []; Result: ResultTuple<{ dependencies: DependencyView[] }> };
  'App:GetLicense': { Args: []; Result: ResultTuple<{ license: string }> };
  'AppUpdate:Check': { Args: []; Result: void };
  'AppUpdate:Install': { Args: []; Result: void };
  /**
   * Confirmed: the renderer has already asked the operator to confirm the quit
   * (Stop Accidental Shutdowns), so the main process quits without asking again.
   */
  Shutdown: { Args: [Confirmed?: boolean]; Result: void };
}

/** The invoke allowlist (INVOKE_CHANNELS). */
export type InvokeChannel = keyof InvokeMap;

/** What the main process pushes to the renderer, channel by channel (arguments in order). */
export interface PushMap {
  'Settings:Updated': [Settings: SettingView[], Groups: SettingGroupView[]];
  'Mode:Updated': [Mode: AppMode];
  'Flows:Updated': [Flows: FlowView[]];
  'FlowGroups:Updated': [FlowID: number, Groups: FlowGroupView[]];
  'Queue:Updated': [Queue: QueueGroupView[]];
  'Scenes:Updated': [Scenes: SceneView[]];
  'Flags:Updated': [Flags: FlagView[]];
  'RemoteUsers:Updated': [Users: RemoteUserView[]];
  'ShowColours:Updated': [Colours: ShowColourView[]];
  'ChatRooms:Updated': [Rooms: ChatRoomView[]];
  /** A room has new messages: fetch them with Chat:GetMessages if it is open. */
  'Chat:MessagesChanged': [Room: ChatRoomRef];
  'Alerts:RulesUpdated': [Rules: AlertRuleView[]];
  'Alerts:ActionsEnabledUpdated': [Enabled: boolean];
  'Alert:Triggered': [Event: AlertTriggeredEvent];
  /** The ShowTrak Alert action: add an alert to the tray. */
  'Alert:Show': [Alert: ShowTrakAlert];
  /** The Play Sound action. */
  'Alert:PlaySound': [Sound: AlertSoundView];
  'ShowFile:Updated': [State: ShowFileStateView];
  /** A show file was opened from the operating system: take it with Show:TakeOpenRequest. */
  'ShowFile:OpenRequested': [];
  'Services:Status': [Status: ServicesStatusView];
  'WebUI:ClientCount': [Count: number];
  'AppUpdate:Status': [Status: AppUpdateStatus];
  /** Duration in ms, or null for the renderer's default. */
  Notify: [Message: string, Type: string, Duration: number | null];
  AppMenuAction: [Action: string];
  ShutdownRequested: [];
  /** The main window entered or left native full screen (and once on load). */
  MainWindowFullscreenChanged: [IsFullscreen: boolean];
}

/** The push allowlist (PUSH_CHANNELS). */
export type PushChannel = keyof PushMap;

// ---- Bridges ----------------------------------------------------------------

/** `window.API` in the desktop renderer, exposed by src/bridge_main.ts. */
export interface FlowAPI {
  GetConfig(): Promise<AppConfigView>;
  Loaded(): Promise<void>;

  GetSettings(): Promise<SettingView[]>;
  SetSetting(Key: string, Value: SettingValue): Promise<ResultTuple<SettingView>>;
  OnSettings(Callback: (Settings: SettingView[], Groups: SettingGroupView[]) => void): Unsubscribe;

  GetMode(): Promise<AppMode>;
  SetMode(Mode: AppMode): Promise<AppMode>;
  OnMode(Callback: (Mode: AppMode) => void): Unsubscribe;

  ListFlows(): Promise<FlowView[]>;
  CreateFlow(Patch: FlowPatchView): Promise<ResultTuple<FlowView>>;
  UpdateFlow(FlowID: number, Patch: FlowPatchView): Promise<ResultTuple<FlowView>>;
  DeleteFlow(FlowID: number): Promise<ResultTuple<true>>;
  ReorderFlows(FlowIDs: number[]): Promise<ResultTuple<true>>;
  OnFlows(Callback: (Flows: FlowView[]) => void): Unsubscribe;

  ListFlowGroups(FlowID: number): Promise<ResultTuple<FlowGroupView[]>>;
  CreateFlowGroup(FlowID: number, Patch: GroupPatchView): Promise<ResultTuple<FlowGroupView>>;
  UpdateFlowGroup(RowID: number, Patch: GroupPatchView): Promise<ResultTuple<FlowGroupView>>;
  DeleteFlowGroup(RowID: number): Promise<ResultTuple<true>>;
  ReorderFlowGroups(FlowID: number, RowIDs: number[]): Promise<ResultTuple<true>>;
  OnFlowGroups(Callback: (FlowID: number, Groups: FlowGroupView[]) => void): Unsubscribe;

  ListQueue(): Promise<QueueGroupView[]>;
  /** Replace the whole running show with a copy of a flow's groups. */
  LoadFlow(FlowID: number): Promise<ResultTuple<true>>;
  /** Move the next group in the queue to the front of the first scene. */
  LoadNextGroup(): Promise<ResultTuple<QueueGroupView>>;
  AddQueueGroup(Patch: GroupPatchView): Promise<ResultTuple<QueueGroupView>>;
  UpdateQueueGroup(InstanceID: number, Patch: GroupPatchView): Promise<ResultTuple<QueueGroupView>>;
  MoveQueueGroup(InstanceID: number, To: QueueMoveView): Promise<ResultTuple<QueueGroupView>>;
  DeleteQueueGroup(InstanceID: number): Promise<ResultTuple<true>>;
  ReorderQueue(InstanceIDs: number[]): Promise<ResultTuple<true>>;
  /** Clear the running show: the queue, and every group in a scene. */
  ResetQueue(): Promise<ResultTuple<true>>;
  OnQueue(Callback: (Queue: QueueGroupView[]) => void): Unsubscribe;

  ListScenes(): Promise<SceneView[]>;
  CreateScene(Patch: ScenePatchView): Promise<ResultTuple<SceneView>>;
  UpdateScene(SceneID: number, Patch: ScenePatchView): Promise<ResultTuple<SceneView>>;
  DuplicateScene(SceneID: number): Promise<ResultTuple<SceneView>>;
  /** Its groups go back to the queue, and its chat messages are deleted. */
  DeleteScene(SceneID: number): Promise<ResultTuple<true>>;
  ReorderScenes(SceneIDs: number[]): Promise<ResultTuple<true>>;
  StartSceneTimer(SceneID: number): Promise<ResultTuple<SceneView>>;
  OnScenes(Callback: (Scenes: SceneView[]) => void): Unsubscribe;

  ListFlags(): Promise<FlagView[]>;
  CreateFlag(Patch: FlagPatchView): Promise<ResultTuple<FlagView>>;
  UpdateFlag(FlagID: number, Patch: FlagPatchView): Promise<ResultTuple<FlagView>>;
  DeleteFlag(FlagID: number): Promise<ResultTuple<true>>;
  ReorderFlags(FlagIDs: number[]): Promise<ResultTuple<true>>;
  OnFlags(Callback: (Flags: FlagView[]) => void): Unsubscribe;

  ListRemoteUsers(): Promise<RemoteUserView[]>;
  CreateRemoteUser(Patch: RemoteUserPatchView): Promise<ResultTuple<RemoteUserView>>;
  UpdateRemoteUser(
    RemoteUserID: number,
    Patch: RemoteUserPatchView
  ): Promise<ResultTuple<RemoteUserView>>;
  DeleteRemoteUser(RemoteUserID: number): Promise<ResultTuple<true>>;
  OnRemoteUsers(Callback: (Users: RemoteUserView[]) => void): Unsubscribe;

  ListShowColours(): Promise<ShowColourView[]>;
  CreateShowColour(Patch: ShowColourPatchView): Promise<ResultTuple<ShowColourView>>;
  UpdateShowColour(
    ShowColourID: number,
    Patch: ShowColourPatchView
  ): Promise<ResultTuple<ShowColourView>>;
  DeleteShowColour(ShowColourID: number): Promise<ResultTuple<true>>;
  ResetShowColours(): Promise<ResultTuple<true>>;
  OnShowColours(Callback: (Colours: ShowColourView[]) => void): Unsubscribe;

  ListChatRooms(): Promise<ChatRoomView[]>;
  CreateChatRoom(Patch: ChatRoomPatchView): Promise<ResultTuple<ChatRoomView>>;
  UpdateChatRoom(RoomID: number, Patch: ChatRoomPatchView): Promise<ResultTuple<ChatRoomView>>;
  DeleteChatRoom(RoomID: number): Promise<ResultTuple<true>>;
  GetChatMessages(RoomType: ChatRoomType, RoomID: number): Promise<ResultTuple<ChatMessageView[]>>;
  SendChatMessage(
    RoomType: ChatRoomType,
    RoomID: number,
    Message: string
  ): Promise<ResultTuple<ChatMessageView>>;
  OnChatRooms(Callback: (Rooms: ChatRoomView[]) => void): Unsubscribe;
  /** A room has new messages: fetch them with Chat:GetMessages if it is open. */
  OnChatMessagesChanged(Callback: (Room: ChatRoomRef) => void): Unsubscribe;

  GetAlertTriggers(): Promise<AlertTriggerType[]>;
  GetAlertActionTypes(): Promise<AlertActionType[]>;
  ListAlertRules(): Promise<AlertRuleView[]>;
  CreateAlertRule(Patch: AlertRulePatchView): Promise<ResultTuple<AlertRuleView>>;
  UpdateAlertRule(RuleID: number, Patch: AlertRulePatchView): Promise<ResultTuple<AlertRuleView>>;
  DeleteAlertRule(RuleID: number): Promise<ResultTuple<true>>;
  GetAlertActionsEnabled(): Promise<boolean>;
  SetAlertActionsEnabled(Enabled: boolean): Promise<boolean>;
  OnAlertRules(Callback: (Rules: AlertRuleView[]) => void): Unsubscribe;
  OnAlertActionsEnabled(Callback: (Enabled: boolean) => void): Unsubscribe;
  OnAlertTriggered(Callback: (Event: AlertTriggeredEvent) => void): Unsubscribe;
  /** The ShowTrak Alert action: add an alert to the tray. */
  OnShowAlert(Callback: (Alert: ShowTrakAlert) => void): Unsubscribe;
  /** The Play Sound action. */
  OnPlayAlertSound(Callback: (Sound: AlertSoundView) => void): Unsubscribe;

  GetCurrentShowFile(): Promise<string | null>;
  NewShow(): Promise<ResultTuple<string>>;
  OpenShow(): Promise<ResultTuple<ShowFileOpenOutcome>>;
  SaveShow(): Promise<ResultTuple<string>>;
  SaveShowAs(): Promise<ResultTuple<string>>;
  CheckShowFileUpgrade(): Promise<ResultTuple<ShowFileUpgrade | null>>;
  ResolveShowFileUpgrade(
    Accept: boolean
  ): Promise<ResultTuple<ShowFileUpgradeAcceptedView | ShowFileUpgradeDeclinedView>>;
  HasUnsavedShowData(): Promise<boolean>;
  EnsureShowFileExists(): Promise<ResultTuple<{ Missing: boolean; FilePath?: string }>>;
  /** The show file the operating system asked to open, if one is waiting. */
  TakeShowFileRequest(): Promise<ResultTuple<ShowFileRequest | null>>;
  /** Open the file Show:TakeOpenRequest returned, once the operator has agreed. */
  OpenRequestedShow(): Promise<ResultTuple<ShowFileOpenOutcome>>;
  OpenBackupsFolder(): Promise<void>;
  OnShowFile(Callback: (State: ShowFileStateView) => void): Unsubscribe;
  /** A show file was opened from the operating system: take it with Show:TakeOpenRequest. */
  OnShowFileRequest(Callback: () => void): Unsubscribe;

  GetServicesStatus(): Promise<ServicesStatusView>;
  GetOscRoutes(): Promise<OscRouteView[]>;
  OnServicesStatus(Callback: (Status: ServicesStatusView) => void): Unsubscribe;
  OnWebUIClientCount(Callback: (Count: number) => void): Unsubscribe;

  OpenLogsFolder(): Promise<void>;
  OpenExternal(Link: ExternalLink): Promise<void>;
  GetDependencies(): Promise<ResultTuple<{ dependencies: DependencyView[] }>>;
  GetLicense(): Promise<ResultTuple<{ license: string }>>;

  CheckForAppUpdates(): Promise<void>;
  InstallAppUpdate(): Promise<void>;
  Shutdown(Confirmed?: boolean): Promise<void>;
  OnAppUpdateStatus(Callback: (Status: AppUpdateStatus) => void): Unsubscribe;
  /** Duration in ms, or null for the renderer's default. */
  OnNotify(Callback: (Message: string, Type: string, Duration: number | null) => void): Unsubscribe;
  OnAppMenuAction(Callback: (Action: string) => void): Unsubscribe;
  OnShutdownRequested(Callback: () => void): Unsubscribe;
  /** The main window entered or left native full screen (and once on load). */
  OnWindowFullscreenChanged(Callback: (IsFullscreen: boolean) => void): Unsubscribe;
}

/**
 * Which channel each FlowAPI method uses: what src/bridge_main.ts implements.
 * Invoke methods answer with InvokeMap[channel]['Result']; the callbacks of
 * subscribe methods receive PushMap[channel].
 */
export interface FlowAPIChannels {
  GetConfig: 'Config:Get';
  Loaded: 'Loaded';
  GetSettings: 'Settings:Get';
  SetSetting: 'Settings:Set';
  OnSettings: 'Settings:Updated';
  GetMode: 'Mode:Get';
  SetMode: 'Mode:Set';
  OnMode: 'Mode:Updated';
  ListFlows: 'Flows:List';
  CreateFlow: 'Flow:Create';
  UpdateFlow: 'Flow:Update';
  DeleteFlow: 'Flow:Delete';
  ReorderFlows: 'Flows:Reorder';
  OnFlows: 'Flows:Updated';
  ListFlowGroups: 'FlowGroups:List';
  CreateFlowGroup: 'FlowGroup:Create';
  UpdateFlowGroup: 'FlowGroup:Update';
  DeleteFlowGroup: 'FlowGroup:Delete';
  ReorderFlowGroups: 'FlowGroups:Reorder';
  OnFlowGroups: 'FlowGroups:Updated';
  ListQueue: 'Queue:List';
  LoadFlow: 'Queue:LoadFlow';
  LoadNextGroup: 'Queue:LoadNext';
  AddQueueGroup: 'Queue:Add';
  UpdateQueueGroup: 'Queue:Update';
  MoveQueueGroup: 'Queue:Move';
  DeleteQueueGroup: 'Queue:Delete';
  ReorderQueue: 'Queue:Reorder';
  ResetQueue: 'Queue:Reset';
  OnQueue: 'Queue:Updated';
  ListScenes: 'Scenes:List';
  CreateScene: 'Scene:Create';
  UpdateScene: 'Scene:Update';
  DuplicateScene: 'Scene:Duplicate';
  DeleteScene: 'Scene:Delete';
  ReorderScenes: 'Scenes:Reorder';
  StartSceneTimer: 'Scene:StartTimer';
  OnScenes: 'Scenes:Updated';
  ListFlags: 'Flags:List';
  CreateFlag: 'Flag:Create';
  UpdateFlag: 'Flag:Update';
  DeleteFlag: 'Flag:Delete';
  ReorderFlags: 'Flags:Reorder';
  OnFlags: 'Flags:Updated';
  ListRemoteUsers: 'RemoteUsers:List';
  CreateRemoteUser: 'RemoteUser:Create';
  UpdateRemoteUser: 'RemoteUser:Update';
  DeleteRemoteUser: 'RemoteUser:Delete';
  OnRemoteUsers: 'RemoteUsers:Updated';
  ListShowColours: 'ShowColours:List';
  CreateShowColour: 'ShowColour:Create';
  UpdateShowColour: 'ShowColour:Update';
  DeleteShowColour: 'ShowColour:Delete';
  ResetShowColours: 'ShowColours:Reset';
  OnShowColours: 'ShowColours:Updated';
  ListChatRooms: 'ChatRooms:List';
  CreateChatRoom: 'ChatRoom:Create';
  UpdateChatRoom: 'ChatRoom:Update';
  DeleteChatRoom: 'ChatRoom:Delete';
  GetChatMessages: 'Chat:GetMessages';
  SendChatMessage: 'Chat:Send';
  OnChatRooms: 'ChatRooms:Updated';
  OnChatMessagesChanged: 'Chat:MessagesChanged';
  GetAlertTriggers: 'Alerts:GetTriggers';
  GetAlertActionTypes: 'Alerts:GetActionTypes';
  ListAlertRules: 'Alerts:List';
  CreateAlertRule: 'Alert:Create';
  UpdateAlertRule: 'Alert:Update';
  DeleteAlertRule: 'Alert:Delete';
  GetAlertActionsEnabled: 'Alerts:GetActionsEnabled';
  SetAlertActionsEnabled: 'Alerts:SetActionsEnabled';
  OnAlertRules: 'Alerts:RulesUpdated';
  OnAlertActionsEnabled: 'Alerts:ActionsEnabledUpdated';
  OnAlertTriggered: 'Alert:Triggered';
  OnShowAlert: 'Alert:Show';
  OnPlayAlertSound: 'Alert:PlaySound';
  GetCurrentShowFile: 'Show:GetCurrentFile';
  NewShow: 'Show:New';
  OpenShow: 'Show:Open';
  SaveShow: 'Show:Save';
  SaveShowAs: 'Show:SaveAs';
  CheckShowFileUpgrade: 'Show:CheckUpgrade';
  ResolveShowFileUpgrade: 'Show:ResolveUpgrade';
  HasUnsavedShowData: 'Show:HasUnsavedData';
  EnsureShowFileExists: 'Show:EnsureFileExists';
  TakeShowFileRequest: 'Show:TakeOpenRequest';
  OpenRequestedShow: 'Show:OpenRequested';
  OpenBackupsFolder: 'App:OpenBackupsFolder';
  OnShowFile: 'ShowFile:Updated';
  OnShowFileRequest: 'ShowFile:OpenRequested';
  GetServicesStatus: 'Services:GetStatus';
  GetOscRoutes: 'OSC:GetRoutes';
  OnServicesStatus: 'Services:Status';
  OnWebUIClientCount: 'WebUI:ClientCount';
  OpenLogsFolder: 'App:OpenLogsFolder';
  OpenExternal: 'App:OpenExternal';
  GetDependencies: 'App:GetDependencies';
  GetLicense: 'App:GetLicense';
  CheckForAppUpdates: 'AppUpdate:Check';
  InstallAppUpdate: 'AppUpdate:Install';
  Shutdown: 'Shutdown';
  OnAppUpdateStatus: 'AppUpdate:Status';
  OnNotify: 'Notify';
  OnAppMenuAction: 'AppMenuAction';
  OnShutdownRequested: 'ShutdownRequested';
  OnWindowFullscreenChanged: 'MainWindowFullscreenChanged';
}

/**
 * `window.API` in the splash window, exposed by its own preload
 * (src/bridge_preloader.ts): the main window's GetConfig on the same channel,
 * and nothing else.
 */
export type PreloaderAPI = Pick<FlowAPI, 'GetConfig'>;
