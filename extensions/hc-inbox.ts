import { getMarkdownTheme, type MessageRenderer } from '@earendil-works/pi-coding-agent';
import { Container, Markdown, Text } from '@earendil-works/pi-tui';

export const messagePrefix = 'HC agent message from';
export type HcMessageMode = 'steer' | 'followUp';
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
  mode?: HcMessageMode;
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

export const renderHcMessage: MessageRenderer = ({ content, details }, { outputPad }, theme) => {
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
  const markdownTheme = getMarkdownTheme();
  const component = new Container();
  const label = theme.fg('customMessageLabel', theme.bold('[hc-message]'));
  for (const [index, { from, body }] of reports.entries()) {
    const metadata = sectionMetadata[index];
    const entry = metadata?.from === from ? metadata : undefined;
    const sender = displaySender(from, entry?.fromLabel);
    // Older session entries record the sender in the envelope and omit the delivery mode.
    const suffix =
      entry?.mode === 'steer' ? ' (steer)' : entry?.mode === 'followUp' ? ' (follow-up)' : '';
    const heading = `${label} ${theme.fg('dim', `from ${sender}${suffix}`)}`;
    component.addChild(new Text(index === 0 ? `\n${heading}` : heading, outputPad, 0, background));
    component.addChild(
      new Markdown(
        body,
        outputPad,
        1,
        markdownTheme,
        {
          color: (text) => theme.fg('userMessageText', text),
          bgColor: background,
        },
        { preserveOrderedListMarkers: true, preserveBackslashEscapes: true },
      ),
    );
  }
  return component;
};
