import { detectPeripheral } from "../ingest/classifier.js";

export interface CodeRef {
  kind: "call" | "register" | "indirect" | "text";
  target: string;
  peripheral: string;
  line: number;
  owner: string;
}

const keywords = new Set([
  "if", "else", "for", "while", "switch", "catch", "return", "do", "sizeof", "alignof", "typeof",
  "decltype", "defined", "static_assert", "static_cast", "const_cast", "reinterpret_cast", "dynamic_cast",
  "void", "int", "char", "float", "double", "long", "short", "bool", "__attribute__", "_Alignof",
]);

interface Token {
  value: string;
  line: number;
}

function unwrapParens(slice: readonly Token[]): readonly Token[] {
  let start = 0;
  let end = slice.length;
  while (end - start >= 2 && slice[start]!.value === "(" && slice[end - 1]!.value === ")") {
    let depth = 0;
    let wrapsAll = true;
    for (let k = start; k < end - 1; k += 1) {
      if (slice[k]!.value === "(") depth += 1;
      else if (slice[k]!.value === ")") {
        depth -= 1;
        if (depth === 0) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll) break;
    start += 1;
    end -= 1;
  }
  return start === 0 && end === slice.length ? slice : slice.slice(start, end);
}

function extractDirectPeripheral(tokens: readonly Token[], endIdx: number): string | null {
  const token = tokens[endIdx]?.value ?? "";
  if (/^[A-Z][A-Z0-9_]+$/.test(token)) {
    const before = tokens[endIdx - 1]?.value ?? "";
    return [".", "->", "::"].includes(before) ? null : token;
  }
  if (token !== ")") return null;

  let depth = 0;
  let openIdx = -1;
  for (let k = endIdx; k >= 0; k--) {
    if (tokens[k].value === ")") depth++;
    else if (tokens[k].value === "(") {
      depth--;
      if (depth === 0) {
        openIdx = k;
        break;
      }
    }
  }
  if (openIdx < 0) return null;

  const beforeOpen = tokens[openIdx - 1]?.value ?? "";
  if (/^[A-Za-z_]\w*$/.test(beforeOpen) && !keywords.has(beforeOpen)) {
    return null;
  }

  const inner = unwrapParens(tokens.slice(openIdx + 1, endIdx));
  if (inner.length === 1 && /^[A-Z][A-Z0-9_]+$/.test(inner[0].value)) {
    return inner[0].value;
  }
  if (inner.length >= 4 && inner[0].value === "(") {
    let castDepth = 0;
    let castClose = -1;
    for (let k = 0; k < inner.length; k++) {
      if (inner[k].value === "(") castDepth++;
      else if (inner[k].value === ")") {
        castDepth--;
        if (castDepth === 0) {
          castClose = k;
          break;
        }
      }
    }
    if (castClose > 1 && castClose < inner.length - 1) {
      const castTokens = inner.slice(1, castClose);
      const isPointerCast =
        castTokens.some((t) => t.value === "*") &&
        castTokens.every((t) => t.value === "*" || t.value === "::" || /^[A-Za-z_]\w*$/.test(t.value));
      if (isPointerCast) {
        const rhs = unwrapParens(inner.slice(castClose + 1));
        if (rhs.length === 1 && /^[A-Z][A-Z0-9_]+$/.test(rhs[0].value)) {
          return rhs[0].value;
        }
      }
    }
  }
  return null;
}

function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  for (let idx = from; idx < to; idx += 1) {
    if (text.charCodeAt(idx) === 10) count += 1;
  }
  return count;
}

function tokenizeBody(body: string, firstLine: number): Token[] {
  const tokens: Token[] = [];
  const len = body.length;
  let i = 0;
  let line = firstLine;

  while (i < len) {
    const ch = body[i]!;
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      i += 1;
      continue;
    }
    const next = body[i + 1];
    if (ch === "/" && next === "*") {
      const end = body.indexOf("*/", i + 2);
      const nextIdx = end === -1 ? len : end + 2;
      line += countNewlines(body, i + 2, nextIdx);
      i = nextIdx;
      continue;
    }
    if (ch === "/" && next === "/") {
      let j = i + 2;
      while (j < len) {
        if (body[j] === "\\" && body[j + 1] === "\n") {
          line += 1;
          j += 2;
          continue;
        }
        if (body[j] === "\n") break;
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === "R" && next === '"') {
      let dEnd = i + 2;
      while (
        dEnd < len &&
        dEnd - (i + 2) <= 16 &&
        body[dEnd] !== "(" &&
        body[dEnd] !== ")" &&
        body[dEnd] !== "\\" &&
        !/\s/.test(body[dEnd]!)
      ) {
        dEnd += 1;
      }
      if (dEnd < len && body[dEnd] === "(") {
        const delim = body.slice(i + 2, dEnd);
        const closer = `)${delim}"`;
        const closeIdx = body.indexOf(closer, dEnd + 1);
        const nextIdx = closeIdx === -1 ? len : closeIdx + closer.length;
        line += countNewlines(body, dEnd + 1, nextIdx);
        i = nextIdx;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (body[j] === "\\") {
          if (body[j + 1] === "\n") line += 1;
          j += 2;
          continue;
        }
        if (body[j] === "\n") line += 1;
        if (body[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === "#") {
      let j = i + 1;
      while (j < len) {
        if (body[j] === "\\" && body[j + 1] === "\n") {
          line += 1;
          j += 2;
          continue;
        }
        if (body[j] === "\n") break;
        j += 1;
      }
      i = j;
      continue;
    }
    const code = ch.charCodeAt(0);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95) {
      let j = i + 1;
      while (j < len) {
        const c = body.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95) {
          j += 1;
        } else {
          break;
        }
      }
      tokens.push({ value: body.slice(i, j), line });
      i = j;
      continue;
    }
    if ((ch === "-" && next === ">") || (ch === ":" && next === ":")) {
      tokens.push({ value: body.slice(i, i + 2), line });
      i += 2;
      continue;
    }
    tokens.push({ value: ch, line });
    i += 1;
  }
  return tokens;
}

// Called only for a parsed function body. Keep token lines independent of the preview length.
export function collectBodyRefs(body: string, firstLine: number, owner: string, relPath: string, out: CodeRef[]) {
  const tokens = tokenizeBody(body, firstLine);
  const family = detectPeripheral(owner, relPath) ?? "";
  const word = (i: number) => tokens[i]?.value ?? "";
  for (let i = 0; i < tokens.length; i++) {
    const { value, line } = tokens[i];
    if (!/^[A-Za-z_]\w*$/.test(value)) continue;
    const prev = word(i - 1);
    if (word(i + 1) === "(" && !keywords.has(value)) {
      // Block-scope prototypes and member dispatch are not evidence of a call to a global function.
      if (/^[A-Za-z_]/.test(prev) && !["return", "else", "throw", "co_return"].includes(prev)) continue;
      const ambiguous = [".", "->", "::"].includes(prev) || /^[A-Z_][A-Z_0-9]+$/.test(value);
      out.push({ kind: ambiguous ? "text" : "call", target: value, owner, line,
        peripheral: detectPeripheral(value) ?? family });
    }
    if ((prev !== "->" && prev !== ".") || !/^[A-Z][A-Z0-9_]*$/.test(value)) continue;
    const directPeripheral = extractDirectPeripheral(tokens, i - 2);
    if (directPeripheral) {
      out.push({ kind: "register", target: value, peripheral: directPeripheral, line, owner });
    } else {
      const base = word(i - 2);
      const handle = base === "Instance" ? word(i - 4) : base;
      const inferred = detectPeripheral(handle.replace(/^h/i, "")) ?? family;
      out.push({ kind: "indirect", target: value, peripheral: inferred, line, owner });
    }
  }
}
