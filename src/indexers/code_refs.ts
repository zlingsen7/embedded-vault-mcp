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

// Called only for a parsed function body. Keep token lines independent of the preview length.
export function collectBodyRefs(body: string, firstLine: number, owner: string, relPath: string, out: CodeRef[]) {
  const tokens: { value: string; line: number }[] = [];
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
    const base = word(i - 2);
    const instance = base === ")" && word(i - 4) === "(" ? word(i - 3) : base;
    if (/^[A-Z][A-Z0-9_]+$/.test(instance) && ![".", "->"].includes(word(i - 3))) {
      out.push({ kind: "register", target: value, peripheral: instance, line, owner });
    } else {
      const handle = base === "Instance" ? word(i - 4) : base;
      const inferred = detectPeripheral(handle.replace(/^h/i, "")) ?? family;
      out.push({ kind: "indirect", target: value, peripheral: inferred, line, owner });
    }
  }
}
