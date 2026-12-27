// scripts/lib/squircle-css.js: the corners every app's stylesheets get as they
// are copied into dist/.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { squircleCss, squircleRadius, SCALE } = require('../../scripts/lib/squircle-css');
const { copyDir } = require('../../scripts/lib/copy-dir');

const SCALE_RULES =
  `\n:root{--squircle-scale:1}@supports (corner-shape:squircle)` +
  `{:root{--squircle-scale:${SCALE}}}\n`;
const scaled = (radius) => `calc(${radius} * var(--squircle-scale))`;
/** The stylesheet without the rules that are added at its end. */
const body = (css) => {
  const out = squircleCss(css);
  assert.ok(out.endsWith(SCALE_RULES), out);
  return out.slice(0, -SCALE_RULES.length);
};

test('a rounded corner becomes a squircle with a larger radius', () => {
  assert.equal(
    body('.tile { border-radius: 8px; color: red; }'),
    `.tile { border-radius: ${scaled('8px')};corner-shape:squircle; color: red; }`
  );
  assert.equal(
    body('.tile{color:red;border-radius:var(--tile-r)}'),
    `.tile{color:red;border-radius:${scaled('var(--tile-r)')};corner-shape:squircle}`
  );
  assert.equal(
    body('.a{border-radius:calc(var(--inner-r) - 1px)}'),
    `.a{border-radius:${scaled('calc(var(--inner-r) - 1px)')};corner-shape:squircle}`
  );
});

test('a radius with several values is scaled value by value, and a square corner stays square', () => {
  assert.equal(
    body('.a{border-radius:var(--ctl-r, 6px) 0 0 min(6px, 22%)}'),
    `.a{border-radius:${scaled('var(--ctl-r, 6px)')} 0 0 ${scaled('min(6px, 22%)')};corner-shape:squircle}`
  );
  assert.deepEqual(squircleRadius('8px / 12px'), {
    value: `${scaled('8px')} / ${scaled('12px')}`,
    shape: 'squircle',
  });
});

test('one corner gets the shape of that corner, and !important is kept on both', () => {
  assert.equal(
    body('.a{border-top-left-radius:var(--ctl-r) !important}'),
    `.a{border-top-left-radius:${scaled('var(--ctl-r)')} !important;corner-top-left-shape:squircle!important}`
  );
});

test('circles and pills are kept round, also where another rule makes a squircle', () => {
  for (const radius of ['50%', '999px', '99px', '50rem', '2em', 'var(--radius-pill)']) {
    assert.equal(
      body(`.a{border-radius:${radius}}`),
      `.a{border-radius:${radius};corner-shape:round}`
    );
  }
  assert.equal(body('.a{border-radius:inherit}'), '.a{border-radius:inherit;corner-shape:inherit}');
});

test('a stylesheet with no corner to change comes back as it was', () => {
  for (const css of [
    '',
    '.a{color:red}',
    '.a{border-radius:0}',
    '.a{border-top-left-radius:0!important}',
    '.a{border-radius:3px}',
    '.a{border-radius:0 0 3px 3px}',
    // The radius of a token is scaled where it is used, not twice
    ':root{--item-r:6px;--radius-pill:999px}',
  ]) {
    assert.equal(squircleCss(css), css);
  }
});

test('a rule that names its corner shape is left as it is written', () => {
  const Bar = '.bar{height:4px;border-radius:4px;corner-shape:round}';
  assert.equal(squircleCss(Bar), Bar);
  assert.equal(
    body(`${Bar}.tile{border-radius:8px}`),
    `${Bar}.tile{border-radius:${scaled('8px')};corner-shape:squircle}`
  );
  // So running it a second time changes no corner again
  const Once = body('.tile{border-radius:8px}');
  assert.equal(squircleCss(Once), Once);
});

test('comments, strings, urls and nested blocks do not confuse it', () => {
  const Css = [
    '@charset "UTF-8";',
    '/* .a { border-radius: 8px; } */',
    '.b::before { content: "}border-radius:8px;"; background: url(data:image/svg+xml;base64,AA==) }',
    '@media (max-width: 9px) { .c:hover { border-radius: /* why; */ 8px; } }',
    '.d { .e { border-radius: 12px } color: red; border-radius: 10px }',
  ];
  assert.equal(
    body(Css.join('\n')),
    [
      Css[0],
      Css[1],
      Css[2],
      `@media (max-width: 9px) { .c:hover { border-radius: /* why; */ ${scaled('8px')};corner-shape:squircle; } }`,
      `.d { .e { border-radius: ${scaled('12px')};corner-shape:squircle } color: red; border-radius: ${scaled('10px')};corner-shape:squircle }`,
    ].join('\n')
  );
});

test('copyDir gives stylesheets their corners and copies every other file byte for byte', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-protocol-squircle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'src');
  fs.mkdirSync(path.join(src, 'css'), { recursive: true });
  const Css = '.tile{border-radius:8px}';
  const Bytes = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
  fs.writeFileSync(path.join(src, 'css', 'main.css'), Css);
  fs.writeFileSync(path.join(src, 'icon.png'), Bytes);
  fs.writeFileSync(path.join(src, 'notes.html'), `<style>${Css}</style>`);
  copyDir(src, path.join(root, 'out'));
  assert.equal(
    fs.readFileSync(path.join(root, 'out', 'css', 'main.css'), 'utf8'),
    squircleCss(Css)
  );
  assert.deepEqual(fs.readFileSync(path.join(root, 'out', 'icon.png')), Bytes);
  assert.equal(
    fs.readFileSync(path.join(root, 'out', 'notes.html'), 'utf8'),
    `<style>${Css}</style>`
  );
  assert.equal(fs.readFileSync(path.join(src, 'css', 'main.css'), 'utf8'), Css);
});
