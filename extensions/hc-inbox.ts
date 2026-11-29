export const messagePrefix = 'HC agent message from';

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
