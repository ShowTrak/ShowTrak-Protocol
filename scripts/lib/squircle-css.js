// Gives an app's stylesheets their squircle corners, as they are copied into
// dist/ (copy-dir.js; ShowTrak Client's copy-assets.js calls it itself).
//
// The stylesheets under src/ say `border-radius` and nothing more. This adds
// CSS `corner-shape: squircle` to every rule that rounds a corner, so a rule
// written later gets it too, and so do Bootstrap's. What it leaves round:
//
//   - circles and pills (50%, 999px, var(--radius-pill)): status dots, badges
//   - radii of 3px and under, where nobody can see a difference
//   - a rule with a `corner-shape` of its own, which is left as it is written:
//     `corner-shape: round` is how a rule opts out. Thin bars do: a squircle
//     takes the round ends off them
//
// A squircle takes less off a corner than a circle of the same radius, so
// changing the shape alone makes an app look sharper. Every radius is therefore
// multiplied by one number, SCALE, which keeps `outer radius = inner radius +
// padding` true for nested corners. The number reaches the page as
// --squircle-scale, and is 1 where the browser cannot draw squircles (Safari
// and Firefox, which open the Web UIs): those show the corners as written.
//
// ShowTrakPortal has a copy of this file (scripts/squircle-css.js), as it does
// not use this repository. Change both.
const SCALE = 1.6;

const SCALE_RULES =
  ':root{--squircle-scale:1}' +
  `@supports (corner-shape:squircle){:root{--squircle-scale:${SCALE}}}`;

const RADIUS = /^border(-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius$/;
const SHAPE = /^corner(-[a-z-]+)?-shape$/;
const KEYWORD = /^(inherit|initial|unset|revert|revert-layer)$/;
const LENGTH = /^(\d*\.?\d+)(px|rem|em|%)?$/;

/** From these sizes up a radius means "as round as it goes": a circle or a pill. */
const ROUND_FROM = { px: 99, rem: 6, em: 2, '%': 50 };
/** Up to these sizes the shape of a corner cannot be seen. */
const TINY_UP_TO = { px: 3, rem: 0.1875 };

/**
 * The declarations of a stylesheet, block by block: where each one's value is,
 * and what it says. Comments, strings and brackets are stepped over, so a `;`
 * or `}` in one of them ends nothing.
 * @param {string} css
 */
function readBlocks(css) {
  const blocks = [];
  const open = [];
  let from = 0;
  let depth = 0;

  const declare = (to) => {
    const block = open[open.length - 1];
    if (!block) return;
    // A comment becomes as many spaces, so that positions stay true.
    const text = css
      .slice(from, to)
      .replace(/\/\*[\s\S]*?\*\//g, (comment) => ' '.repeat(comment.length));
    const found = /^(\s*([\w-]+)\s*:\s*)([\s\S]*?)\s*(!\s*important)?\s*$/i.exec(text);
    if (!found) return;
    const [, before, name, value, important] = found;
    const start = from + before.length;
    block.push({
      name: name.toLowerCase(),
      value,
      important: Boolean(important),
      start,
      valueEnd: start + value.length,
      end: from + text.trimEnd().length,
    });
  };

  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (c === '\\') {
      i++;
    } else if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? css.length : end + 1;
    } else if (c === '"' || c === "'") {
      for (i++; i < css.length && css[i] !== c; i++) if (css[i] === '\\') i++;
    } else if (c === '(') {
      depth++;
    } else if (c === ')') {
      depth--;
    } else if (depth === 0 && c === '{') {
      const block = [];
      blocks.push(block);
      open.push(block);
      from = i + 1;
    } else if (depth === 0 && (c === ';' || c === '}')) {
      declare(i);
      if (c === '}') open.pop();
      from = i + 1;
    }
  }
  return blocks;
}

/** A value's parts, split at the spaces outside its brackets. */
function splitValue(value) {
  const parts = [''];
  let depth = 0;
  for (const c of value) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (/\s/.test(c) && depth === 0) parts.push('');
    else parts[parts.length - 1] += c;
  }
  return parts.filter(Boolean);
}

/** @returns {'zero' | 'tiny' | 'round' | 'corner'} what one radius is for */
function kindOf(part) {
  if (/pill/.test(part)) return 'round';
  const length = LENGTH.exec(part);
  if (!length) return 'corner';
  const size = Number(length[1]);
  const unit = length[2] || 'px';
  if (size === 0) return 'zero';
  if (size >= ROUND_FROM[unit]) return 'round';
  if (size <= TINY_UP_TO[unit]) return 'tiny';
  return 'corner';
}

/**
 * What a radius becomes, and the shape that goes with it. A shape of null says
 * nothing about it: the corner is square, or too small to matter.
 * @param {string} value
 * @returns {{ value: string, shape: string | null }}
 */
function squircleRadius(value) {
  if (KEYWORD.test(value)) return { value, shape: value };
  const parts = splitValue(value);
  const kinds = parts.filter((part) => part !== '/').map(kindOf);
  // Said out loud, because another rule may have made the same element a squircle.
  if (kinds.includes('round')) return { value, shape: 'round' };
  if (!kinds.includes('corner')) return { value, shape: null };
  return {
    value: parts
      .map((part) =>
        part === '/' || kindOf(part) === 'zero' ? part : `calc(${part} * var(--squircle-scale))`
      )
      .join(' '),
    shape: 'squircle',
  };
}

/**
 * The stylesheet with squircle corners. One without a rounded corner comes back
 * unchanged.
 * @param {string} css
 * @returns {string}
 */
function squircleCss(css) {
  const edits = [];
  for (const block of readBlocks(css)) {
    if (block.some(({ name }) => SHAPE.test(name))) continue;
    for (const { name, value, important, start, valueEnd, end } of block) {
      const radius = RADIUS.exec(name);
      if (!radius) continue;
      const next = squircleRadius(value);
      if (!next.shape) continue;
      const property = `corner${radius[1] || ''}-shape`;
      edits.push({ from: start, to: valueEnd, text: next.value });
      edits.push({
        from: end,
        to: end,
        text: `;${property}:${next.shape}${important ? '!important' : ''}`,
      });
    }
  }
  if (!edits.length) return css;

  let out = '';
  let at = 0;
  for (const { from, to, text } of edits.sort((a, b) => a.from - b.from)) {
    out += css.slice(at, from) + text;
    at = to;
  }
  // At the end: @charset and @import only count at the start of a stylesheet.
  return `${out}${css.slice(at)}\n${SCALE_RULES}\n`;
}

module.exports = { squircleCss, squircleRadius, SCALE };
