import type { MessageRenderer } from '@earendil-works/pi-coding-agent';

export const messagePrefix = 'HC agent message from';
export const globalSenderPattern = /^([a-f0-9]{32})\/([a-z0-9_-]+)$/i;
const machineNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

export function isMachineName(name: unknown): name is string {
  return typeof name === 'string' && machineNamePattern.exec(name)?.[0] === name;
}

/**
 * Read the sender from a v0.10.0 inbox file. When present, Herdr's message envelope
 * takes precedence over the address in the message prefix.
 */
export function hcSender(input: string) {
  const envelope = /^<hc from="([^"\s]+)[^"]*">([\s\S]*)<\/hc>$/.exec(input.trim());
  const body = envelope ? envelope[2]! : input.trim();
  const prefix = new RegExp(`^${messagePrefix} ([a-zA-Z0-9_/-]+):`).exec(body);
  if (!prefix) return undefined;
  return envelope ? envelope[1]! : prefix[1]!;
}

const reportEnd = '\n</hc>';

function parseReports(content: string) {
  if (!content.endsWith(reportEnd)) return;
  const reports: { from: string; body: string }[] = [];
  // formatReport escapes embedded HC tags, so only real envelopes have this separator.
  for (const section of content.slice(0, -reportEnd.length).split(`${reportEnd}\n\n`)) {
    const header = /^<hc from="((?:[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_-]+)">\n/.exec(section);
    if (!header) return;
    const from = header[1]!;
    const start = `${header[0]}${messagePrefix} ${from}:\n\n`;
    if (!section.startsWith(start)) return;
    const body = section.slice(start.length);
    if (/<\/?hc(?=[\s>])/.test(body)) return;
    reports.push({ from, body: body.replace(/&lt;(\/?hc)(?=[\s>])/g, '<$1') });
  }
  return reports;
}

interface ReportMetadata {
  from?: string;
  fromLabel?: string;
}

function displaySender(from: string, fromLabel: unknown) {
  const remote = globalSenderPattern.exec(from);
  if (!remote) return from;
  const suffix = `/${remote[2]}`;
  const machine =
    typeof fromLabel === 'string' && fromLabel.endsWith(suffix)
      ? fromLabel.slice(0, -suffix.length)
      : undefined;
  return `${isMachineName(machine) ? machine : remote[1]!.slice(0, 8)}${suffix}`;
}

const segmenter = new Intl.Segmenter();

/**
 * Cells for one grapheme cluster, never fewer than the terminal UI draws (overflow stops the
 * TUI), so every doubt rounds up. A base below U+1100 (Latin, Greek, Cyrillic, Indic, Arabic,
 * Hebrew, Thai) counts 1, any other base 2. Spacing marks add 1, other trailing letters add 2,
 * nonspacing marks add 0.
 */
function clusterCells(cluster: string) {
  const [base, ...rest] = [...cluster];
  let width = base!.codePointAt(0)! < 0x1100 ? 1 : 2;
  if (cluster.includes('\ufe0f')) width = 2; // emoji presentation: keycaps, hearts
  for (const char of rest) {
    width += /^[\p{Mc}\u065f\u1033-\u1035\u103a-\u103e]$/u.test(char)
      ? 1
      : /^[\p{Mn}\p{Me}\p{Cf}]$/u.test(char)
        ? 0
        : 2;
  }
  return width;
}

// shortcut: ZWJ emoji sequences and long mark stacks count more cells than they draw, so rows
// wrap early; switch to an exact East Asian Width table if that wastes visible space.
function graphemes(text: string) {
  return Array.from(segmenter.segment(text), ({ segment }) => segment);
}

export function cells(text: string) {
  return graphemes(text).reduce((total, cluster) => total + clusterCells(cluster), 0);
}

/**
 * Greedy word wrap on spaces; words wider than `width` are broken between grapheme clusters.
 * Each row comes with the cell count it was cut with: cells() of the joined row can differ,
 * because a space may join a neighbouring spacing mark or prepend character into one cluster.
 */
function wrap(text: string, width: number) {
  const rows: { text: string; used: number }[] = [];
  for (const line of text.split('\n')) {
    let row = '';
    let used = 0;
    const push = () => {
      rows.push({ text: row, used });
      row = '';
      used = 0;
    };
    for (const word of line.split(' ')) {
      const size = cells(word);
      if (row && used + 1 + size <= width) {
        row += ` ${word}`;
        used += 1 + size;
        continue;
      }
      if (row) push();
      for (const cluster of graphemes(word)) {
        const clusterSize = clusterCells(cluster);
        if (clusterSize > width) continue; // cannot be drawn in this width
        if (used + clusterSize > width && row) push();
        row += cluster;
        used += clusterSize;
      }
    }
    push();
  }
  return rows;
}

export const renderHcMessage: MessageRenderer = (
  { content, details },
  { outputPad = 1 },
  theme,
) => {
  if (typeof content !== 'string') return;
  const reports = parseReports(content);
  if (!reports) return;
  const metadata = details as (ReportMetadata & { hcMessages?: ReportMetadata[] }) | undefined;
  const sectionMetadata =
    Array.isArray(metadata?.hcMessages) && metadata.hcMessages.length === reports.length
      ? metadata.hcMessages
      : reports.length === 1
        ? [metadata]
        : [];
  const background = (text: string) => theme.bg('userMessageBg', text);
  const label = theme.fg('customMessageLabel', theme.bold('[hc-message]'));
  return {
    render(width: number) {
      if (width < 1) return [];
      const pad = ' '.repeat(Math.min(outputPad, Math.floor((width - 1) / 2)));
      const inner = width - 2 * pad.length;
      const row = (text: string, used: number) =>
        background(pad + text + ' '.repeat(inner - used) + pad);
      const blank = () => row('', 0);
      const rows: string[] = [];
      for (const [index, { from, body }] of reports.entries()) {
        const metadata = sectionMetadata[index];
        const entry = metadata?.from === from ? metadata : undefined;
        const sender = displaySender(from, entry?.fromLabel);
        const plain = `[hc-message] from ${sender}`;
        if (index === 0) rows.push(blank());
        if (cells(plain) <= inner) {
          rows.push(row(`${label} ${theme.fg('dim', `from ${sender}`)}`, cells(plain)));
        } else {
          const first = wrap(plain, inner)[0]!;
          rows.push(row(theme.fg('dim', first.text), first.used));
        }
        rows.push(blank());
        // Peers write the body, possibly on another machine: drop control characters.
        const text = body.replace(/\t/g, '    ').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
        for (const line of wrap(text, inner)) {
          rows.push(row(theme.fg('userMessageText', line.text), line.used));
        }
        rows.push(blank());
      }
      return rows;
    },
    invalidate() {},
  };
};
