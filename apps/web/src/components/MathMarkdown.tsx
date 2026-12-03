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

mermaid.initialize({
  startOnLoad: false,
  theme: "neutral",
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
      <pre className="my-2 overflow-x-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-200">
        {chart}
      </pre>
    );
  }
  return (
    <div
      className="my-3 flex justify-center overflow-x-auto rounded-xl border border-slate-200 bg-white p-3"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

interface MathMarkdownProps {
  content: string;
  roomId?: string;
  generatedImages?: string[];
  streaming?: boolean;
}

export const MathMarkdown: React.FC<MathMarkdownProps> = React.memo(
  ({ content, roomId, generatedImages = [], streaming = false }) => {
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
      return [katexPlugin, [rehypeHighlight, { detect: true, ignoreMissing: true }] as const];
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
      <div ref={containerRef} className="astudio-prose text-[14px] leading-relaxed text-slate-800">
        {copiedIdx !== null && (
          <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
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
              const codeStr = extractTextFromChildren(children).replace(/\n$/, "");
              const isBlock = Boolean(match) || codeStr.includes("\n");

              if (lang === "mermaid" && !streaming) {
                return <MermaidBlock chart={codeStr} />;
              }

              if (!isBlock) {
                return (
                  <code
                    className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[12.5px] text-slate-800"
                    {...props}
                  >
                    {children}
                  </code>
                );
              }

              return (
                <div className="group relative my-2.5 overflow-hidden rounded-xl border border-slate-200 bg-slate-950">
                  <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900/90 px-3 py-1.5 text-[11px] text-slate-400">
                    <span className="font-mono uppercase tracking-wide">{lang || "code"}</span>
                    <button
                      type="button"
                      onClick={() =>
                        copyText(codeStr, () => {
                          setCopiedCode(codeStr);
                          setTimeout(() => setCopiedCode(null), 1500);
                        })
                      }
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-slate-300 hover:bg-slate-800 hover:text-white"
                    >
                      {copiedCode === codeStr ? (
                        <>
                          <Check className="h-3 w-3 text-emerald-400" />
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
                  <pre className="overflow-x-auto p-3 text-[12.5px] leading-relaxed text-slate-100">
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
                  <span className="inline-block rounded bg-slate-100 px-2 py-0.5 text-[11px] text-slate-500">
                    [已拦截外部图片: {alt || "image"}]
                  </span>
                );
              }
              return <img src={src} alt={alt || ""} className="my-2 max-h-80 rounded-lg border border-slate-200" />;
            },
            table({ children }) {
              return (
                <div className="my-3 overflow-x-auto rounded-lg border border-slate-200">
                  <table className="min-w-full divide-y divide-slate-200 text-xs">{children}</table>
                </div>
              );
            },
          }}
        >
          {normalized}
        </ReactMarkdown>

        {displayEquations.length > 0 && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2">
            <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
              <Sigma className="h-3 w-3" />
              公式源码快捷复制 ({displayEquations.length})：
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
                className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-600 hover:border-sky-300 hover:bg-sky-50 hover:text-sky-700"
              >
                Eq.{idx + 1}
              </button>
            ))}
          </div>
        )}

        {generatedImages.length > 0 && (
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {generatedImages.map((imgPath) => (
              <figure
                key={imgPath}
                className="overflow-hidden rounded-xl border border-slate-200 bg-white p-2"
              >
                <img
                  src={rawFileUrl(imgPath, roomId)}
                  alt={imgPath.split(/[\\/]/).pop()}
                  className="max-h-64 w-full object-contain"
                />
                <figcaption className="mt-1 truncate text-center font-mono text-[11px] text-slate-500">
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
