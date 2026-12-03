import React, { useRef, useState } from "react";
import { Check, ChevronRight, Copy, GitCompareArrows, Loader2, Paperclip } from "lucide-react";
import {
  AGENT_META,
  ALL_AGENTS,
  type AgentId,
  type MessageRecord,
  type ReviewFocus,
  type ToolCallEvent,
} from "../types";
import { MathMarkdown } from "./MathMarkdown";
import { AgentDot, LiveDot, POPOVER_CLASS, cx, useDismiss } from "./ui";

interface MessageCardProps {
  message: MessageRecord;
  /** Side-by-side columns: tighter type, and long prompts collapse. */
  compact?: boolean;
  /** Show the agent name above the reply. Off inside a column that already names its agent. */
  showAgent?: boolean;
  /** Optional role label after the agent name, e.g. the seminar chair. */
  tag?: string;
  onCrossReview?: (messageId: string, reviewers: AgentId[], focus: ReviewFocus) => void;
}

const REVIEW_OPTIONS: Array<{ focus: ReviewFocus; label: string }> = [
  { focus: "math_derivation", label: "数学推导与量纲核查" },
  { focus: "code_verification", label: "代码与公式一致性检查" },
  { focus: "paper_polish", label: "IEEE 论文审稿与润色" },
];

const TOOL_STATUS: Record<ToolCallEvent["status"], { label: string; className: string }> = {
  running: { label: "执行中", className: "text-muted" },
  waiting_approval: { label: "等待审批", className: "text-warn" },
  completed: { label: "已完成", className: "text-subtle" },
  denied: { label: "已拒绝", className: "text-danger" },
  error: { label: "出错", className: "text-danger" },
};

const LONG_PROMPT_CHARS = 320;

const UserMessage: React.FC<{ message: MessageRecord; compact: boolean }> = ({ message, compact }) => {
  const [expanded, setExpanded] = useState(false);
  const collapsible =
    compact && (message.content.length > LONG_PROMPT_CHARS || message.content.split("\n").length > 6);

  return (
    <div className={cx("group/user relative flex flex-col", compact ? "items-stretch" : "items-end")}>
      <div
        className={cx(
          "rounded-2xl bg-surface px-4 py-2.5 text-ink",
          compact ? "text-ui leading-relaxed" : "max-w-[85%] text-sm leading-relaxed"
        )}
      >
        <div className={cx("break-words whitespace-pre-wrap", collapsible && !expanded && "clamp-prompt")}>
          {message.content}
        </div>
        {collapsible && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="mt-1 text-xs font-medium text-subtle hover:text-ink"
          >
            {expanded ? "收起" : "展开全文"}
          </button>
        )}
        {message.attachments.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
            {message.attachments.map((att) => (
              <span key={att} className="inline-flex min-w-0 items-center gap-1" title={att}>
                <Paperclip className="h-3 w-3 shrink-0 text-subtle" />
                <span className="truncate">{att.split(/[\\/]/).pop()}</span>
              </span>
            ))}
          </div>
        )}
      </div>
      <time
        dateTime={message.created_at}
        className="pointer-events-none absolute right-2 -bottom-[17px] text-micro text-faint opacity-0 transition-opacity group-hover/user:opacity-100"
      >
        {new Date(message.created_at).toLocaleTimeString()}
      </time>
    </div>
  );
};

export const MessageCard: React.FC<MessageCardProps> = ({
  message,
  compact = false,
  showAgent = true,
  tag,
  onCrossReview,
}) => {
  const [showThinking, setShowThinking] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [reviewMenuOpen, setReviewMenuOpen] = useState(false);
  const [reviewMenuUp, setReviewMenuUp] = useState(true);
  const [copied, setCopied] = useState(false);
  const reviewButtonRef = useRef<HTMLButtonElement>(null);
  const reviewMenuRef = useDismiss<HTMLDivElement>(reviewMenuOpen, () => setReviewMenuOpen(false));

  if (message.role === "user") {
    return <UserMessage message={message} compact={compact} />;
  }

  const aid = message.agent_id || "agy";
  const meta = AGENT_META[aid];
  const otherAgents = ALL_AGENTS.filter((a) => a !== aid);
  const isStreaming = message.status === "streaming";
  const canReview = Boolean(onCrossReview) && message.status === "completed" && message.content.trim().length > 0;
  const showHeader = showAgent || message.status !== "completed";

  const handleCopy = () => {
    navigator.clipboard
      .writeText(message.content)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };

  const toggleReviewMenu = () => {
    if (!reviewMenuOpen) {
      // Open towards whichever side of the scroll viewport has room.
      const btn = reviewButtonRef.current;
      const scroller = btn?.closest("[data-scroller]");
      if (btn && scroller) {
        const bounds = scroller.getBoundingClientRect();
        const rect = btn.getBoundingClientRect();
        setReviewMenuUp(bounds.bottom - rect.bottom < 132 && rect.top - bounds.top > 132);
      }
    }
    setReviewMenuOpen((v) => !v);
  };

  const triggerReview = (focus: ReviewFocus) => {
    setReviewMenuOpen(false);
    onCrossReview?.(message.id, otherAgents, focus);
  };

  const footerAction =
    "inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-xs text-subtle transition-colors hover:bg-hover hover:text-ink";

  return (
    <article className="min-w-0">
      {showHeader && (
        <header className="mb-1.5 flex h-5 items-center gap-2 text-xs">
          {showAgent && (
            <>
              <AgentDot agentId={aid} />
              <span className="text-ui font-semibold text-ink">{meta.name}</span>
              {tag && <span className="text-subtle">{tag}</span>}
            </>
          )}
          {isStreaming && (
            <span className="inline-flex items-center gap-1.5 text-subtle">
              <LiveDot />
              生成中
            </span>
          )}
          {message.status === "cancelled" && <span className="text-subtle">已停止</span>}
          {message.status === "error" && <span className="font-medium text-danger">异常中断</span>}
        </header>
      )}

      {(message.thinking || message.tool_calls.length > 0) && (
        <div className="mb-2">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-subtle">
            {message.thinking && (
              <button
                type="button"
                aria-expanded={showThinking}
                onClick={() => setShowThinking((v) => !v)}
                className="inline-flex items-center gap-1 transition-colors hover:text-ink"
              >
                <ChevronRight className={cx("h-3 w-3 transition-transform", showThinking && "rotate-90")} />
                思考过程 · {message.thinking.length.toLocaleString()} 字
              </button>
            )}
            {message.tool_calls.length > 0 && (
              <button
                type="button"
                aria-expanded={showTools}
                onClick={() => setShowTools((v) => !v)}
                className="inline-flex items-center gap-1 transition-colors hover:text-ink"
              >
                <ChevronRight className={cx("h-3 w-3 transition-transform", showTools && "rotate-90")} />
                工具调用 · {message.tool_calls.length}
              </button>
            )}
          </div>

          {showThinking && message.thinking && (
            <div className="mt-2 max-h-56 overflow-y-auto border-l-2 border-line py-0.5 pl-3 text-xs leading-relaxed whitespace-pre-wrap text-muted">
              {message.thinking}
            </div>
          )}

          {showTools && message.tool_calls.length > 0 && (
            <ul className="mt-2 divide-y divide-line border-l-2 border-line pl-3 text-xs">
              {message.tool_calls.map((tc) => {
                const st = TOOL_STATUS[tc.status] ?? { label: tc.status, className: "text-subtle" };
                return (
                  <li key={tc.id} className="py-1.5 first:pt-0.5 last:pb-0.5">
                    <div className="flex items-center justify-between gap-3">
                      <span className="truncate font-mono text-ink">{tc.name}</span>
                      <span className={cx("inline-flex shrink-0 items-center gap-1", st.className)}>
                        {tc.status === "running" && <Loader2 className="h-3 w-3 animate-spin" />}
                        {st.label}
                      </span>
                    </div>
                    {tc.output && (
                      <pre className="mt-1.5 max-h-32 overflow-auto rounded-lg bg-surface p-2.5 font-mono text-micro leading-relaxed text-body">
                        {tc.output}
                      </pre>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {message.content ? (
        <MathMarkdown
          content={message.content}
          roomId={message.room_id}
          generatedImages={message.generated_images}
          streaming={isStreaming}
          compact={compact}
        />
      ) : isStreaming ? (
        <div className="text-ui text-faint">正在等待 {meta.name} 返回内容…</div>
      ) : null}

      {!isStreaming && message.content && (
        <footer className="mt-1.5 -ml-1.5 flex items-center gap-0.5">
          <button type="button" onClick={handleCopy} title="复制 Markdown 与 LaTeX 源码" className={footerAction}>
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copied ? "已复制" : "复制"}
          </button>

          {canReview && (
            <div ref={reviewMenuRef} className="relative">
              <button
                ref={reviewButtonRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={reviewMenuOpen}
                onClick={toggleReviewMenu}
                title={`交给 ${otherAgents.map((a) => AGENT_META[a].name).join(" 与 ")} 审阅这条回复`}
                className={cx(footerAction, reviewMenuOpen && "bg-hover text-ink")}
              >
                <GitCompareArrows className="h-3 w-3" />
                交叉互审
              </button>
              {reviewMenuOpen && (
                <div
                  role="menu"
                  className={cx(
                    POPOVER_CLASS,
                    "absolute left-0 z-20 w-52 p-1",
                    reviewMenuUp ? "bottom-full mb-1" : "top-full mt-1"
                  )}
                >
                  {REVIEW_OPTIONS.map((opt) => (
                    <button
                      key={opt.focus}
                      type="button"
                      role="menuitem"
                      onClick={() => triggerReview(opt.focus)}
                      className="flex h-8 w-full items-center rounded-lg px-2.5 text-left text-ui text-ink transition-colors hover:bg-hover"
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </footer>
      )}
    </article>
  );
};
