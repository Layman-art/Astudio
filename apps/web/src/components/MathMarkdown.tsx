import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import mermaid from "mermaid";
import { Check, Copy, Sigma } from "lucide-react";
import { EE_AI_KATEX_MACROS, extractDisplayEquations, normalizeLatexMarkdown } from "../utils/latex";
import { getApiBase, rawFileUrl } from "../api";

// Diagrams follow the app palette: ivory paper, oat nodes, ink labels.
mermaid.initialize({
  startOnLoad: false,
  theme: "base",
  themeVariables: {
    background: "#faf9f5",
    primaryColor: "#f5f4ed",
    primaryTextColor: "#141413",
    primaryBorderColor: "#b0aea5",
    secondaryColor: "#efede3",
    tertiaryColor: "#faf9f5",
    lineColor: "#87867f",
    textColor: "#3d3d3a",
    fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif',
    fontSize: "13px",
  },
  securityLevel: "strict",
});

/**
 * Recursively extract plain source text from highlighted React children.
 * Fixes M2: prevents `[object Object]` when copying rehype-highlight tokenized code blocks.
 */
function extractTextFromChildren(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractTextFromChildren).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractTextFromChildren(node.props.children);
  }
  return "";
}

function MermaidBlock({ chart }: { chart: string }) {
  const id = useId().replace(/:/g, "");
  const [svg, setSvg] = useState<string>("");
  const [err, setErr] = useState<string>("");

  useEffect(() => {
    let active = true;
    mermaid
      .render(`mmd_${id}`, chart)
      .then((res) => {
        if (active) {
          setSvg(res.svg);
          setErr("");
        }
      })
      .catch((e) => {
        if (active) setErr(String(e));
      });
    return () => {
      active = false;
    };
  }, [chart, id]);

  if (err) {
    return (
      <pre className="my-3 overflow-x-auto rounded-lg bg-surface p-3 font-mono text-xs leading-relaxed text-body">
        {chart}
      </pre>
    );
  }
  return (
    <div
      className="my-3 flex justify-center overflow-x-auto rounded-xl border border-line p-4"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

interface MathMarkdownProps {
  content: string;
  roomId?: string;
  generatedImages?: string[];
  streaming?: boolean;
  /** Slightly smaller type for the side-by-side columns. */
  compact?: boolean;
}

export const MathMarkdown: React.FC<MathMarkdownProps> = React.memo(
  ({ content, roomId, generatedImages = [], streaming = false, compact = false }) => {
    const normalized = useMemo(() => normalizeLatexMarkdown(content), [content]);
    const displayEquations = useMemo(
      () => (streaming ? [] : extractDisplayEquations(content)),
      [content, streaming]
    );
    const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
    const [copiedCode, setCopiedCode] = useState<string | null>(null);
    const containerRef = useRef<HTMLDivElement>(null);

    const copyText = (text: string, onDone: () => void) => {
      navigator.clipboard.writeText(text).then(onDone).catch(() => {});
    };

    // M2: Fresh per-render macro table prevents \gdef leakage across messages
    // M3: Defer expensive syntax highlighting until streaming completes
    const rehypePlugins = useMemo(() => {
      const katexPlugin: [typeof rehypeKatex, Record<string, unknown>] = [
        rehypeKatex,
        {
          throwOnError: false,
          strict: false,
          trust: false,
          macros: { ...EE_AI_KATEX_MACROS },
        },
      ];
      if (streaming) {
        return [katexPlugin];
      }
      // No language guessing: an unlabelled fence is often plain output (an error message,
      // a log line), and a guess both mis-colours it and labels it as e.g. "RUST".
      return [katexPlugin, [rehypeHighlight, { detect: false, ignoreMissing: true }] as const];
    }, [streaming, normalized]);

    // Attach click-to-copy LaTeX source on KaTeX display formula blocks
    useEffect(() => {
      const el = containerRef.current;
      if (!el || streaming) return;
      const blocks = el.querySelectorAll<HTMLElement>(".katex-display");
      const handlers: Array<[HTMLElement, () => void]> = [];
      blocks.forEach((blk, idx) => {
        blk.title = "点击复制该公式的原始 LaTeX 源码";
        blk.style.cursor = "pointer";
        const handler = () => {
          const annotation = blk.querySelector("annotation")?.textContent || displayEquations[idx];
          if (annotation) {
            copyText(annotation.trim(), () => {
              setCopiedIdx(idx);
              setTimeout(() => setCopiedIdx(null), 1500);
            });
          }
        };
        blk.addEventListener("click", handler);
        handlers.push([blk, handler]);
      });
      return () => {
        handlers.forEach(([blk, h]) => blk.removeEventListener("click", h));
      };
    }, [normalized, streaming, displayEquations]);

    return (
      <div ref={containerRef} className={`astudio-prose ${compact ? "is-compact" : ""}`}>
        {copiedIdx !== null && (
          <div
            role="status"
            className="pop-in fixed bottom-6 left-1/2 z-[60] inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-ink px-3.5 py-1.5 text-xs font-medium text-canvas shadow-pop"
          >
            <Check className="h-3.5 w-3.5" />
            已复制第 {copiedIdx + 1} 条公式的 LaTeX 源码
          </div>
        )}

        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkMath]}
          rehypePlugins={rehypePlugins as never}
          components={{
            code({ className, children, ...props }) {
              const match = /language-(\w+)/.exec(className || "");
              const lang = match?.[1] || "";
              const rawStr = extractTextFromChildren(children);
              const codeStr = rawStr.replace(/\n$/, "");
              // A fenced block always arrives with a trailing newline and inline code never
              // does, so test the raw text: a one-line fence with no language is still a block.
              const isBlock = Boolean(match) || rawStr.includes("\n");

              if (lang === "mermaid" && !streaming) {
                return <MermaidBlock chart={codeStr} />;
              }

              if (!isBlock) {
                return (
                  <code
                    className="rounded bg-strong/70 px-1 py-0.5 font-mono text-[0.86em] text-ink"
                    {...props}
                  >
                    {children}
                  </code>
                );
              }

              return (
                <div className="my-3 overflow-hidden rounded-xl bg-surface">
                  <div className="flex h-8 items-center justify-between pr-1.5 pl-3.5 text-micro text-subtle">
                    <span className="font-mono tracking-wide uppercase">{lang || "text"}</span>
                    <button
                      type="button"
                      onClick={() =>
                        copyText(codeStr, () => {
                          setCopiedCode(codeStr);
                          setTimeout(() => setCopiedCode(null), 1500);
                        })
                      }
                      className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-subtle transition-colors hover:bg-strong hover:text-ink"
                    >
                      {copiedCode === codeStr ? (
                        <>
                          <Check className="h-3 w-3" />
                          已复制
                        </>
                      ) : (
                        <>
                          <Copy className="h-3 w-3" />
                          复制
                        </>
                      )}
                    </button>
                  </div>
                  {/* Real code scrolls sideways; plain text wraps so a long message is readable */}
                  <pre
                    className={`px-3.5 pt-0.5 pb-3.5 text-[12.5px] leading-[1.65] ${
                      lang ? "overflow-x-auto" : "break-words whitespace-pre-wrap"
                    }`}
                  >
                    <code className={className} {...props}>
                      {children}
                    </code>
                  </pre>
                </div>
              );
            },
            img({ src, alt }) {
              // H13: Block untrusted remote tracking images in Markdown; allow local backend & data URIs only
              const allowed =
                typeof src === "string" &&
                (src.startsWith(getApiBase()) || src.startsWith("data:image/"));
              if (!allowed) {
                return (
                  <span className="inline-block rounded bg-surface px-2 py-0.5 text-micro text-subtle">
                    [已拦截外部图片: {alt || "image"}]
                  </span>
                );
              }
              return <img src={src} alt={alt || ""} className="my-3 max-h-80 rounded-lg border border-line" />;
            },
            table({ children }) {
              return (
                <div className="my-3 overflow-x-auto">
                  <table>{children}</table>
                </div>
              );
            },
          }}
        >
          {normalized}
        </ReactMarkdown>

        {displayEquations.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-0.5 text-micro text-subtle">
            <span className="mr-1 inline-flex items-center gap-1" title="点击编号复制对应公式的 LaTeX 源码">
              <Sigma className="h-3 w-3" />
              复制公式源码
            </span>
            {displayEquations.slice(0, 8).map((eq, idx) => (
              <button
                key={idx}
                type="button"
                title={eq}
                onClick={() =>
                  copyText(eq, () => {
                    setCopiedIdx(idx);
                    setTimeout(() => setCopiedIdx(null), 1500);
                  })
                }
                className="h-5 min-w-5 rounded px-1 font-mono text-micro text-muted transition-colors hover:bg-strong hover:text-ink"
              >
                {idx + 1}
              </button>
            ))}
          </div>
        )}

        {generatedImages.length > 0 && (
          <div className={`mt-3 grid grid-cols-1 gap-2 ${compact ? "" : "sm:grid-cols-2"}`}>
            {generatedImages.map((imgPath) => (
              <figure
                key={imgPath}
                className="overflow-hidden rounded-xl border border-line bg-raised p-2"
              >
                <img
                  src={rawFileUrl(imgPath, roomId)}
                  alt={imgPath.split(/[\\/]/).pop()}
                  className="max-h-64 w-full object-contain"
                />
                <figcaption className="mt-1.5 truncate text-center font-mono text-micro text-subtle">
                  {imgPath.split(/[\\/]/).pop()}
                </figcaption>
              </figure>
            ))}
          </div>
        )}
      </div>
    );
  }
);
