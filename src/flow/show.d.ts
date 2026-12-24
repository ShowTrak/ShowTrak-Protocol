// ShowTrak Flow: what a show is made of. Flows hold groups; loading a flow
// copies its groups into the queue, and from there they move through the scenes.

/** Fields every ordered item of the show has. */
export interface ShowItemView {
  /** Position in its list; lower first. */
  SortOrder: number;
  /** When it was created and last changed (Unix epoch milliseconds). */
  Timestamp: number;
  UpdatedAt: number;
}

// ---- Groups -----------------------------------------------------------------

/** A note on a group, shown to the teams it passes. */
export interface GroupNoteView {
  Message: string;
  Timestamp: number;
  /** 0 is the operator of this app. */
  AuthorID: number;
}

/**
 * A flag on a group. The label, icon and colour are copied from the flag's
 * definition when it is added, so a later change to the definition does not
 * change groups already flagged.
 */
export interface GroupFlagView {
  DefinitionID?: number;
  Label: string;
  /** A Bootstrap Icons name, without the `bi-` prefix. */
  Icon: string;
  /** #RRGGBB. */
  Colour: string;
  Comment: string | null;
  Timestamp: number;
  AuthorID: number;
}

/** What a group carries wherever it is: in a flow, or in the running show. */
export interface GroupDetailsView {
  /** The group's own ID (letters, numbers, dashes and underscores). */
  GroupID: string;
  Label: string;
  /** HH:MM, or null for a group with no set time. */
  Time: string | null;
  /** #RRGGBB, or null for none. */
  Colour: string | null;
  Notes: GroupNoteView[];
  Flags: GroupFlagView[];
}

/** Fields a group create or update may carry. */
export type GroupPatchView = Partial<GroupDetailsView>;

// ---- Flows ------------------------------------------------------------------

/** A flow: a reusable, ordered list of groups ("Monday"). */
export interface FlowView extends ShowItemView {
  FlowID: number;
  Label: string;
}

export interface FlowPatchView {
  Label?: string;
}

/** A group in a flow. GroupID is unique within the flow. */
export interface FlowGroupView extends GroupDetailsView, ShowItemView {
  RowID: number;
  FlowID: number;
}

// ---- The running show -------------------------------------------------------

/** Where a group is: waiting in the queue, in a scene, or finished. */
export type QueueLocation = 'QUEUE' | 'SCENE' | 'DONE';

/**
 * A group in the running show. A copy of the flow's group: changes to it never
 * reach the flow it came from.
 */
export interface QueueGroupView extends GroupDetailsView, ShowItemView {
  InstanceID: number;
  Location: QueueLocation;
  /** The scene it is in, while Location is 'SCENE'. */
  SceneID: number | null;
  /** The flow it was loaded from; null for one added to the queue by hand. */
  SourceFlowID: number | null;
}

/** Where to move a group. */
export interface QueueMoveView {
  Location: QueueLocation;
  /** Required when Location is 'SCENE'. */
  SceneID?: number | null;
  /** Its place among the groups already there (0 is first); last when absent. */
  Index?: number;
}

// ---- Scenes -----------------------------------------------------------------

/** A moment within a scene, drawn on its progress bar. */
export interface MilestoneView {
  Label: string;
  /** Whole seconds from the start of the scene. */
  Offset: number;
  /** #RRGGBB. */
  Colour: string;
}

export interface SceneView extends ShowItemView {
  SceneID: number;
  Label: string;
  /** Whole seconds, or null for a scene with no set length. */
  Duration: number | null;
  Milestones: MilestoneView[];
  HasChatRoom: boolean;
  /** How many groups fit at once, or null for no limit. */
  MaxGroups: number | null;
  /** #RRGGBB. */
  Colour: string;
  /** A Bootstrap Icons name, without the `bi-` prefix. */
  Icon: string;
  /** When the scene's timer was last started (Unix epoch milliseconds). */
  TimerStartedAt: number | null;
  /**
   * How long the timer had run when this was sent, or null when it has not been
   * started. A page animates from here on its own clock rather than being sent
   * the time again and again.
   */
  TimerElapsedMs: number | null;
}

/** Fields a scene create or update may carry. */
export type ScenePatchView = Partial<
  Pick<
    SceneView,
    'Label' | 'Duration' | 'Milestones' | 'HasChatRoom' | 'MaxGroups' | 'Colour' | 'Icon'
  >
>;

// ---- Show settings ----------------------------------------------------------

/** A flag that can be put on a group. */
export interface FlagView extends ShowItemView {
  FlagID: number;
  Label: string;
  Icon: string;
  Colour: string;
}

export type FlagPatchView = Partial<Pick<FlagView, 'Label' | 'Icon' | 'Colour'>>;

/** Someone who will sign in from another device, with a 4-digit PIN. */
export interface RemoteUserView extends ShowItemView {
  RemoteUserID: number;
  Username: string;
  Pin: string;
  IsAdmin: boolean;
  Icon: string;
  Colour: string;
}

export type RemoteUserPatchView = Partial<
  Pick<RemoteUserView, 'Username' | 'Pin' | 'IsAdmin' | 'Icon' | 'Colour'>
>;

/** A named colour in the show's palette. */
export interface ShowColourView extends ShowItemView {
  ShowColourID: number;
  Label: string;
  Colour: string;
}

export type ShowColourPatchView = Partial<Pick<ShowColourView, 'Label' | 'Colour'>>;

// ---- Chat -------------------------------------------------------------------

/** CUSTOM rooms are made in Show Settings; SCENE rooms belong to a scene. */
export type ChatRoomType = 'CUSTOM' | 'SCENE';

export interface ChatRoomRef {
  RoomType: ChatRoomType;
  /** The custom room's ID, or the scene's. */
  RoomID: number;
}

/** A chat room. Custom rooms come first, then scene rooms in scene order. */
export interface ChatRoomView extends ChatRoomRef {
  Label: string;
  Icon: string;
  Colour: string;
}

export type ChatRoomPatchView = Partial<Pick<ChatRoomView, 'Label' | 'Icon' | 'Colour'>>;

export interface ChatMessageView extends ChatRoomRef {
  MessageID: number;
  /** The author as they were when it was sent. */
  AuthorLabel: string;
  AuthorIcon: string;
  AuthorColour: string;
  Message: string;
  Timestamp: number;
}
