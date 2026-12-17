import { SymbolKind } from "../domain/types.js";
import { detectPeripheral } from "../ingest/classifier.js";
import { SymbolInput } from "../storage/db.js";
import { CodeRef, collectBodyRefs } from "./code_refs.js";

const MAX_BODY_PREVIEW_LINES = 30;
const CONTROL_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "default",
  "return",
  "sizeof",
  "typeof",
  "alignof",
  "defined",
  "typedef",
  "struct",
  "enum",
  "union",
]);

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
    starts.push(i + 1);
  }
  return starts;
}

function lineAt(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function cleanDoxygenBlock(raw: string): string | null {
  const lines = raw.split("\n").map((line) => {
    let s = line.trim();
    if (s.startsWith("/**") || s.startsWith("/*!")) {
      s = s.slice(3);
    } else if (s.startsWith("///") || s.startsWith("//!")) {
      s = s.slice(3);
    }
    if (s.endsWith("*/")) {
      s = s.slice(0, -2);
    }
    s = s.replace(/^\*+\s?/, "").trim();
    s = s.replace(/^[@\\]brief\s+/i, "");
    return s;
  });

  const nonEmpty = lines.filter((l) => l.length > 0 && !/^\*+$/.test(l));
  if (nonEmpty.length === 0) {
    return null;
  }
  return nonEmpty.join(" ").replace(/\s+/g, " ").trim();
}

function stripComments(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < code.length) {
        const c = code[i]!;
        if (c === "\\" && i + 1 < code.length) {
          out += c + code[i + 1]!;
          i += 2;
          continue;
        }
        out += c;
        i += 1;
        if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      out += " ";
      i = end === -1 ? code.length : end + 2;
      continue;
    }
    if (ch === "/" && next === "/") {
      const end = code.indexOf("\n", i + 2);
      out += " ";
      i = end === -1 ? code.length : end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripCommentsAndNormalize(code: string): string {
  return stripComments(code).replace(/\s+/g, " ").trim();
}

function stripAttributes(text: string): string {
  let result = text;
  const attrPattern = /\b(?:__attribute__|__declspec)\s*\(/g;
  for (;;) {
    attrPattern.lastIndex = 0;
    const match = attrPattern.exec(result);
    if (!match) {
      break;
    }
    const openIdx = match.index + match[0].length - 1;
    let depth = 0;
    let endIdx = openIdx;
    while (endIdx < result.length) {
      const c = result[endIdx];
      if (c === "(") depth += 1;
      else if (c === ")") {
        depth -= 1;
        if (depth === 0) {
          endIdx += 1;
          break;
        }
      }
      endIdx += 1;
    }
    result = `${result.slice(0, match.index)} ${result.slice(endIdx)}`;
  }
  return result.replace(/\s+/g, " ").trim();
}

function findFirstTopParen(text: string): number {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && (inSingle || inDouble)) {
      i += 1;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) {
      continue;
    }
    if (ch === "(") {
      if (depth === 0) {
        return i;
      }
      depth += 1;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    }
  }
  return -1;
}

function extractFunctionName(cleanHeader: string): string | null {
  const withoutAttrs = stripAttributes(cleanHeader);
  const parenIdx = findFirstTopParen(withoutAttrs);
  if (parenIdx <= 0) {
    return null;
  }

  const beforeParen = withoutAttrs.slice(0, parenIdx).trim();
  if (!beforeParen || beforeParen.includes("=")) {
    return null;
  }

  const tokens = beforeParen.match(/[A-Za-z_][A-Za-z0-9_]*|\*+|&+/g);
  if (!tokens || tokens.length < 2) {
    return null;
  }

  const last = tokens[tokens.length - 1];
  if (!last || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(last) || CONTROL_KEYWORDS.has(last)) {
    return null;
  }

  return last;
}

function isTypeBlockHeader(cleanPrefix: string): boolean {
  const withoutAttrs = stripAttributes(cleanPrefix);
  if (!/^(?:typedef|struct|union|enum)\b/.test(withoutAttrs)) {
    return false;
  }
  return findFirstTopParen(withoutAttrs) === -1;
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function extractTrailingIdentifier(text: string): string | null {
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1]!)) end -= 1;
  while (end > 0 && text[end - 1] === "]") {
    const open = text.lastIndexOf("[", end - 2);
    if (open === -1) return null;
    end = open;
    while (end > 0 && /\s/.test(text[end - 1]!)) end -= 1;
  }
  const identEnd = end;
  while (end > 0 && isIdentChar(text[end - 1]!)) end -= 1;
  if (end === identEnd) return null;
  const candidate = text.slice(end, identEnd);
  return isIdentStart(candidate[0]!) ? candidate : null;
}

function parseTypeDeclaration(cleanStmt: string): Pick<SymbolInput, "name" | "kind" | "signature"> | null {
  const withoutTrailingSemi = cleanStmt.replace(/;\s*$/, "").trim();
  const isTypedef = /^typedef\b/.test(withoutTrailingSemi);
  const firstBrace = withoutTrailingSemi.indexOf("{");
  const lastBrace = withoutTrailingSemi.lastIndexOf("}");

  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const beforeBrace = stripAttributes(withoutTrailingSemi.slice(0, firstBrace).trim());
    const afterBrace = stripAttributes(withoutTrailingSemi.slice(lastBrace + 1).trim());

    let kind: SymbolKind = "typedef";
    if (/\bstruct\b/.test(beforeBrace)) {
      kind = "struct";
    } else if (/\benum\b/.test(beforeBrace)) {
      kind = "enum";
    }

    let name: string | null = null;
    if (isTypedef && afterBrace) {
      const aliasParts = afterBrace.split(",").map((p) => p.trim());
      const firstAlias = aliasParts[0] ? extractTrailingIdentifier(aliasParts[0]) : null;
      if (firstAlias) {
        name = firstAlias;
      }
    }
    if (!name) {
      const tagMatch = beforeBrace.match(/\b(?:struct|union|enum)\s+([A-Za-z_][A-Za-z0-9_]*)$/);
      if (tagMatch?.[1]) {
        name = tagMatch[1];
      }
    }

    if (!name || CONTROL_KEYWORDS.has(name)) {
      return null;
    }

    const sigPrefix = beforeBrace.replace(/\s+/g, " ").trim();
    const signature =
      isTypedef && afterBrace ? `${sigPrefix} { ... } ${afterBrace}` : `${sigPrefix} { ... }`;
    return {
      name,
      kind,
      signature,
    };
  }

  if (!isTypedef) {
    return null;
  }

  const withoutAttrs = stripAttributes(withoutTrailingSemi);
  const fnPtrMatch = withoutAttrs.match(/\(\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/);
  let name = fnPtrMatch?.[1] ?? null;
  if (!name) {
    name = extractTrailingIdentifier(withoutAttrs);
  }
  if (!name || CONTROL_KEYWORDS.has(name)) {
    return null;
  }

  return {
    name,
    kind: "typedef",
    signature: withoutTrailingSemi.replace(/\s+/g, " ").trim(),
  };
}

function isIncludeGuardMacro(
  name: string,
  hasParams: boolean,
  body: string,
  lastIfndefName: string | null,
): boolean {
  if (hasParams || body.length > 0) {
    return false;
  }
  let start = 0;
  let end = name.length;
  while (start < end && name[start] === "_") start += 1;
  while (end > start && name[end - 1] === "_") end -= 1;
  const trimmed = name.slice(start, end).toUpperCase();
  if (
    trimmed.length > 2 &&
    /^[A-Z0-9_]+$/.test(trimmed) &&
    (trimmed.endsWith("_H") || trimmed.endsWith("_H_INCLUDED"))
  ) {
    return true;
  }
  return lastIfndefName === name;
}

export function parseCSymbols(content: string, relPath: string, refs?: CodeRef[]): SymbolInput[] {
  const src = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (src.trim().length === 0) {
    return [];
  }

  const lineStarts = buildLineStarts(src);
  const pathPeripheral = detectPeripheral(relPath);
  const preview = (startLine: number, endLine: number): string => {
    const last = Math.min(endLine, startLine + MAX_BODY_PREVIEW_LINES - 1);
    const text = src.slice(lineStarts[startLine - 1], lineStarts[last]).trimEnd();
    return last < endLine ? text + "\n..." : text;
  };
  const symbols: SymbolInput[] = [];

  let pendingDoc: string | null = null;
  let pendingDocEndLine = -1;
  let pendingSingleLineDoc: string[] = [];
  let lastIfndefName: string | null = null;

  let stmtStart = -1;
  let parenDepth = 0;
  let braceDepth = 0;
  let bodyStart = -1;
  let transparentBraceDepths: number[] = [];
  let sawTopEquals = false;
  let sawTypeBraceBlock = false;
  let lineStart = true;

  const flushSingleLineDocs = (): void => {
    if (pendingSingleLineDoc.length > 0) {
      pendingDoc = cleanDoxygenBlock(pendingSingleLineDoc.join("\n"));
      pendingSingleLineDoc = [];
    }
  };

  const takePendingDoc = (declStartLine: number): string | null => {
    const doc = pendingDoc;
    const endLine = pendingDocEndLine;
    pendingDoc = null;
    pendingDocEndLine = -1;
    pendingSingleLineDoc = [];
    if (!doc) {
      return null;
    }
    if (declStartLine - endLine > 2) {
      return null;
    }
    return doc;
  };

  const resetStatement = (): void => {
    stmtStart = -1;
    parenDepth = 0;
    sawTopEquals = false;
    sawTypeBraceBlock = false;
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i] ?? "";
    const next = src[i + 1] ?? "";

    if (ch === "\n") {
      lineStart = true;
      i += 1;
      continue;
    }

    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }

    if (ch === "/" && next === "*") {
      const closeIdx = src.indexOf("*/", i + 2);
      const commentEnd = closeIdx === -1 ? src.length : closeIdx + 2;
      const rawComment = src.slice(i, commentEnd);
      const isDoc = rawComment.startsWith("/**") || rawComment.startsWith("/*!");
      if (braceDepth === 0 && stmtStart === -1) {
        pendingSingleLineDoc = [];
        if (isDoc) {
          pendingDoc = cleanDoxygenBlock(rawComment);
          pendingDocEndLine = lineAt(lineStarts, commentEnd - 1);
        } else {
          pendingDoc = null;
        }
      }
      i = commentEnd;
      lineStart = false;
      continue;
    }

    if (ch === "/" && next === "/") {
      const nlIdx = src.indexOf("\n", i + 2);
      const commentEnd = nlIdx === -1 ? src.length : nlIdx;
      const rawLine = src.slice(i, commentEnd);
      if (braceDepth === 0 && stmtStart === -1) {
        if (rawLine.startsWith("///") || rawLine.startsWith("//!")) {
          const currentLine = lineAt(lineStarts, i);
          if (pendingSingleLineDoc.length > 0 && currentLine - pendingDocEndLine > 1) {
            pendingSingleLineDoc = [];
          }
          pendingSingleLineDoc.push(rawLine);
          pendingDocEndLine = currentLine;
          pendingDoc = cleanDoxygenBlock(pendingSingleLineDoc.join("\n"));
        } else {
          pendingSingleLineDoc = [];
          pendingDoc = null;
        }
      }
      i = commentEnd;
      continue;
    }

    if (lineStart && ch === "#") {
      const directiveStart = i;
      let cursor = i;
      while (cursor < src.length) {
        const nl = src.indexOf("\n", cursor);
        if (nl === -1) {
          cursor = src.length;
          break;
        }
        let checkIdx = nl - 1;
        if (src[checkIdx] === "\r") {
          checkIdx -= 1;
        }
        if (src[checkIdx] === "\\") {
          cursor = nl + 1;
          continue;
        }
        cursor = nl;
        break;
      }

      if (braceDepth === 0 && stmtStart === -1) {
        const startLine = lineAt(lineStarts, directiveStart);
        const endLine = lineAt(lineStarts, Math.max(directiveStart, cursor - 1));
        flushSingleLineDocs();

        const rawDirective = src.slice(directiveStart, cursor);
        const logicalDirective = stripComments(rawDirective.replace(/\\\n/g, " ")).trim();

        const ifndefMatch = logicalDirective.match(/^#\s*ifndef\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
        if (ifndefMatch?.[1]) {
          lastIfndefName = ifndefMatch[1];
          pendingDoc = null;
        } else {
          const defineMatch = logicalDirective.match(
            /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)(\([^)]*\))?(?:\s+([\s\S]*))?$/,
          );
          if (defineMatch?.[1]) {
            const name = defineMatch[1];
            const params = defineMatch[2] ?? "";
            const body = (defineMatch[3] ?? "").replace(/\s+/g, " ").trim();
            const docComment = takePendingDoc(startLine);

            if (!isIncludeGuardMacro(name, params.length > 0, body, lastIfndefName)) {
              const sig = `#define ${name}${params}${body ? ` ${body}` : ""}`;
              symbols.push({
                name,
                kind: "macro",
                peripheral: pathPeripheral ?? detectPeripheral(name),
                signature: sig.length > 260 ? `${sig.slice(0, 257)}...` : sig,
                docComment,
                bodyPreview:
                  endLine > startLine ? preview(startLine, endLine) : null,
                relPath,
                startLine,
                endLine,
              });
            }
            lastIfndefName = null;
          } else {
            pendingDoc = null;
            if (!/^#\s*(?:if|ifdef|elif)\b/.test(logicalDirective)) {
              lastIfndefName = null;
            }
          }
        }
      }

      i = cursor;
      lineStart = true;
      continue;
    }

    lineStart = false;

    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (braceDepth === 0 && stmtStart === -1) {
      if (ch === "}" && transparentBraceDepths.length > 0) {
        transparentBraceDepths.pop();
        pendingDoc = null;
        pendingSingleLineDoc = [];
        i += 1;
        continue;
      }
      if (ch === ";") {
        pendingDoc = null;
        pendingSingleLineDoc = [];
        i += 1;
        continue;
      }
      stmtStart = i;
      flushSingleLineDocs();
    }

    if (ch === "(" && braceDepth === 0) {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")" && braceDepth === 0) {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (ch === "=" && braceDepth === 0 && parenDepth === 0) {
      sawTopEquals = true;
      i += 1;
      continue;
    }

    if (ch === "{") {
      if (braceDepth === 0 && stmtStart !== -1) {
        bodyStart = i;
        const cleanPrefix = stripCommentsAndNormalize(src.slice(stmtStart, i));
        if (/^(?:extern\s+"C"|namespace\b)/i.test(cleanPrefix)) {
          transparentBraceDepths.push(0);
          resetStatement();
          pendingDoc = null;
          i += 1;
          continue;
        }
        if (isTypeBlockHeader(cleanPrefix)) {
          sawTypeBraceBlock = true;
        }
      }
      braceDepth += 1;
      i += 1;
      continue;
    }

    if (ch === "}") {
      if (braceDepth > 0) {
        braceDepth -= 1;
        if (braceDepth === 0 && stmtStart !== -1 && !sawTypeBraceBlock) {
          if (!sawTopEquals) {
            const cleanHeader = stripCommentsAndNormalize(src.slice(stmtStart, bodyStart));
            const fnName = extractFunctionName(cleanHeader);
            if (fnName) {
              if (refs) collectBodyRefs(src.slice(bodyStart, i + 1), lineAt(lineStarts, bodyStart), fnName, relPath, refs);
              const startLine = lineAt(lineStarts, stmtStart);
              const endLine = lineAt(lineStarts, i);
              const docComment = takePendingDoc(startLine);
              symbols.push({
                name: fnName,
                kind: "function",
                peripheral: pathPeripheral ?? detectPeripheral(fnName),
                signature:
                  cleanHeader.length > 300 ? `${cleanHeader.slice(0, 297)}...` : cleanHeader,
                docComment,
                bodyPreview: preview(startLine, endLine),
                relPath,
                startLine,
                endLine,
              });
            }
          }
          resetStatement();
          pendingDoc = null;
        }
      } else if (transparentBraceDepths.length > 0) {
        transparentBraceDepths.pop();
        resetStatement();
        pendingDoc = null;
      }
      i += 1;
      continue;
    }

    if (ch === ";" && braceDepth === 0 && parenDepth === 0) {
      if (stmtStart !== -1) {
        const startLine = lineAt(lineStarts, stmtStart);
        const endLine = lineAt(lineStarts, i);
        const rawStmt = src.slice(stmtStart, i + 1);
        const cleanStmt = stripCommentsAndNormalize(rawStmt);
        const docComment = takePendingDoc(startLine);

        if (sawTypeBraceBlock || /^typedef\b/.test(cleanStmt)) {
          const parsedType = parseTypeDeclaration(cleanStmt);
          if (parsedType) {
            symbols.push({
              name: parsedType.name,
              kind: parsedType.kind,
              peripheral: pathPeripheral ?? detectPeripheral(parsedType.name),
              signature:
                parsedType.signature.length > 300
                  ? `${parsedType.signature.slice(0, 297)}...`
                  : parsedType.signature,
              docComment,
              bodyPreview: preview(startLine, endLine),
              relPath,
              startLine,
              endLine,
            });
          }
        } else if (!sawTopEquals) {
          const headerNoSemi = cleanStmt.replace(/;\s*$/, "").trim();
          const fnName = extractFunctionName(headerNoSemi);
          if (fnName) {
            symbols.push({
              name: fnName,
              kind: "function",
              peripheral: pathPeripheral ?? detectPeripheral(fnName),
              signature:
                headerNoSemi.length > 300 ? `${headerNoSemi.slice(0, 297)}...` : headerNoSemi,
              docComment,
              bodyPreview: null,
              relPath,
              startLine,
              endLine,
            });
          }
        }
        resetStatement();
      }
      pendingDoc = null;
      i += 1;
      continue;
    }

    i += 1;
  }

  return symbols;
}
