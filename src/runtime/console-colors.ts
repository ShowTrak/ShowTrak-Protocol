// The colours of a console log line's tags, on Node's own util.styleText.
//
// The three apps took these from the picocolors package: five colours, used on
// the tags of the console copy of a log line. What picocolors did is kept as it
// was, so a console reads exactly as before:
//
// - The same five colours, with the same escape codes.
// - The same rule for whether to colour at all (IsColorSupported), decided
//   once, when the colours are created. util.styleText's own check is not used
//   (validateStream: false) because it decides differently: it drops the colour
//   on Windows and in CI whenever the output is not a terminal, where
//   picocolors kept it.
//
// One difference, which nothing the loggers colour runs into: text that already
// has a "default colour" code (ESC[39m) inside it. Both put the colour back
// after such a code; they differ in which of the codes they do it for.
import { styleText } from 'util';

import type { LogColors } from './app-logger';

/** What the decision to colour reads; `process` has all of it. */
export interface ColorSupportSource {
  argv?: readonly string[];
  env?: Record<string, string | undefined>;
  platform?: string;
  stdout?: { isTTY?: boolean };
}

/**
 * Whether console output should be coloured. NO_COLOR or --no-color turn it
 * off. Otherwise any of these turns it on: FORCE_COLOR, --color, Windows, an
 * interactive terminal that is not "dumb", or CI.
 */
export function IsColorSupported(Source: ColorSupportSource = process): boolean {
  const Argv = Source.argv ?? [];
  const Env = Source.env ?? {};
  if (Env.NO_COLOR || Argv.includes('--no-color')) return false;
  // In this order: stdout is only looked at when nothing before it decided.
  return Boolean(
    Env.FORCE_COLOR ||
    Argv.includes('--color') ||
    Source.platform === 'win32' ||
    (Source.stdout?.isTTY && Env.TERM !== 'dumb') ||
    Env.CI
  );
}

/** The loggers' five colours, and whether they colour anything. */
export interface ConsoleColors extends LogColors {
  /** False when every colour returns its text as it was given. */
  readonly Enabled: boolean;
}

type ColorName = 'cyan' | 'magenta' | 'red' | 'gray' | 'green';

/**
 * Create the colours. Whether they colour is decided here, by IsColorSupported
 * unless said: an app creates them once, as its Logger loads.
 */
export function CreateConsoleColors(Enabled: boolean = IsColorSupported()): ConsoleColors {
  const Paint = (Color: ColorName) =>
    Enabled
      ? (Text: string) => styleText(Color, String(Text), { validateStream: false })
      : (Text: string) => String(Text);
  return {
    Enabled,
    cyan: Paint('cyan'),
    magenta: Paint('magenta'),
    red: Paint('red'),
    gray: Paint('gray'),
    green: Paint('green'),
  };
}
