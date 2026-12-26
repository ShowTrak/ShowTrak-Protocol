// @showtrak/protocol/ui/modal-header: the "titlebar" for modal panels in
// ShowTrak Server and ShowTrak Timers: an optional back button on the left, a
// centred title, and optional help and close buttons on the right. Every panel
// builds its header through here so the layout, sizing and behaviour stay
// identical app-wide (and across both apps, which share the `.st-modal-header`
// styles).
//
// The buttons stretch to the title's height (see `.st-modal-header` in the
// stylesheet), so callers never size them by hand. Each button is optional and
// takes its own callback; panels that need to run logic before
// leaving (autosave, commit-in-progress edits) pass those callbacks here rather
// than wiring their own click handlers.
//
// jQuery is the page's global `$` (loaded by a <script> tag, never imported);
// it is only touched when a header is built.
import { Safe } from './html';

export interface ModalHeaderConfig {
  /** Visible title text. Escaped before insertion. */
  title: string;
  /**
   * Optional id applied to the title element so callers can update it later with
   * `$('#id').text(...)` without holding onto the returned handle.
   */
  titleId?: string;
  /** Accessible label for the back button (default "Back"). Shown as an arrow only. */
  backLabel?: string;
  /** Accessible label for the close button (default "Close"). */
  closeLabel?: string;
  /**
   * Accessible label and tooltip for the help button (default "Open the user
   * guide", as in ShowTrak Client). Shown as a question mark only.
   */
  helpLabel?: string;
  /** Provide to show the back button. Runs when it is clicked. */
  onBack?: () => unknown;
  /** Provide to show the close button. Runs when it is clicked. */
  onClose?: () => unknown;
  /**
   * Provide to show the help button, beside the close button. Runs when it is
   * clicked, and should open the help article about this panel.
   */
  onHelp?: () => unknown;
}

/** Handle returned by {@link buildModalHeader} for post-build tweaks. */
export interface ModalHeaderHandle {
  /** The header row element, ready to append into a panel. */
  $el: JQuery<HTMLElement>;
  /** Update the title text after the fact. */
  setTitle(title: string): void;
}

function buildButton(
  role: 'back' | 'help' | 'close',
  inner: string,
  ariaLabel?: string,
  tooltip?: string
): string {
  const Aria = ariaLabel ? ` aria-label="${Safe(ariaLabel)}"` : '';
  const Title = tooltip ? ` title="${Safe(tooltip)}"` : '';
  return `<button type="button" class="btn btn-light st-modal-header-btn d-flex align-items-center justify-content-center" data-modal-header-role="${role}"${Aria}${Title}>${inner}</button>`;
}

/**
 * Build a modal titlebar as a jQuery element with its buttons' callbacks bound.
 * Append the returned `$el` into the panel that should carry the header.
 */
export function buildModalHeader(config: ModalHeaderConfig): ModalHeaderHandle {
  const BackLabel = config.backLabel ?? 'Back';
  const CloseLabel = config.closeLabel ?? 'Close';
  const HelpLabel = config.helpLabel ?? 'Open the user guide';
  const TitleIdAttr = config.titleId ? ` id="${Safe(config.titleId)}"` : '';

  const BackButton = config.onBack
    ? buildButton('back', '<i class="bi bi-chevron-left" aria-hidden="true"></i>', BackLabel)
    : '';

  const HelpButton = config.onHelp
    ? buildButton(
        'help',
        '<i class="bi bi-question-lg" aria-hidden="true"></i>',
        HelpLabel,
        HelpLabel
      )
    : '';

  const CloseButton = config.onClose
    ? buildButton('close', '<i class="bi bi-x-lg" aria-hidden="true"></i>', CloseLabel)
    : '';

  const Html = `
    <div class="st-modal-header d-flex align-items-stretch gap-2">
      ${BackButton}
      <div class="st-modal-header-title rounded-3 p-2 bg-ghost-light flex-grow-1 d-flex align-items-center justify-content-center">
        <h6${TitleIdAttr} class="mb-0 text-center">${Safe(config.title)}</h6>
      </div>
      ${HelpButton}
      ${CloseButton}
    </div>
  `;

  const $el = $(Html.trim());

  if (config.onBack) {
    $el.find('[data-modal-header-role="back"]').on('click', () => {
      config.onBack!();
    });
  }
  if (config.onHelp) {
    $el.find('[data-modal-header-role="help"]').on('click', () => {
      config.onHelp!();
    });
  }
  if (config.onClose) {
    $el.find('[data-modal-header-role="close"]').on('click', () => {
      config.onClose!();
    });
  }

  return {
    $el,
    setTitle(title: string) {
      $el.find('.st-modal-header-title h6').text(title);
    },
  };
}
