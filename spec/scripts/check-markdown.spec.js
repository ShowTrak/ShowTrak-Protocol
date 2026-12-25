// scripts/check-markdown.js: the link check the apps run on their Markdown
// files (`npm run lint`, the pre-commit hook), in place of @eslint/markdown.
//
// What matters is in both directions. A link that leads nowhere must be
// reported: a reference with no definition, a link to a heading that was
// renamed, a release heading in a changelog whose compare link was never added.
// And nothing else may be: a false report stops a commit, so code, HTML and
// ordinary links have to pass. The documents below were compared with what
// @eslint/markdown's own rules reported for them before it was removed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  checkMarkdown,
  checkMarkdownFiles,
  listMarkdownFiles,
  runCheckMarkdown,
  slugify,
} = require('../../scripts/check-markdown');

/** The problems of a document as `line:column message` strings. */
const check = (text) =>
  checkMarkdown(text).map(({ line, column, message }) => `${line}:${column} ${message}`);

const NOT_FOUND = (label) => `Label reference '${label}' not found.`;
const NO_ANCHOR = (fragment) =>
  `Link to '#${fragment}': no heading or anchor of that name in this file.`;

test('a reference with a definition passes, in each of its three forms', () => {
  assert.deepEqual(check('[text][label]\n\n[label]: https://example.com\n'), []);
  assert.deepEqual(check('[label][]\n\n[label]: https://example.com\n'), []);
  assert.deepEqual(check('[label]\n\n[label]: https://example.com\n'), []);
  assert.deepEqual(check('![alt][image]\n\n[image]: ./logo.png\n'), []);
});

test('a reference with no definition is reported, in each form', () => {
  assert.deepEqual(check('See [text][label].\n'), [`1:5 ${NOT_FOUND('label')}`]);
  assert.deepEqual(check('See [label][].\n'), [`1:5 ${NOT_FOUND('label')}`]);
  assert.deepEqual(check('See [label].\n'), [`1:5 ${NOT_FOUND('label')}`]);
  // One wrong label among several on a line.
  assert.deepEqual(check('[a][x] and [b][y]\n\n[x]: https://example.com\n'), [
    `1:12 ${NOT_FOUND('y')}`,
  ]);
});

test('labels match whatever their case or spacing', () => {
  assert.deepEqual(check('[a][Docs Site] [b][docs   site]\n\n[DOCS SITE]: https://e.com\n'), []);
});

test('an escaped bracket is text, not a reference', () => {
  assert.deepEqual(check('Pass \\[optional\\] arguments.\n'), []);
  assert.deepEqual(check('Pass \\[optional] arguments.\n'), []);
});

test('the badges of a README: an image reference inside a link', () => {
  const Definitions = '\n[badge]: https://e.com/b.svg\n[releases]: https://e.com/releases\n';
  assert.deepEqual(check(`[![Release][badge]][releases]\n${Definitions}`), []);
  assert.deepEqual(check(`[![Release][badge]](https://e.com) [r][releases]\n${Definitions}`), []);
  assert.deepEqual(check('[![Release][badge]][releases]\n\n[badge]: https://e.com/b.svg\n'), [
    `1:20 ${NOT_FOUND('releases')}`,
  ]);
  assert.deepEqual(check('[![Release][badge]][releases]\n\n[releases]: https://e.com\n'), [
    `1:3 ${NOT_FOUND('badge')}`,
  ]);
});

test('a changelog: every release heading needs its compare link', () => {
  const Headings = '## [Unreleased]\n\n## [2.0.1] - 2026-11-19\n\n## [2.0.0] - 2026-11-01\n\n';
  const Links = [
    '[Unreleased]: https://e.com/compare/v2.0.1...HEAD',
    '[2.0.1]: https://e.com/compare/v2.0.0...v2.0.1',
    '[2.0.0]: https://e.com/releases/tag/v2.0.0',
  ];
  assert.deepEqual(check(Headings + Links.join('\n') + '\n'), []);
  // The heading was added, its link was not.
  assert.deepEqual(check(Headings + [Links[0], Links[2]].join('\n') + '\n'), [
    `3:4 ${NOT_FOUND('2.0.1')}`,
  ]);
  // The link is there for a release that has no heading.
  assert.deepEqual(check('## [2.0.0] - 2026-11-01\n\n' + Links.slice(1).join('\n') + '\n'), [
    "3:1 Definition '2.0.1' is never used.",
  ]);
});

test('definitions: one defined twice, one never used, one with no address', () => {
  assert.deepEqual(check('[a]\n\n[a]: https://e.com\n[A]: https://e.org\n'), [
    "4:1 Label 'A' is already defined.",
  ]);
  assert.deepEqual(check('Text.\n\n[a]: https://e.com\n'), ["3:1 Definition 'a' is never used."]);
  assert.deepEqual(check('[a]\n\n[a]: #\n'), ["3:1 Definition 'a' has no address."]);
  assert.deepEqual(check('[a]\n\n[a]: <>\n'), ["3:1 Definition 'a' has no address."]);
  assert.deepEqual(check('[a]\n\n[a]:\n'), ["3:1 Definition 'a' has no address."]);
});

test('definitions in the forms Markdown allows pass', () => {
  assert.deepEqual(check('[a]\n\n[a]: <https://e.com/a b>\n'), []);
  assert.deepEqual(check('[a]\n\n[a]: https://e.com "A title with [brackets]"\n'), []);
  assert.deepEqual(check('[a]\n\n   [a]: https://e.com\n'), []);
  assert.deepEqual(check('[a]\n\n[a]:\n  https://e.com\n'), []);
  assert.deepEqual(check('> [a]\n>\n> [a]: https://e.com\n'), []);
  // The comment idiom, as often as wanted.
  assert.deepEqual(check('Text.\n\n[//]: # (a note)\n[//]: # (another)\n'), []);
  // A footnote and its text.
  assert.deepEqual(check('Text.[^1]\n\n[^1]: The note.\n'), []);
});

test('an inline link or image must have an address', () => {
  assert.deepEqual(check('[text](https://e.com) ![alt](a.png "Title")\n'), []);
  assert.deepEqual(check('[text]()\n'), ['1:7 Link has no address.']);
  assert.deepEqual(check('[text](#)\n'), ['1:7 Link has no address.']);
  assert.deepEqual(check('![alt]()\n'), ['1:7 Link has no address.']);
  // The link around a badge.
  assert.deepEqual(check('[![Windows][w]]()\n\n[w]: https://e.com/w.svg\n'), [
    '1:16 Link has no address.',
  ]);
  assert.deepEqual(check('[a](https://e.com) [b]() [c](https://e.org)\n'), [
    '1:23 Link has no address.',
  ]);
});

test('nothing inside an address or a title is read as a reference', () => {
  assert.deepEqual(check('[a](https://e.com/x[1].png)\n'), []);
  assert.deepEqual(check('[a](https://e.com/wiki/Thing_(disambiguation) "see [b]")\n'), []);
  assert.deepEqual(check('[a](<my file [1].md>)\n'), []);
  assert.deepEqual(check('[a](<my file.md> "Title")\n'), []);
});

test('an address in angle brackets may have spaces before it', () => {
  assert.deepEqual(check('[site]( <https://example.com> )\n'), []);
  assert.deepEqual(check('[doc]( <my file [1].md> "Title" )\n'), []);
  assert.deepEqual(check('[site]( <> )\n'), ['1:7 Link has no address.']);
  // Anywhere else, what follows a parenthesis in angle brackets is HTML or an
  // address written out, and is not read.
  assert.deepEqual(check('Press it (<kbd title="[x]">X</kbd>) twice.\n'), []);
  assert.deepEqual(check('See the site (<https://e.com/a[1]>).\n'), []);
});

test('a title may hold a parenthesis, and an address has its own in pairs', () => {
  assert.deepEqual(check('[a](https://e.com "see ) [b]")\n'), []);
  assert.deepEqual(check('[a](https://e.com "see ( [b]")\n'), []);
  assert.deepEqual(check("[a](https://e.com 'see ) [b]')\n"), []);
  assert.deepEqual(check('[a](https://e.com (see [b]))\n'), []);
  assert.deepEqual(check('[a](https://e.com "a \\" ) [b]")\n'), []);
  assert.deepEqual(check('[a](<https://e.com/a) b> "see ) [b]")\n'), []);
  // Such a link is checked like any other.
  assert.deepEqual(check('[a](#nope "see ( [b]")\n'), [`1:4 ${NO_ANCHOR('nope')}`]);
  assert.deepEqual(check('[a](<> "see ) [b]")\n'), ['1:4 Link has no address.']);
  // What Markdown does not read as a link stays text, brackets and all.
  assert.deepEqual(check('[a](https://e.com "title" [b])\n'), [`1:27 ${NOT_FOUND('b')}`]);
});

test('an escaped opening bracket leaves no link to check', () => {
  assert.deepEqual(check('\\[example]()\n'), []);
  assert.deepEqual(check('Call fn\\[0](x) and \\[a](#nowhere).\n'), []);
  assert.deepEqual(check('No bracket before it](#nowhere) at all.\n'), []);
  // With its bracket it is a link, whatever is escaped in its text.
  assert.deepEqual(check('[\\[example\\]]()\n'), ['1:14 Link has no address.']);
  assert.deepEqual(check('\\[a] [b](#nowhere)\n'), [`1:9 ${NO_ANCHOR('nowhere')}`]);
});

test('a link to a heading of the same file must find it', () => {
  const Document = '# ShowTrak Kit\n\n## Getting Started\n\nText.\n\n';
  assert.deepEqual(check(`${Document}[a](#getting-started) [b](#showtrak-kit) [c](#top)\n`), []);
  assert.deepEqual(check(`${Document}[a](#Getting-Started)\n`), []);
  assert.deepEqual(check(`${Document}[a](#getting-going)\n`), [
    `7:4 ${NO_ANCHOR('getting-going')}`,
  ]);
  // Through a definition too.
  assert.deepEqual(check(`${Document}[a][start]\n\n[start]: #getting-started\n`), []);
  assert.deepEqual(check(`${Document}[a][start]\n\n[start]: #starting\n`), [
    `9:1 ${NO_ANCHOR('starting')}`,
  ]);
  // Around a badge.
  assert.deepEqual(
    check(`${Document}[![Windows][w]](#getting-started) [![mac][w]](#nope)\n\n[w]: a.svg\n`),
    [`7:46 ${NO_ANCHOR('nope')}`]
  );
});

test('heading anchors are GitHub’s', () => {
  const Cases = [
    ['## What’s new in 2.0? (beta)', 'whats-new-in-20-beta'],
    ['## The `shared/` kit', 'the-shared-kit'],
    ['## snake_case_name', 'snake_case_name'],
    ['## A *very* **bold** claim', 'a-very-bold-claim'],
    ['## See [the docs](https://e.com) now', 'see-the-docs-now'],
    ['## See [the docs][d] now', 'see-the-docs-now'],
    ['## The <kbd>X</kbd> key', 'the-x-key'],
    ['## Trailing hashes ##', 'trailing-hashes'],
    ['## Café & Bar', 'café--bar'],
    // A character reference is the character it stands for.
    ['## Coffee &amp; Tea', 'coffee--tea'],
    ['## Caf&#233; &#x26; Bar', 'café--bar'],
    ['## &lt;video&gt; tags', 'video-tags'],
    ['## The `&amp;` entity', 'the-amp-entity'],
    ['## A \\&amp; B', 'a-amp-b'],
    ['## Press (<kbd>X</kbd>) now', 'press-x-now'],
    // Inline code is read as it is written: a tag in it is text.
    ['## The `<button>` element', 'the-button-element'],
    ['## Use `<a id="x">` here', 'use-a-idx-here'],
    ['## `<b>` beside <b>bold</b>', 'b-beside-bold'],
    // It is found where GitHub finds it: a backtick in a tag opens none, nor
    // does an escaped one, nor a run with no run of its length after it.
    ['## <span title="`">Hello</span> `world`', 'hello-world'],
    ['## \\`<b>bold</b>\\` end', 'bold-end'],
    ['## ``<i>x</i>` end', 'x-end'],
    ['## ``a &amp; b` c', 'a--b-c'],
    // An escaped `<` starts no tag, and neither does one with no `>` after it.
    ['## \\<b> is text', 'b-is-text'],
    ['## <foo `&amp;`', 'foo-amp'],
    ['###### Deep', 'deep'],
    ['Setext Title\n============', 'setext-title'],
    ['Setext Section\n--------------', 'setext-section'],
  ];
  for (const [Heading, Anchor] of Cases) {
    const Document = `${Heading}\n\n[link](#${Anchor})\n\n[d]: https://e.com\n`;
    assert.deepEqual(
      check(Document).filter((Problem) => Problem.includes('#')),
      [],
      Heading
    );
  }
  assert.deepEqual(check('## Café menu\n\n[a](#caf%C3%A9-menu)\n'), []);
  assert.deepEqual(check('## Coffee &amp; Tea\n\n[a](#coffee-amp-tea)\n'), [
    `3:4 ${NO_ANCHOR('coffee-amp-tea')}`,
  ]);
  assert.deepEqual(check('## The `<button>` element\n\n[a](#the--element)\n'), [
    `3:4 ${NO_ANCHOR('the--element')}`,
  ]);
  assert.equal(slugify('Hello, World! (v2.0)'), 'hello-world-v20');
});

test('repeated headings are numbered, as on GitHub', () => {
  const Document = '## Usage\n\n## Usage\n\n## Usage\n\n';
  assert.deepEqual(check(`${Document}[a](#usage) [b](#usage-1) [c](#usage-2)\n`), []);
  assert.deepEqual(check(`${Document}[a](#usage-3)\n`), [`7:4 ${NO_ANCHOR('usage-3')}`]);
  // A number that a heading already has is passed over, wherever that heading is.
  const After = '## Usage\n\n## Usage\n\n## Usage-1\n\n';
  assert.deepEqual(check(`${After}[a](#usage) [b](#usage-1) [c](#usage-1-1)\n`), []);
  assert.deepEqual(check(`${After}[a](#usage-2)\n`), [`7:4 ${NO_ANCHOR('usage-2')}`]);
  const Before = '## Usage-1\n\n## Usage\n\n## Usage\n\n';
  assert.deepEqual(check(`${Before}[a](#usage) [b](#usage-1) [c](#usage-2)\n`), []);
  assert.deepEqual(check(`${Before}[a](#usage-1-1)\n`), [`7:4 ${NO_ANCHOR('usage-1-1')}`]);
});

test('an HTML anchor is a place to link to', () => {
  assert.deepEqual(check('<a id="install"></a>\n\n[a](#install)\n'), []);
  assert.deepEqual(check('<a name="Install"></a>\n\n[a](#install)\n'), []);
  assert.deepEqual(check('<h2 id="custom">Title</h2>\n\n[a](#custom)\n'), []);
  // A tag that goes on to the next line counts as well.
  assert.deepEqual(check('<a id="install"\n   href="#top">up</a>\n\n[a](#install)\n'), []);
  // In inline code a tag is text: it makes no anchor.
  assert.deepEqual(check('`<a id="install"></a>`\n\n[a](#install)\n'), [
    `3:4 ${NO_ANCHOR('install')}`,
  ]);
  assert.deepEqual(check('`<a id="one">` and <a id="two"></a>\n\n[a](#two) [b](#one)\n'), [
    `3:14 ${NO_ANCHOR('one')}`,
  ]);
  // Between escaped backticks, or runs of different lengths, it is a tag still.
  assert.deepEqual(check('\\`<a id="install"></a>\\`\n\n[a](#install)\n'), []);
  assert.deepEqual(check('``<a id="install"></a>`\n\n[a](#install)\n'), []);
  // After an escaped backtick the next one opens code.
  assert.deepEqual(check('\\``<a id="x"></a>`\n\n[a](#x)\n'), [`3:4 ${NO_ANCHOR('x')}`]);
  // A `<` with no `>` after it starts no tag: the code after it is code.
  assert.deepEqual(check('Text <value and `<a id="ghost"></a>`\n\n[a](#ghost)\n'), [
    `3:4 ${NO_ANCHOR('ghost')}`,
  ]);
});

test('a heading inside a quote is a place to link to', () => {
  assert.deepEqual(check('> ## Usage\n\n[a](#usage)\n'), []);
  assert.deepEqual(check('>## Tight\n\n[a](#tight)\n'), []);
  assert.deepEqual(check('> > ### Deep *down*\n\n[a](#deep-down)\n'), []);
  assert.deepEqual(check('> Setext\n> ------\n\n[a](#setext)\n'), []);
  // An underline belongs to the line above it only at the same depth.
  assert.deepEqual(check('> one\n> > two\n> > ===\n\n[a](#two) [b](#one)\n'), [
    `5:14 ${NO_ANCHOR('one')}`,
  ]);
  // In a quoted fence it is code still.
  assert.deepEqual(check('> ```sh\n> # install\n> ```\n\n[a](#install)\n'), [
    `5:4 ${NO_ANCHOR('install')}`,
  ]);
});

test('code is not read: fenced, inline, or a heading-like line inside a fence', () => {
  assert.deepEqual(check('```js\nconst a = b[0][1]; // [x]\n[y]: nothing\n```\n'), []);
  assert.deepEqual(check('~~~\n[x][y]\n~~~\n'), []);
  assert.deepEqual(check('````md\n```\n[x][y]\n```\n````\n'), []);
  assert.deepEqual(check('- item\n\n  ```sh\n  echo "[x]"\n  ```\n'), []);
  assert.deepEqual(check('Use `arr[0]`, ``a[1]`b[2]`` and `[x][y]` here.\n'), []);
  assert.deepEqual(check('[`arr[0]` docs][d]\n\n[d]: https://e.com\n'), []);
  // An escaped backtick opens no code, nor does a run that no run of its
  // length closes: what follows is text.
  assert.deepEqual(check('Use \\` and [label] and \\` here.\n'), [`1:12 ${NOT_FOUND('label')}`]);
  assert.deepEqual(check('``a [label] `\n'), [`1:5 ${NOT_FOUND('label')}`]);
  assert.deepEqual(check('``a ` [label]``\n'), []);
  // A shell comment in a fence is not a heading.
  assert.deepEqual(check('```sh\n# install\n```\n\n[a](#install)\n'), [
    `5:4 ${NO_ANCHOR('install')}`,
  ]);
  // What follows the fence is read again.
  assert.deepEqual(check('```\ncode\n```\n\n[missing]\n'), [`5:1 ${NOT_FOUND('missing')}`]);
});

test('HTML is not read: tags, their attributes, comments', () => {
  assert.deepEqual(check('<p align="center"><img src="a.png" alt="[logo]"></p>\n'), []);
  assert.deepEqual(check('<!-- [x][y] -->\n\nText.\n'), []);
  assert.deepEqual(check('<!--\n[x][y]\n[z]: #\n## Heading\n-->\n\n[a](#heading)\n'), [
    `7:4 ${NO_ANCHOR('heading')}`,
  ]);
  assert.deepEqual(check('<https://e.com/a[1]>\n'), []);
});

test('a task list’s checkboxes are not references', () => {
  assert.deepEqual(check('- [ ] to do\n- [x] done\n* [X] done\n1. [ ] numbered\n'), []);
  // Elsewhere on the line they are brackets like any other.
  assert.deepEqual(check('- item [x]\n'), [`1:8 ${NOT_FOUND('x')}`]);
  // In a quote, however deep, a checkbox is a checkbox still.
  assert.deepEqual(check('> - [x] done\n> - [ ] to do\n>> 1. [X] deep\n> > * [ ] spaced\n'), []);
  assert.deepEqual(check('> - item [x]\n'), [`1:10 ${NOT_FOUND('x')}`]);
  assert.deepEqual(check('> [x] not a list item\n'), [`1:3 ${NOT_FOUND('x')}`]);
});

test('the text of a footnote is read like any other text', () => {
  const Use = 'Text.[^1]\n\n';
  assert.deepEqual(
    check(`${Use}[^1]: See [the docs](https://e.com) and [more][m].\n\n[m]: https://e.org\n`),
    []
  );
  assert.deepEqual(check(`${Use}[^1]: See [docs][missing].\n`), [`3:11 ${NOT_FOUND('missing')}`]);
  assert.deepEqual(check(`${Use}[^1]: See [there](#nowhere) or [here]().\n`), [
    `3:18 ${NO_ANCHOR('nowhere')}`,
    '3:38 Link has no address.',
  ]);
  assert.deepEqual(check(`## Notes\n\n${Use}[^1]: Back to [the notes](#notes).\n`), []);
  // Its first word is text, not an address.
  assert.deepEqual(check(`${Use}[^1]: #1 in the list.\n`), []);
  // The label in front is the definition itself, not a use of it.
  assert.deepEqual(check('[^1]: Never referred to.\n'), ["1:1 Definition '^1' is never used."]);
  // Code in it is code.
  assert.deepEqual(check(`${Use}[^1]: Use \`arr[0]\` there.\n`), []);
});

test('references are found in lists, tables and quotes', () => {
  const Definitions = '\n[y]: https://e.com\n[z]: https://e.org\n';
  assert.deepEqual(check(`- item [x][y]\n- other [z]\n${Definitions}`), []);
  assert.deepEqual(check(`| a | b |\n|---|---|\n| [x][y] | [z] |\n${Definitions}`), []);
  assert.deepEqual(check(`> quote [x][y] and [z]\n${Definitions}`), []);
  assert.deepEqual(check('| a |\n|---|\n| [x][nope] |\n'), [`3:3 ${NOT_FOUND('nope')}`]);
});

test('a second pair of brackets holding only spaces is not a reference', () => {
  assert.deepEqual(check('[a][ ]\n\n[a]: https://e.com\n'), [
    "1:1 Reference '[a][ ]' has a blank label.",
    "3:1 Definition 'a' is never used.",
  ]);
});

test('problems come in reading order, and Windows line endings change nothing', () => {
  const Document = ['[a][one]', '', '[b](#nope) [c]()', '', '[two]: https://e.com', ''];
  const Expected = [
    `1:1 ${NOT_FOUND('one')}`,
    `3:4 ${NO_ANCHOR('nope')}`,
    '3:15 Link has no address.',
    "5:1 Definition 'two' is never used.",
  ];
  assert.deepEqual(check(Document.join('\n')), Expected);
  assert.deepEqual(check(Document.join('\r\n')), Expected);
  assert.deepEqual(check(''), []);
});

/** A repository in a temp folder: { 'relative/path': content }. */
function makeTree(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-protocol-check-markdown-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(root, ...file.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

test('every Markdown file of the repository is checked, and nothing that is not its own', (t) => {
  const root = makeTree(t, {
    'README.md': '# App\n',
    'DEVELOPMENT.MD': '# Development\n',
    'docs/guide/setup.md': '# Setup\n',
    '.github/copilot-instructions.md': '# Instructions\n',
    'src/notes.txt': '[x][y]',
    // Dependencies, build output, vendored files, the kit's own checkout, tools' folders.
    'node_modules/pkg/README.md': '[x][y]',
    'docs/node_modules/pkg/README.md': '[x][y]',
    'dist/UI/README.md': '[x][y]',
    'dist-test/README.md': '[x][y]',
    'out/make/README.md': '[x][y]',
    'coverage/README.md': '[x][y]',
    'src/UI/vendors/lib/README.md': '[x][y]',
    'scripts/vendor/README.md': '[x][y]',
    'shared/README.md': '[x][y]',
    '.git/description.md': '[x][y]',
    '.vscode/notes.md': '[x][y]',
    'e2e/work/app/README.md': '[x][y]',
  });
  assert.deepEqual(listMarkdownFiles(root, ['e2e/work']), [
    '.github/copilot-instructions.md',
    'DEVELOPMENT.MD',
    'README.md',
    'docs/guide/setup.md',
  ]);
  // Without the extra folder to skip, what is in it is checked.
  assert.ok(listMarkdownFiles(root).includes('e2e/work/app/README.md'));
  assert.deepEqual(checkMarkdownFiles(root, ['e2e/work/']), []);
  assert.deepEqual(checkMarkdownFiles(root), [
    { file: 'e2e/work/app/README.md', line: 1, column: 1, message: NOT_FOUND('y') },
  ]);
});

test('the command prints each problem with its place and fails; silent when all is well', (t) => {
  const Printed = [];
  t.mock.method(console, 'error', (Line) => Printed.push(Line));
  const SavedExitCode = process.exitCode;
  t.after(() => {
    process.exitCode = SavedExitCode;
  });

  const Good = makeTree(t, { 'README.md': '# App\n\n[site](https://e.com)\n' });
  process.exitCode = undefined;
  assert.equal(runCheckMarkdown({ root: Good }), 0);
  assert.deepEqual(Printed, []);
  assert.equal(process.exitCode, undefined);

  const Bad = makeTree(t, {
    'README.md': '# App\n\n[site][home]\n',
    'docs/guide.md': '[a](#nowhere)\n',
  });
  assert.equal(runCheckMarkdown({ root: Bad }), 2);
  assert.deepEqual(Printed, [
    `README.md:3:1  ${NOT_FOUND('home')}`,
    `docs/guide.md:1:4  ${NO_ANCHOR('nowhere')}`,
    '\n2 Markdown link problem(s).',
  ]);
  assert.equal(process.exitCode, 1);
});

test('this repository’s own Markdown passes', () => {
  const ROOT = path.join(__dirname, '..', '..');
  const Files = listMarkdownFiles(ROOT, ['e2e/work']);
  assert.ok(Files.includes('README.md'));
  assert.deepEqual(checkMarkdownFiles(ROOT, ['e2e/work']), []);
});
