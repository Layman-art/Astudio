import React, { useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  GitCompareArrows,
  Loader2,
  Sparkles,
  Wrench,
} from "lucide-react";
import { AGENT_META, type AgentId, type MessageRecord, type ReviewFocus } from "../types";
import { MathMarkdown } from "./MathMarkdown";

interface MessageCardProps {
  message: MessageRecord;
  compact?: boolean;
  onCrossReview?: (messageId: string, reviewers: AgentId[], focus: ReviewFocus) => void;
}

export const MessageCard: React.FC<MessageCardProps> = ({
  message,
  compact = false,
  onCrossReview,
}) => {
  const [showThinking, setShowThinking] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [reviewMenuOpen, setReviewMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  if (message.role === "user") {
    return (
      <div className="rounded-2xl border border-slate-200 bg-slate-100/80 px-4 py-3">
        <div className="mb-1 flex items-center justify-between text-[11px] text-slate-500">
          <span className="font-semibold text-slate-700">我</span>
          <span>{new Date(message.created_at).toLocaleTimeString()}</span>
        </div>
        <div className="whitespace-pre-wrap text-[13.5px] leading-relaxed text-slate-900">
          {message.content}
        </div>
        {message.attachments.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {message.attachments.map((att) => (
              <span
                key={att}
                className="rounded-md border border-sky-200 bg-sky-50 px-2 py-0.5 font-mono text-[11px] text-sky-700"
              >
                {att.split(/[\\/]/).pop()}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }

  const aid = message.agent_id || "agy";
  const meta = AGENT_META[aid];
  const otherAgents = (["agy", "claude", "codex"] as AgentId[]).filter((a) => a !== aid);

  const handleCopy = () => {
    navigator.clipboard
      .writeText(message.content)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };

  const triggerReview = (focus: ReviewFocus) => {
    setReviewMenuOpen(false);
    onCrossReview?.(message.id, otherAgents, focus);
  };

  return (
    <div className={`rounded-2xl border bg-white shadow-2xs ${meta.borderColor} ${compact ? "p-3.5" : "p-4"}`}>
      {/* Header */}
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`rounded-lg px-2 py-0.5 text-[11px] font-semibold ${meta.badgeBg} ${meta.badgeText}`}>
            {meta.name}
          </span>
          {message.status === "streaming" && (
            <span className="inline-flex items-center gap-1 text-[11px] text-slate-500">
              <Loader2 className="h-3 w-3 animate-spin" />
              思考与生成中…
            </span>
          )}
          {message.status === "cancelled" && (
            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">已停止</span>
          )}
          {message.status === "error" && (
            <span className="rounded bg-red-50 px-1.5 py-0.5 text-[10px] text-red-600">异常</span>
          )}
        </div>

        <div className="relative flex items-center gap-1">
          <button
            type="button"
            onClick={handleCopy}
            title="复制 Markdown & LaTeX"
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
            {copied ? "已复制" : "复制"}
          </button>

          {onCrossReview && message.status === "completed" && message.content.trim().length > 0 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setReviewMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
              >
                <GitCompareArrows className="h-3 w-3 text-indigo-600" />
                交叉互审
              </button>
              {reviewMenuOpen && (
                <div className="absolute right-0 top-full z-20 mt-1 w-48 rounded-xl border border-slate-200 bg-white p-1 shadow-xl">
                  <button
                    type="button"
                    onClick={() => triggerReview("math_derivation")}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-100"
                  >
                    <Sparkles className="h-3.5 w-3.5 text-sky-600" />
                    数学推导与量纲核查
                  </button>
                  <button
                    type="button"
                    onClick={() => triggerReview("code_verification")}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-100"
                  >
                    <Wrench className="h-3.5 w-3.5 text-emerald-600" />
                    代码与公式一致性检查
                  </button>
                  <button
                    type="button"
                    onClick={() => triggerReview("paper_polish")}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 hover:bg-slate-100"
                  >
                    <GitCompareArrows className="h-3.5 w-3.5 text-orange-600" />
                    IEEE 论文审稿与润色
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Collapsible Thinking */}
      {message.thinking && (
        <div className="mb-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70">
          <button
            type="button"
            onClick={() => setShowThinking((v) => !v)}
            className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11px] font-medium text-slate-500 hover:text-slate-800"
          >
            {showThinking ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            思考过程 ({message.thinking.length} 字)
          </button>
          {showThinking && (
            <div className="max-h-56 overflow-y-auto border-t border-slate-200/70 px-3 py-2 font-mono text-[11.5px] whitespace-pre-wrap text-slate-600">
              {message.thinking}
            </div>
          )}
        </div>
      )}

      {/* Collapsible Tool Calls */}
      {message.tool_calls.length > 0 && (
        <div className="mb-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70">
          <button
            type="button"
            onClick={() => setShowTools((v) => !v)}
            className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11px] font-medium text-slate-500 hover:text-slate-800"
          >
            {showTools ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            <Wrench className="h-3 w-3" />
            工具执行 ({message.tool_calls.length})
          </button>
          {showTools && (
            <div className="space-y-1.5 border-t border-slate-200/70 p-2.5 text-[11px]">
              {message.tool_calls.map((tc) => (
                <div key={tc.id} className="rounded-lg border border-slate-200 bg-white p-2">
                  <div className="flex items-center justify-between">
                    <span className="font-mono font-semibold text-slate-800">{tc.name}</span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                      {tc.status}
                    </span>
                  </div>
                  {tc.output && (
                    <pre className="mt-1 max-h-32 overflow-auto rounded bg-slate-900 p-2 font-mono text-[10.5px] text-slate-200">
                      {tc.output}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main Content with EE+AI LaTeX */}
      {message.content ? (
        <MathMarkdown
          content={message.content}
          roomId={message.room_id}
          generatedImages={message.generated_images}
          streaming={message.status === "streaming"}
        />
      ) : message.status === "streaming" ? (
        <div className="py-2 text-xs text-slate-400">正在等待 {meta.name} 返回流式内容…</div>
      ) : null}
    </div>
  );
};
