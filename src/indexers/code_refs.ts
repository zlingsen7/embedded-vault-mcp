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
  let cur = slice;
  while (cur.length >= 2 && cur[0].value === "(" && cur[cur.length - 1].value === ")") {
    let depth = 0;
    let wrapsAll = true;
    for (let k = 0; k < cur.length - 1; k++) {
      if (cur[k].value === "(") depth++;
      else if (cur[k].value === ")") {
        depth--;
        if (depth === 0) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll) break;
    cur = cur.slice(1, -1);
  }
  return cur;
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

// Called only for a parsed function body. Keep token lines independent of the preview length.
export function collectBodyRefs(body: string, firstLine: number, owner: string, relPath: string, out: CodeRef[]) {
  const tokens: Token[] = [];
  const lexer = /\/\*[\s\S]*?(?:\*\/|$)|\/\/(?:\\\n|[^\n])*|R"([^\s()\\]{0,16})\([\s\S]*?\)\1"|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|#(?:\\\n|[^\n])*|[A-Za-z_]\w*|->|::|\n|[^\s]/g;
  let line = firstLine;
  for (const match of body.matchAll(lexer)) {
    const value = match[0];
    if (value === "\n" || /^(?:\/[*/]|R"|["'#])/.test(value)) {
      line += value === "\n" ? 1 : value.split("\n").length - 1;
    } else {
      tokens.push({ value, line });
    }
  }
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
