/**
 * Label references in X++ method source: `@File:Id` (label files since AX7) and legacy `@SYS123`-style ids,
 * written inside string literals or `literalStr(...)`. Comments are skipped. Used to fill `ax_label_refs`,
 * so find_message_source can say which code raises a message.
 */
import { lineAt, maskComments } from './scanner.js';

export interface LabelRef {
  /** Label id as `ax_labels` stores it: `File:Id`, or `SYS123` for a legacy id. */
  labelId: string;
  /** Method the reference is in (for form methods, the qualified name, e.g. `CustTable.validateWrite`). */
  method: string;
  /** 1-based line in the method source of the first reference to this label in the method. */
  line: number;
}

// `@File:Id` or a legacy `@SYS123` (letters then digits). Not preceded by a word character, so an e-mail
// address in a string is not read as a label.
const LABEL_TOKEN_RE = /(?<![\w@])@([A-Za-z_]\w*:\w+|[A-Za-z]+\d+)\b/g;

/** Label references of each method, one per label and method (the first line it appears on). */
export function extractLabelRefs(methods: Iterable<{ name: string; source: string }>): LabelRef[] {
  const out: LabelRef[] = [];
  for (const { name, source } of methods) {
    // Most methods reference no label at all; skip the comment pass for them.
    if (!source.includes('@')) continue;
    const code = maskComments(source);
    const seen = new Set<string>();
    LABEL_TOKEN_RE.lastIndex = 0;
    for (let m = LABEL_TOKEN_RE.exec(code); m; m = LABEL_TOKEN_RE.exec(code)) {
      const key = m[1].toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ labelId: m[1], method: name, line: lineAt(code, m.index) });
    }
  }
  return out;
}
