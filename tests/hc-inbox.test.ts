import { expect, test } from 'bun:test';
import type { Theme } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';
import { cells, hcSender, renderHcMessage } from '../extensions/hc-inbox.ts';

const colors = { customMessageLabel: 35, dim: 90, userMessageText: 97 };
const theme = {
  fg: (color: keyof typeof colors, text: string) => `\x1b[${colors[color]}m${text}\x1b[39m`,
  bg: (color: string, text: string) => {
    expect(color).toBe('userMessageBg');
    return `\x1b[44m${text}\x1b[49m`;
  },
  bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as unknown as Theme;

function envelope(from: string, body: string) {
  return `<hc from="${from}">\nHC agent message from ${from}:\n\n${body}\n</hc>`;
}

function render(
  content: string,
  details: unknown,
  width = 100,
  options: object = { expanded: false, outputPad: 2, keyText: () => '', keyHint: () => '' },
) {
  return renderHcMessage(
    { role: 'custom', customType: 'hc-message', content, display: true, timestamp: 0, details },
    options as Parameters<typeof renderHcMessage>[1],
    theme,
  )?.render(width);
}

function plain(lines: readonly string[] | undefined) {
  return lines?.map((line) => stripTerminalSequences(line).trimEnd());
}

test('hcSender reads the hc envelope first, then the message prefix', () => {
  expect(hcSender('<hc from="t5">HC agent message from t5:\n\nDone</hc>')).toBe('t5');
  expect(hcSender('<hc from="t5 review">HC agent message from t1:\n\nDone</hc>')).toBe('t5');
  expect(hcSender('HC agent message from t5:\n\nDone')).toBe('t5');
  expect(hcSender('<hc from="t5">Fix the tests</hc>')).toBeUndefined();
  expect(hcSender('Please look at HC agent message from t5: later')).toBeUndefined();
});

test.each([undefined, 'steer', 'followUp'])('renders a message with legacy mode %s', (mode) => {
  const from = 't2';
  const body = '**Ready** &lt;hc from="t7">Example&lt;/hc>';
  const lines = render(envelope(from, body), { hcMessageId: 'a', from, mode });
  expect(plain(lines)).toEqual([
    '',
    `  [hc-message] from ${from}`,
    '',
    '  **Ready** <hc from="t7">Example</hc>',
    '',
  ]);
  expect(lines?.[0]).toBe(`\x1b[44m${' '.repeat(100)}\x1b[49m`);
  expect(lines?.[1]).toContain('\x1b[35m\x1b[1m[hc-message]\x1b[22m\x1b[39m');
  expect(lines?.[1]).toContain(`\x1b[90mfrom ${from}\x1b[39m`);
  expect(lines?.[3]).toContain('\x1b[97m');
  expect(lines?.every((line) => line.startsWith('\x1b[44m'))).toBe(true);
});

test('renders each idle batch report in order with a blank line between sections', () => {
  const content = [envelope('t6', 'First report'), envelope('m5/t8', 'Second report')].join('\n\n');
  const details = {
    hcMessageIds: ['a', 'b'],
    hcMessages: [
      { id: 'a', from: 't6' },
      { id: 'b', from: 'm5/t8' },
    ],
  };
  expect(plain(render(content, details))).toEqual([
    '',
    '  [hc-message] from t6',
    '',
    '  First report',
    '',
    '  [hc-message] from m5/t8',
    '',
    '  Second report',
    '',
  ]);
});

test('remote labels use a matching display address or the shortened core ID', () => {
  const from = `${'abcdef0123456789'.repeat(2)}/t8`;
  const content = envelope(from, 'Remote report');
  expect(plain(render(content, { from, fromLabel: 'macmini.archlinux/t8' }))?.[1]).toBe(
    '  [hc-message] from macmini.archlinux/t8',
  );
  for (const fromLabel of ['macmini/t9', 'macmini\x1b[31m/t8', 'bad/name/t8']) {
    expect(plain(render(content, { from, fromLabel }))?.[1]).toBe(
      '  [hc-message] from abcdef01/t8',
    );
  }
  expect(plain(render(content, { from: 't7', fromLabel: 'macmini/t8' }))?.[1]).toBe(
    '  [hc-message] from abcdef01/t8',
  );
  expect(plain(render(content, { hcMessageId: 'old' }))?.[1]).toBe(
    '  [hc-message] from abcdef01/t8',
  );
});

test('old entries use the envelope sender and malformed envelopes use Pi’s default renderer', () => {
  expect(plain(render(envelope('t6', 'Old report'), { hcMessageId: 'a' }))).toEqual([
    '',
    '  [hc-message] from t6',
    '',
    '  Old report',
    '',
  ]);
  expect(render('Unparseable content', undefined)).toBeUndefined();
  expect(render('<hc from="t6">\nNo message prefix\n</hc>', {})).toBeUndefined();
  expect(render(`${envelope('t6', 'Old report')}\nbroken envelope\n</hc>`, {})).toBeUndefined();
});

test('rows fit narrow widths and omp options without outputPad', () => {
  const body = 'Wide 漢字漢字漢字 and 🙂 emoji text that wraps\twith a tab\x1b[31m';
  const rows = render(envelope('t6', body), {}, 22, { expanded: false });
  expect(rows?.every((row) => visibleWidth(row) <= 22)).toBe(true);
  expect(rows?.some((row) => row.includes('\x1b[31m'))).toBe(false);
  expect(plain(rows)?.[1]).toBe(' [hc-message] from t6');
  const text = plain(rows)?.join('\n');
  expect(text).toContain('漢字');
  expect(text).toContain('🙂');
});

test.each([1, 2, 3, 5, 8, 20])('rows never exceed width %i for hostile bodies', (width) => {
  const body = 'a\x00b\x07c\x1b[2Jd\x7fe\x85f 漢字漢字 🙂🙂 loooooooooooooong word\n\n\tend';
  const rows = render(envelope('m5/t8', body), {}, width, { expanded: false }) ?? [];
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect(visibleWidth(row)).toBeLessThanOrEqual(width);
    // Only the theme's own escape sequences may remain.
    expect(stripTerminalSequences(row)).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
  }
  // Non-whitespace body characters survive in order (wide ones need an inner width of 2).
  if (width < 4) return;
  const sanitized = body.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/\s/g, '');
  const shown = rows
    .map((row) => stripTerminalSequences(row))
    .join('')
    .replace(/\s/g, '');
  expect(shown.endsWith(sanitized)).toBe(true);
});

function maxRowWidth(body: string, width: number, options: object = { expanded: false }) {
  const rows = render(envelope('t6', body), {}, width, options) ?? [];
  return Math.max(0, ...rows.map((row) => visibleWidth(row)));
}

test.each([
  ['spacing marks', `क${'ा'.repeat(60)}`, [6, 20, 100]],
  ['Hindi prose', 'काम पूरा हुआ', [6, 100]],
  ['keycaps', 'Plan: 1\ufe0f\u20e3 build 2\ufe0f\u20e3 test', [5, 100]],
  ['keycap at a boundary', 'xx1\ufe0f\u20e3', [5]],
  ['flag', 'ab🇪🇸', [5, 100]],
  ['lone regional indicator', 'ab🇪 cd', [5, 100]],
  ['three regional indicators', '🇪🇸🇪', [3, 5]],
  ['Tangut and Kana Supplement', '\u{17000}\u{1b000}\u{1b100}', [4, 6, 100]],
  [
    'angle brackets and vertical forms',
    '\u2329x\u232a\ufe10\ufe19\ufe50\ufe6b\u2630\u2637',
    [5, 100],
  ],
  ['ZWJ family', '👨‍👩‍👧 ok', [3, 5, 100]],
  ['Hangul jamo', '\u1100\u1161\u11a8', [3, 100]],
  ['fullwidth forms after a base', 'a\uff21\uff22', [3, 100]],
  ['combining marks', 'e\u0301e\u0301e\u0301', [3, 100]],
])('rows fit for %s', (_name, body, widths) => {
  for (const width of widths) {
    expect(maxRowWidth(body, width, { expanded: false, outputPad: 2 })).toBeLessThanOrEqual(width);
    expect(maxRowWidth(body, width)).toBeLessThanOrEqual(width);
  }
});

test.each([
  ['a spacing mark after a space', 'x \u0eb3', [3, 4]],
  ['spacing marks after spaces, padded', 'ok ำ '.repeat(30), [100]],
  ['a Malayalam prepend before a space', 'ൎ '.repeat(40), [100]],
  ['a spacing mark word at inner 5', 'aaa ำ', [5, 9]],
  ['an Arabic prepend before a space', 'a\u0600 b', [3, 4, 5, 6]],
])('rows fit and padding stays valid when a grapheme joins across a space: %s', (_n, body, ws) => {
  for (const width of ws) {
    expect(maxRowWidth(body, width, flat)).toBeLessThanOrEqual(width);
    expect(maxRowWidth(body, width, { expanded: false, outputPad: 2 })).toBeLessThanOrEqual(width);
  }
});

test.each([
  [2, 1],
  [4, 2],
  [2, 2],
])('at width %i with outputPad %i every row keeps a text cell', (width, outputPad) => {
  const rows = plain(render(envelope('t6', 'ab'), {}, width, { expanded: false, outputPad })) ?? [];
  expect(rows[1]).toMatch(/[[h]/);
  expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
});

test('code points that join with a neighbouring space fit at the exact width', () => {
  const segments = (text: string) => [...new Intl.Segmenter().segment(text)].length;
  for (let cp = 0; cp <= 0x1ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const char = String.fromCodePoint(cp);
    for (const body of [`x ${char}`, `${char} x`]) {
      if (segments(body) === 3) continue; // nothing joins across the space
      const width = Math.max(1, visibleWidth(body));
      const rows = render(envelope('t6', body), {}, width, flat) ?? [];
      for (const row of rows) {
        if (visibleWidth(row) > width) throw new Error(`U+${cp.toString(16)} overflows ${width}`);
      }
    }
  }
});

test('every code point up to U+3FFFF is counted at least as wide as pi-tui draws it', () => {
  for (let cp = 0; cp <= 0x3ffff; cp++) {
    if ((cp >= 0xd800 && cp <= 0xdfff) || cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) continue; // controls are stripped before measuring
    const char = String.fromCodePoint(cp);
    for (const text of [char, `${char.repeat(6)} a${char}b`]) {
      if (cells(text) < visibleWidth(text)) {
        throw new Error(`U+${cp.toString(16)} counts ${cells(text)} < ${visibleWidth(text)}`);
      }
    }
  }
});

const flat = { expanded: false, outputPad: 0 };

test('width zero renders no rows instead of throwing', () => {
  expect(render(envelope('t6', 'Body'), {}, 0, { expanded: false })).toEqual([]);
});

test('width 1 keeps one cell per row and shows the cut heading', () => {
  const rows = render(envelope('t6', 'ab'), {}, 1, flat) ?? [];
  expect(rows.every((row) => visibleWidth(row) === 1)).toBe(true);
  expect(plain(rows)).toEqual(['', '[', '', 'a', 'b', '']);
});

test('a heading that exactly fills the row keeps the label colour', () => {
  const rows = render(envelope('t6', 'x'), {}, 20, flat);
  expect(plain(rows)?.[1]).toBe('[hc-message] from t6');
  expect(rows?.[1]).toContain('\x1b[35m\x1b[1m[hc-message]');
  expect(plain(render(envelope('t6', 'x'), {}, 19, flat))?.[1]).toBe('[hc-message] from');
});

test.each([
  ['a line that exactly fills the row is not split', 'ab cd', 5, ['ab cd']],
  ['a word of exactly the row width takes one row', 'abcd', 4, ['abcd']],
  ['words wrap at the row boundary', 'ab cd', 4, ['ab', 'cd']],
  ['a long word breaks by cell count', 'abcdef', 4, ['abcd', 'ef']],
  ['a wide character that does not fit moves to the next row', 'ab漢', 3, ['ab', '漢']],
  [
    'a combining mark takes no cell of its own',
    'e\u0301e\u0301e\u0301',
    3,
    ['e\u0301e\u0301e\u0301'],
  ],
  ['blank lines survive', 'a\n\nb', 4, ['a', '', 'b']],
])('%s', (_name, body, width, expected) => {
  const rows = plain(render(envelope('t6', body), {}, width, flat)) ?? [];
  expect(rows.slice(3, -1)).toEqual(expected);
});

test('non-string content is left to the default renderer', () => {
  expect(render(5 as unknown as string, {})).toBeUndefined();
});

test('hcMessages of another length than the reports is ignored as metadata', () => {
  const from = `${'abcdef0123456789'.repeat(2)}/t8`;
  const details = {
    hcMessages: [
      { from, fromLabel: 'macmini/t8' },
      { from: 't9', fromLabel: 'other/t9' },
    ],
  };
  expect(plain(render(envelope(from, 'Remote report'), details))?.[1]).toBe(
    '  [hc-message] from abcdef01/t8',
  );
});
