// The part of an app's self-update flow that asks first (main process), for an
// app that sets `Confirm` in CreateAppUpdater's options: ShowTrak Server.
//
// Without it an update downloads as soon as a check finds one. With it a check
// only finds out about the update: what is new in it, and what it needs before
// it may be installed. Nothing is downloaded until the operator has seen both
// and presses Update.
//
// What an update needs is published with it, as a small JSON file on its GitHub
// release (`RequirementsFile`). The app that is about to be replaced reads the
// file and decides whether each requirement is met (`Evaluate`), so a release
// can ask for something without the older versions having to know which release
// began asking.
import type { AppUpdateCriterion, AppUpdateInfo, AppUpdateStatus } from '@showtrak/protocol';
import { IsRecord } from '../common/guards';
import type { AppLoggerLike } from '../runtime/logging';
import { ReleaseDownloadBase } from '../runtime/update-channel';

export type { AppUpdateCriterion };

/** What an app passes to have its updates confirmed before they download. */
export interface UpdateConfirmationOptions {
  /**
   * The file on a release that says what it needs: 'update-requirements.json'.
   * A release without the file needs nothing.
   */
  RequirementsFile: string;
  /**
   * The rows to show for a release's requirements (the file's parsed JSON), as
   * things stand now. Called again whenever they may have changed (see
   * AppUpdaterManager.RefreshCriteria) and once more when Update is pressed.
   */
  Evaluate(Requirements: unknown): AppUpdateCriterion[];
  /** The requirements and notes the simulated update of an unpackaged run shows. */
  Simulated?: { Requirements?: unknown; ReleaseNotes?: string };
}

/** A request GitHub answered with something other than the file asked for. */
export class HttpStatusError extends Error {
  readonly Status: number;
  constructor(Url: string, Status: number) {
    super(`GET ${Url} failed with status ${Status}`);
    this.name = 'HttpStatusError';
    this.Status = Status;
  }
}

export const REQUIREMENTS_UNREADABLE_MESSAGE =
  'Could not read what this update needs before it can be installed. Check the internet connection and try again.';

/** Whether an update may be started: it may when nothing it needs is missing. */
export function AllCriteriaMet(Criteria: readonly AppUpdateCriterion[]): boolean {
  return Criteria.every((Criterion) => Criterion.Met);
}

/** The update that is waiting for the operator. */
interface PendingUpdate {
  Info: AppUpdateInfo;
  Requirements: unknown;
  Simulated: boolean;
  /** The status last sent for it, to tell whether a re-evaluation says anything new. */
  Sent: string;
}

export interface UpdateConfirmationHost {
  Owner: string;
  Repo: string;
  Logger: AppLoggerLike;
  FetchText(Url: string, Headers?: Record<string, string>): Promise<string>;
  GithubHeaders(): Record<string, string>;
  Send(Status: AppUpdateStatus): void;
}

export interface UpdateConfirmation {
  /**
   * An update was found: fetch its notes and requirements, then show it. Does
   * nothing after all if `IsCurrent` says the check has been overtaken.
   */
  Offer(Info: AppUpdateInfo, Tag: string, IsCurrent: () => boolean): Promise<void>;
  OfferSimulated(Info: AppUpdateInfo): void;
  /** Look at the requirements again, and show them if anything changed. */
  Refresh(): void;
  /**
   * The operator pressed Update. Looks at the requirements one last time:
   * returns the update when it may start, or null when there is none waiting or
   * something is still missing (which has then been shown).
   */
  Take(): { Info: AppUpdateInfo; Simulated: boolean } | null;
  /** Forget the update that was waiting: a new check has begun, or it failed. */
  Clear(): void;
}

export function CreateUpdateConfirmation(
  Options: UpdateConfirmationOptions,
  Host: UpdateConfirmationHost
): UpdateConfirmation {
  const { Owner, Repo, Logger, FetchText, GithubHeaders, Send } = Host;
  let Pending: PendingUpdate | null = null;

  // The notes electron-updater read with the update are kept. They are missing
  // on the Beta channel (its feed is a release's own files, which have none).
  async function WithReleaseNotes(Info: AppUpdateInfo, Tag: string): Promise<AppUpdateInfo> {
    if (Info.releaseNotes) return Info;
    try {
      const Release: unknown = JSON.parse(
        await FetchText(
          `https://api.github.com/repos/${Owner}/${Repo}/releases/tags/${encodeURIComponent(Tag)}`,
          GithubHeaders()
        )
      );
      if (IsRecord(Release) && typeof Release.body === 'string' && Release.body.trim()) {
        return { ...Info, releaseNotes: Release.body };
      }
    } catch (e) {
      // The update can still be installed; the modal says the notes are missing.
      Logger.warn(`Failed to fetch release notes for ${Tag}:`, e);
    }
    return Info;
  }

  // Null when the release has no requirements file. Anything else that stops it
  // being read is thrown: an update must not start because what it needs could
  // not be looked up.
  async function ReadRequirements(Tag: string): Promise<unknown> {
    const Url = `${ReleaseDownloadBase(Owner, Repo, Tag)}${Options.RequirementsFile}`;
    let Text: string;
    try {
      Text = await FetchText(Url);
    } catch (e) {
      if (e instanceof HttpStatusError && e.Status === 404) return null;
      throw e;
    }
    const Requirements: unknown = JSON.parse(Text);
    if (!IsRecord(Requirements)) throw new Error(`${Options.RequirementsFile} is not an object`);
    return Requirements;
  }

  function Evaluate(Update: PendingUpdate): AppUpdateStatus {
    return {
      state: 'available',
      info: Update.Info,
      awaitingConfirmation: true,
      criteria: Update.Requirements === null ? [] : Options.Evaluate(Update.Requirements),
      ...(Update.Simulated ? { simulated: true } : {}),
    };
  }

  function Show(Update: PendingUpdate, Always: boolean): AppUpdateStatus {
    const Status = Evaluate(Update);
    const Serialised = JSON.stringify(Status);
    if (Always || Serialised !== Update.Sent) {
      Update.Sent = Serialised;
      Send(Status);
    }
    return Status;
  }

  return {
    async Offer(Info, Tag, IsCurrent) {
      const [WithNotes, Requirements] = await Promise.all([
        WithReleaseNotes(Info, Tag),
        ReadRequirements(Tag).then(
          (Value) => ({ Value }),
          (Reason: unknown) => ({ Reason })
        ),
      ]);
      if (!IsCurrent()) return;
      if ('Reason' in Requirements) {
        Logger.error(`Failed to read what ${Tag} needs:`, Requirements.Reason);
        Send({
          state: 'error',
          error: REQUIREMENTS_UNREADABLE_MESSAGE,
          info: { reason: 'requirements_unreadable', details: String(Requirements.Reason) },
        });
        return;
      }
      Pending = { Info: WithNotes, Requirements: Requirements.Value, Simulated: false, Sent: '' };
      Show(Pending, true);
    },
    OfferSimulated(Info) {
      const { Requirements = null, ReleaseNotes } = Options.Simulated || {};
      Pending = {
        Info: ReleaseNotes ? { ...Info, releaseNotes: ReleaseNotes } : Info,
        Requirements,
        Simulated: true,
        Sent: '',
      };
      Show(Pending, true);
    },
    Refresh() {
      if (Pending) Show(Pending, false);
    },
    Take() {
      if (!Pending) return null;
      const Update = Pending;
      const Status = Show(Update, false);
      if (!AllCriteriaMet(Status.criteria || [])) {
        Logger.warn('Update not started: something it needs is still missing');
        return null;
      }
      Pending = null;
      return { Info: Update.Info, Simulated: Update.Simulated };
    },
    Clear() {
      Pending = null;
    },
  };
}
