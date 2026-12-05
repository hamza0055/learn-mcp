// Splitting a policy document into PASSAGES: one passage per rule.
//
// Why one rule per passage? A rule is the smallest piece that answers a
// question on its own ("new customers get at most 10% off"), and it has ONE
// line number, so the citation points at exactly what was used. Bigger pieces
// blur several rules into one vector; smaller ones (half a sentence) lose the
// meaning.
//
// The format is plain Markdown: a "# Title" line, then one rule per line
// (usually numbered "1. ..."). Blank lines and other headings are skipped.
// The line number we keep is the line in the document itself, counting from 1,
// so a person can open the document and find it.
//
// No imports: the Node.js scripts load this file as-is.

export const LIMITS = {
  /** Whole document, in characters. */
  maxChars: 20_000,
  /** Passages (rules) per document. */
  maxPassages: 60,
  /** One rule, in characters. A longer "rule" is really several rules. */
  maxPassageChars: 800,
};

export type Passage = { line: number; content: string };
export type SplitDocument = { title: string; passages: Passage[] };

export class DocumentTooLargeError extends Error {}

export function splitPolicy(text: string, fallbackTitle: string): SplitDocument {
  if (text.length > LIMITS.maxChars) {
    throw new DocumentTooLargeError(`The document has ${text.length} characters; the limit is ${LIMITS.maxChars}. Split it into smaller documents.`);
  }
  const lines = text.split(/\r?\n/);
  let title = fallbackTitle;
  const passages: Passage[] = [];
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const heading = line.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      if (passages.length === 0 && title === fallbackTitle) title = heading[1].trim();
      return;
    }
    // "1. text", "1) text", "- text" -> just the text.
    const content = line.replace(/^(\d+[.)]|[-*])\s+/, "").trim();
    if (!content) return;
    if (content.length > LIMITS.maxPassageChars) {
      throw new DocumentTooLargeError(`Line ${index + 1} has ${content.length} characters; one rule may have at most ${LIMITS.maxPassageChars}. Put one rule per line.`);
    }
    passages.push({ line: index + 1, content });
  });
  if (passages.length === 0) throw new DocumentTooLargeError("The document has no rules: write one rule per line, for example '1. Unopened items can be returned within 14 days.'");
  if (passages.length > LIMITS.maxPassages) {
    throw new DocumentTooLargeError(`The document has ${passages.length} rules; the limit is ${LIMITS.maxPassages}. Split it into smaller documents.`);
  }
  return { title, passages };
}

/**
 * The text we EMBED for a passage: the document title plus the rule, so the
 * vector knows the rule is about discounts (or returns). We still STORE and
 * cite only the rule itself.
 */
export function embeddingText(title: string, content: string): string {
  return `${title}: ${content}`;
}
