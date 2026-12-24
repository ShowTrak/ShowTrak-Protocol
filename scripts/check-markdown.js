// Checks the links inside a repository's Markdown files.
//
//   node scripts/check-markdown.js [folder to skip ...]
//
// In an app this is `npm run lint:md`, part of `npm run lint` and of the
// pre-commit hook, through its scripts/check-markdown.js. It took over from
// @eslint/markdown, which brought about 70 packages into each app's
// development tree to lint a README and a few documents. What is kept of that
// lint is the part that finds a link leading nowhere; its style rules (heading
// order, a language on every code fence, alt text on images) are gone.
//
// Checked, in every .md file under the root:
//
//   - a reference, `[text][label]`, `[label][]` or `[label]`, whose label has
//     no definition (`[label]: url`). As in the lint before, square brackets in
//     ordinary text count as one: write `\[` to mean a bracket.
//   - a label defined twice, a definition nothing refers to, and a definition
//     with no address
//   - a link to a heading of the same file (`#heading`) that is not there
//   - a link or an image with no address: `[text]()`
//
// Not checked: links to other files and to the web.
//
// It reads the files line by line rather than parsing Markdown in full. Fenced
// code, inline code, HTML tags and HTML comments are left out; a reference or a
// link has to be on one line to be seen (one that wraps is not reported).
const fs = require('node:fs');
const path = require('node:path');

// Folders never looked into: dependencies, build output, vendored files, and
// the shared/ submodule, which is checked in its own repository. Other
// dot-folders are skipped too; .github is the one that holds documents.
const SKIP_DIRECTORIES = new Set([
  'node_modules',
  'dist',
  'dist-test',
  'out',
  'coverage',
  'vendor',
  'vendors',
  'shared',
]);

// Stands in for a bracket or backslash inside inline code, where neither means
// anything: the text keeps its length, so columns stay right.
const MASKED = '';

const BRACKETS = /\[((?:\\.|[^[\]\\])*)\]/g;
const SECOND_BRACKETS = /\[((?:\\.|[^[\]\\])*)\]/y;
const DEFINITION = /^ {0,3}(?:> ?)*\[((?:\\.|[^[\]\\])+)\]:\s*(.*)$/;
const TASK_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s/;
const ATX_HEADING = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const HTML_ANCHOR = /<[^>]+\s(?:id|name)\s*=\s*["']?([^"'\s>]+)["']?/gi;
// Not straight after `(`: there `<...>` is a link's address, `[text](<a b.md>)`.
const HTML_TAG = /(?<!\()<\/?[A-Za-z][^<>]*>/g;
const AUTOLINK = /(?<!\()<[A-Za-z][A-Za-z0-9+.-]*:[^<>\s]*>/g;
// Labels that are comments by convention: `[//]: # (a note)`.
const COMMENT_LABELS = new Set(['//']);

const blank = (text) => text.replace(/[^\n]/g, ' ');

/** A label as Markdown compares it: case and the amount of white space do not count. */
function normalizeLabel(label) {
  return label.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The anchor GitHub gives a heading, before it numbers the duplicates. */
function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{Nd}\p{Nl}\p{Pc}\- ]/gu, '')
    .replace(/ /g, '-');
}

/**
 * The document's lines, twice over. `lines` has HTML comments and fenced code
 * blanked out. `prose` has, on top of that, HTML tags blanked and the brackets
 * inside inline code masked: what is left of a line is text whose brackets
 * mean something.
 */
function readLines(text) {
  let fence = null;
  const lines = text
    .replace(/<!--[\s\S]*?-->/g, blank)
    .split(/\r?\n/)
    .map((line) => {
      const marker = /^\s*(?:> ?)*(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (marker && marker[1].startsWith(fence) && marker[2].trim() === '') fence = null;
        return '';
      }
      // A backtick fence has no backtick after it: that would be inline code.
      if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
        fence = marker[1];
        return '';
      }
      return line;
    });
  const prose = lines.map((line) =>
    line
      .replace(/(`+)(.*?[^`])\1(?!`)/g, (span) => span.replace(/[[\]\\]/g, MASKED))
      .replace(AUTOLINK, blank)
      .replace(HTML_TAG, blank)
  );
  return { lines, prose };
}

/** The text of a heading as it is read: no emphasis, code, link or HTML syntax. */
function headingText(source) {
  return source
    .replace(HTML_TAG, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(/[`*~[\]]/g, '')
    .replace(/\\(.)/g, '$1')
    .trim();
}

/** Every anchor a `#fragment` link in this file may point at. */
function collectAnchors(lines) {
  const anchors = new Set(['top']);
  const seen = new Map();
  const addHeading = (source) => {
    // GitHub keeps an underscore inside a word and drops one that marks
    // emphasis, so both readings are accepted.
    const text = headingText(source);
    for (const reading of new Set([text, text.replace(/_/g, '')])) {
      const slug = slugify(reading);
      const count = seen.get(slug) ?? 0;
      seen.set(slug, count + 1);
      anchors.add(count === 0 ? slug : `${slug}-${count}`);
    }
  };
  lines.forEach((line, index) => {
    const atx = ATX_HEADING.exec(line);
    if (atx) addHeading(atx[1]);
    else if (index > 0 && SETEXT_UNDERLINE.test(line) && lines[index - 1].trim() !== '') {
      addHeading(lines[index - 1]);
    }
    for (const match of line.matchAll(HTML_ANCHOR)) anchors.add(match[1].toLowerCase());
  });
  return anchors;
}

/** Whether the character at `index` is escaped, and so is text: `\[`. */
function isEscaped(line, index) {
  let backslashes = 0;
  while (line[index - 1 - backslashes] === '\\') backslashes += 1;
  return backslashes % 2 === 1;
}

/** Where an inline link's `(address "title")` ends, or -1 when it does not on this line. */
function closingParenthesis(line, open) {
  let depth = 0;
  for (let index = open; index < line.length; index += 1) {
    const char = line[index];
    if (char === '\\') index += 1;
    else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** The address in `address "title"`: the part before the title. */
function linkAddress(inside) {
  const trimmed = inside.trim();
  if (trimmed.startsWith('<')) {
    const close = trimmed.indexOf('>');
    return close === -1 ? trimmed.slice(1) : trimmed.slice(1, close);
  }
  return trimmed.split(/\s/)[0] ?? '';
}

/**
 * The inline links and images on a line: every `](address "title")`, the one
 * that closes a link around an image included. Calls `found(column, address)`
 * for each, and returns the line with what is between the parentheses blanked,
 * so that nothing in an address or a title is read as a reference.
 */
function scanInlineLinks(line, found) {
  let scanned = line;
  let from = 0;
  for (const match of line.matchAll(/\]\(/g)) {
    const open = match.index + 1;
    if (match.index < from || isEscaped(line, match.index)) continue;
    const close = closingParenthesis(line, open);
    if (close === -1) continue;
    found(open + 1, linkAddress(line.slice(open + 1, close)));
    scanned = scanned.slice(0, open + 1) + ' '.repeat(close - open - 1) + scanned.slice(close);
    from = close;
  }
  return scanned;
}

/**
 * The references on a line: `[text][label]`, `[label][]` and `[label]`. Calls
 * `use(column, label)` for each label referred to, and `report(column,
 * message)` for a reference that cannot be one.
 */
function scanReferences(line, use, report) {
  const task = TASK_ITEM.exec(line);
  BRACKETS.lastIndex = 0;
  let match;
  while ((match = BRACKETS.exec(line))) {
    const start = match.index;
    const end = BRACKETS.lastIndex;
    if (isEscaped(line, start)) {
      BRACKETS.lastIndex = start + 1;
      continue;
    }
    // The text of an inline link: scanInlineLinks dealt with its address.
    if (line[end] === '(') continue;

    let label = match[1];
    if (line[end] === '[') {
      SECOND_BRACKETS.lastIndex = end;
      const second = SECOND_BRACKETS.exec(line);
      if (second) {
        BRACKETS.lastIndex = SECOND_BRACKETS.lastIndex;
        if (second[1] !== '' && second[1].trim() === '') {
          report(start + 1, `Reference '${match[0]}${second[0]}' has a blank label.`);
          continue;
        }
        if (second[1] !== '') label = second[1];
      }
    } else if (task && end === task[0].trimEnd().length) {
      // A task list item's checkbox: `- [ ] to do`, `- [x] done`.
      continue;
    }
    if (label.trim() !== '') use(start + 1, label);
  }
}

/**
 * Check one Markdown document. Returns its problems in reading order, each
 * `{ line, column, message }` (both counted from 1).
 */
function checkMarkdown(text) {
  const { lines, prose } = readLines(text);
  const problems = [];
  const definitions = new Map();
  const uses = [];
  const fragments = [];

  prose.forEach((line, index) => {
    const lineNumber = index + 1;
    const report = (column, message) => problems.push({ line: lineNumber, column, message });
    const fragment = (column, address) => {
      if (address.length > 1 && address.startsWith('#')) {
        fragments.push({ line: lineNumber, column, fragment: address.slice(1) });
      }
    };

    // A definition is read from the line as written: its address may be in
    // angle brackets, which `prose` has blanked.
    const definition = DEFINITION.exec(lines[index]);
    if (definition) {
      const [, text, rest] = definition;
      const label = normalizeLabel(text);
      if (COMMENT_LABELS.has(label)) return;
      const column = lines[index].indexOf('[') + 1;
      if (definitions.has(label)) {
        report(column, `Label '${text}' is already defined.`);
        return;
      }
      definitions.set(label, { line: lineNumber, column, text, used: false });
      const address = linkAddress(rest);
      // The address may be on the next line; a footnote has text, not an address.
      const continues = rest.trim() === '' && (lines[index + 1] ?? '').trim() !== '';
      if ((address === '' || address === '#') && !continues && !label.startsWith('^')) {
        report(column, `Definition '${text}' has no address.`);
      }
      fragment(column, address);
      return;
    }

    const scanned = scanInlineLinks(line, (column, address) => {
      if (address === '' || address === '#') report(column, 'Link has no address.');
      fragment(column, address);
    });
    scanReferences(
      scanned,
      (column, label) => uses.push({ line: lineNumber, column, label }),
      report
    );
  });

  for (const use of uses) {
    const definition = definitions.get(normalizeLabel(use.label));
    if (definition) definition.used = true;
    else {
      problems.push({
        line: use.line,
        column: use.column,
        message: `Label reference '${use.label.trim()}' not found.`,
      });
    }
  }
  for (const { line, column, text: label, used } of definitions.values()) {
    if (!used) problems.push({ line, column, message: `Definition '${label}' is never used.` });
  }

  const anchors = collectAnchors(lines);
  for (const { line, column, fragment } of fragments) {
    let decoded = fragment;
    try {
      decoded = decodeURIComponent(fragment);
    } catch {
      // Not a valid escape sequence: compare it as written.
    }
    if (!anchors.has(decoded.toLowerCase())) {
      const message = `Link to '#${fragment}': no heading or anchor of that name in this file.`;
      problems.push({ line, column, message });
    }
  }

  return problems.sort((a, b) => a.line - b.line || a.column - b.column);
}

/**
 * The .md files under `root`, as sorted paths relative to it with forward
 * slashes. `skip` adds folders to leave out, relative to the root.
 */
function listMarkdownFiles(root, skip = []) {
  const skipped = new Set(skip.map((entry) => entry.split(path.sep).join('/').replace(/\/+$/, '')));
  const found = [];
  const walk = (relative) => {
    const entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true });
    for (const entry of entries) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name) || skipped.has(child)) continue;
        if (entry.name.startsWith('.') && entry.name !== '.github') continue;
        walk(child);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        found.push(child);
      }
    }
  };
  walk('');
  return found.sort();
}

/** Check every Markdown file under `root`. Returns `[{ file, line, column, message }]`. */
function checkMarkdownFiles(root, skip = []) {
  const problems = [];
  for (const file of listMarkdownFiles(root, skip)) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const problem of checkMarkdown(text)) problems.push({ file, ...problem });
  }
  return problems;
}

/**
 * The command: print each problem as `file:line:column  message` and fail the
 * process when there are any. Silent when there are none.
 */
function runCheckMarkdown({ root, skip = [] }) {
  const problems = checkMarkdownFiles(root, skip);
  for (const { file, line, column, message } of problems) {
    console.error(`${file}:${line}:${column}  ${message}`);
  }
  if (problems.length > 0) {
    console.error(`\n${problems.length} Markdown link problem(s).`);
    process.exitCode = 1;
  }
  return problems.length;
}

module.exports = {
  checkMarkdown,
  checkMarkdownFiles,
  listMarkdownFiles,
  runCheckMarkdown,
  slugify,
};

if (require.main === module) {
  runCheckMarkdown({ root: process.cwd(), skip: process.argv.slice(2) });
}
