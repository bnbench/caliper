/**
 * A node's error, in words that are safe to publish.
 *
 * A capture is a public file, and a node's address often carries a key (https://host/v2/<key>). The full
 * text of an HTTP or RPC error names that address and the request, so it never goes into a capture or an
 * answer: only the error's first line is kept, and anything in it that looks like an address is replaced.
 */
const ADDRESS = /\b(?:https?|wss?):\/\/[^\s"'<>)\]]+/gi;

/** `text` with every http(s) or ws(s) address replaced by "<node>". */
export const scrubAddresses = (text: string): string => text.replace(ADDRESS, "<node>");

/** The short form of an error (viem's `shortMessage`, else the first line of its message), without addresses. */
export function nodeWords(e: unknown, max = 200): string {
  const raw = String((e as { shortMessage?: string } | null)?.shortMessage ?? (e as Error | null)?.message ?? e);
  return scrubAddresses(raw.split("\n")[0]!.trim()).slice(0, max);
}
