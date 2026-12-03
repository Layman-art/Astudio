/**
 * Electrical Engineering + AI LaTeX preprocessing & KaTeX macro presets.
 *
 * Hardened per Codex review (M1):
 * - Stateful line scanner tracks both backtick (```) AND tilde (~~~) fenced code
 *   blocks (including unclosed fences during streaming) AND tracks existing $$...$$
 *   display math blocks so already-wrapped \begin{aligned}...\end{aligned} is NEVER
 *   corrupted with nested $$.
 * - Extracts display equations strictly outside code blocks.
 * - Preserves ordinary currency like "$5 and $10" by only normalizing explicit LaTeX
 *   delimiters and avoiding rewriting currency text.
 */

export const EE_AI_KATEX_MACROS: Record<string, string> = {
  "\\R": "\\mathbb{R}",
  "\\C": "\\mathbb{C}",
  "\\N": "\\mathbb{N}",
  "\\Z": "\\mathbb{Z}",
  "\\E": "\\mathbb{E}",
  "\\Var": "\\operatorname{Var}",
  "\\Cov": "\\operatorname{Cov}",
  "\\argmin": "\\operatorname*{arg\\,min}",
  "\\argmax": "\\operatorname*{arg\\,max}",
  "\\diag": "\\operatorname{diag}",
  "\\tr": "\\operatorname{tr}",
  "\\rank": "\\operatorname{rank}",
  "\\sgn": "\\operatorname{sgn}",
  "\\Re": "\\operatorname{Re}",
  "\\Im": "\\operatorname{Im}",
  "\\phasor": "\\dot{#1}",
  "\\norm": "\\left\\lVert #1 \\right\\rVert",
  "\\abs": "\\left\\lvert #1 \\right\\rvert",
  "\\inner": "\\left\\langle #1, #2 \\right\\rangle",
  "\\st": "\\text{s.t.}",
};

const FENCE_RE = /^([ \t]*)(`{3,}|~{3,})/;
const BARE_ENV_START_RE = /^[ \t]*\\begin\{(equation\*?|align\*?|aligned|gather\*?|multline\*?|eqnarray\*?)\}/;

/**
 * Stateful Markdown + LaTeX normalizer safe for streaming, tilde fences,
 * nested environments, and currency strings.
 */
export function normalizeLatexMarkdown(raw: string): string {
  if (!raw) return "";

  const lines = raw.split("\n");
  const out: string[] = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  let inDisplayMath = false;
  let inBracketMath = false;
  let bracketBuf: string[] = [];

  let inBareEnv: string | null = null;
  let bareEnvBuf: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 1. Track fenced code blocks (``` or ~~~), including unclosed streaming fences
    const fenceMatch = FENCE_RE.exec(line);
    if (!inDisplayMath && !inBracketMath && !inBareEnv && fenceMatch) {
      const marker = fenceMatch[2];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        out.push(line);
        continue;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim() === marker) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        out.push(line);
        continue;
      }
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    // 2. Inside multi-line \[ ... \] block
    if (inBracketMath) {
      const closeIdx = line.indexOf("\\]");
      if (closeIdx >= 0) {
        const before = line.slice(0, closeIdx).trimEnd();
        const after = line.slice(closeIdx + 2);
        if (before) bracketBuf.push(before);
        out.push("$$");
        out.push(sanitizeEnvNames(bracketBuf.join("\n").trim()));
        out.push("$$");
        if (after.trim()) out.push(normalizeInlineLine(after));
        inBracketMath = false;
        bracketBuf = [];
      } else {
        bracketBuf.push(line);
      }
      continue;
    }

    // 3. Inside bare \begin{equation|align|...}...\end{...} NOT already inside $$
    if (inBareEnv) {
      bareEnvBuf.push(line);
      if (line.includes(`\\end{${inBareEnv}}`)) {
        out.push("$$");
        out.push(sanitizeEnvNames(bareEnvBuf.join("\n").trim()));
        out.push("$$");
        inBareEnv = null;
        bareEnvBuf = [];
      }
      continue;
    }

    // 4. Track existing $$ ... $$ display math blocks so we NEVER double-wrap environments inside them
    const trimmed = line.trim();
    if (trimmed === "$$") {
      inDisplayMath = !inDisplayMath;
      out.push(line);
      continue;
    }
    if (inDisplayMath) {
      out.push(sanitizeEnvNames(line));
      continue;
    }

    // Single-line $$ ... $$
    if (trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length > 4) {
      out.push(sanitizeEnvNames(line));
      continue;
    }

    // 5. Bare multi-line or single-line \begin{equation|align|...} outside $$
    const envMatch = BARE_ENV_START_RE.exec(line);
    if (envMatch) {
      const envName = envMatch[1];
      if (line.includes(`\\end{${envName}}`)) {
        out.push("$$");
        out.push(sanitizeEnvNames(line.trim()));
        out.push("$$");
      } else {
        inBareEnv = envName;
        bareEnvBuf = [line];
      }
      continue;
    }

    // 6. Multi-line \[ start
    const openBracket = line.indexOf("\\[");
    const closeBracket = openBracket >= 0 ? line.indexOf("\\]", openBracket + 2) : -1;
    if (openBracket >= 0 && closeBracket < 0 && !isInsideInlineCode(line, openBracket)) {
      const before = line.slice(0, openBracket);
      const rest = line.slice(openBracket + 2);
      if (before.trim()) out.push(normalizeInlineLine(before));
      inBracketMath = true;
      bracketBuf = rest.trim() ? [rest] : [];
      continue;
    }

    // 7. Ordinary prose line: convert inline \(...\) and single-line \[...\] outside inline code spans
    out.push(normalizeInlineLine(line));
  }

  // Flush any unclosed streaming block gracefully without dropping text
  if (inBracketMath && bracketBuf.length > 0) {
    out.push("$$", sanitizeEnvNames(bracketBuf.join("\n")), "$$");
  }
  if (inBareEnv && bareEnvBuf.length > 0) {
    out.push("$$", sanitizeEnvNames(bareEnvBuf.join("\n")), "$$");
  }

  return out.join("\n");
}

function sanitizeEnvNames(tex: string): string {
  return tex
    .replace(/\\begin\{eqnarray\*?\}/g, "\\begin{aligned}")
    .replace(/\\end\{eqnarray\*?\}/g, "\\end{aligned}")
    .replace(/\\begin\{equation\*?\}/g, "\\begin{aligned}")
    .replace(/\\end\{equation\*?\}/g, "\\end{aligned}");
}

function isInsideInlineCode(line: string, index: number): boolean {
  let backticks = 0;
  for (let i = 0; i < index; i++) {
    if (line[i] === "`") backticks++;
  }
  return backticks % 2 === 1;
}

function normalizeInlineLine(line: string): string {
  const parts = line.split(/(`[^`\n]+`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part; // inside inline code
      let s = part;
      // Single-line \[ ... \] -> $$\n...\n$$
      s = s.replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `\n$$\n${sanitizeEnvNames(inner.trim())}\n$$\n`);
      // Inline \( ... \) -> $...$
      s = s.replace(/\\\(([\s\S]*?)\\\)/g, (_m, inner: string) => `$${inner.trim()}$`);
      return s;
    })
    .join("");
}

/**
 * Extract all display math expressions ($$...$$) outside fenced code blocks.
 */
export function extractDisplayEquations(markdown: string): string[] {
  const normalized = normalizeLatexMarkdown(markdown);
  const lines = normalized.split("\n");
  const equations: string[] = [];

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inMath = false;
  let buf: string[] = [];

  for (const line of lines) {
    const fm = FENCE_RE.exec(line);
    if (!inMath && fm) {
      const marker = fm[2];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        continue;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim() === marker) {
        inFence = false;
        continue;
      }
    }
    if (inFence) continue;

    const trimmed = line.trim();
    if (!inMath && trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length > 4) {
      const inner = trimmed.slice(2, -2).trim();
      if (inner) equations.push(inner);
      continue;
    }
    if (trimmed === "$$") {
      if (inMath) {
        const eq = buf.join("\n").trim();
        if (eq) equations.push(eq);
        buf = [];
        inMath = false;
      } else {
        inMath = true;
        buf = [];
      }
      continue;
    }
    if (inMath) {
      buf.push(line);
    }
  }
  return equations;
}
