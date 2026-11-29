import { beforeAll, expect, test } from 'bun:test';
import { initTheme, type Theme } from '@earendil-works/pi-coding-agent';
import { stripTerminalSequences } from '@earendil-works/pi-tui';
import { hcSender, renderHcMessage } from '../extensions/hc-inbox.ts';

beforeAll(() => initTheme('dark'));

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

function render(content: string, details: unknown) {
  return renderHcMessage(
    { role: 'custom', customType: 'hc-message', content, display: true, timestamp: 0, details },
    { expanded: false, outputPad: 2, keyText: () => '', keyHint: () => '' },
    theme,
  )?.render(100);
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

test.each([
  ['steer', 'steer'],
  ['followUp', 'follow-up'],
])('renders a %s boundary message in the user-message style', (mode, label) => {
  const from = 't2';
  const body = '**Ready** &lt;hc from="t7">Example&lt;/hc>';
  const lines = render(envelope(from, body), { hcMessageId: 'a', from, mode });
  expect(plain(lines)).toEqual([
    '',
    `  [hc-message] from ${from} (${label})`,
    '',
    '  Ready <hc from="t7">Example</hc>',
    '',
  ]);
  expect(lines?.[0]).toBe(`\x1b[44m${' '.repeat(100)}\x1b[49m`);
  expect(lines?.[1]).toContain('\x1b[35m\x1b[1m[hc-message]\x1b[22m\x1b[39m');
  expect(lines?.[1]).toContain(`\x1b[90mfrom ${from} (${label})\x1b[39m`);
  expect(lines?.[3]).toContain('\x1b[97m');
  expect(lines?.every((line) => line.startsWith('\x1b[44m'))).toBe(true);
});

test('renders each idle batch report in order with a blank line between sections', () => {
  const content = [envelope('t6', 'First report'), envelope('m5/t8', 'Second report')].join('\n\n');
  const details = {
    hcMessageIds: ['a', 'b'],
    hcMessages: [
      { id: 'a', from: 't6', mode: 'followUp' },
      { id: 'b', from: 'm5/t8', mode: 'followUp' },
    ],
  };
  expect(plain(render(content, details))).toEqual([
    '',
    '  [hc-message] from t6 (follow-up)',
    '',
    '  First report',
    '',
    '  [hc-message] from m5/t8 (follow-up)',
    '',
    '  Second report',
    '',
  ]);
});

test('remote labels use a matching display address or the shortened core ID', () => {
  const from = `${'abcdef0123456789'.repeat(2)}/t8`;
  const content = envelope(from, 'Remote report');
  const metadata = { from, mode: 'followUp' };
  expect(plain(render(content, { ...metadata, fromLabel: 'macmini.archlinux/t8' }))?.[1]).toBe(
    '  [hc-message] from macmini.archlinux/t8 (follow-up)',
  );
  for (const fromLabel of ['macmini/t9', 'macmini\x1b[31m/t8', 'bad/name/t8']) {
    expect(plain(render(content, { ...metadata, fromLabel }))?.[1]).toBe(
      '  [hc-message] from abcdef01/t8 (follow-up)',
    );
  }
  expect(plain(render(content, { ...metadata, from: 't7', fromLabel: 'macmini/t8' }))?.[1]).toBe(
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
