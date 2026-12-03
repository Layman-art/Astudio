import React, { useLayoutEffect, useRef } from "react";
import { ArrowUp, Pin, Square, X } from "lucide-react";
import { AGENT_META, ALL_AGENTS, type AgentId } from "../types";
import { AgentDot, Banner, cx } from "./ui";

const MAX_INPUT_HEIGHT = 220;

/** Textarea that grows with its content up to a cap, then scrolls. */
export const AutoTextarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement> & { onEnter?: () => void }
>(({ value, onEnter, onKeyDown, className, ...rest }, forwardedRef) => {
  const innerRef = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_INPUT_HEIGHT)}px`;
  }, [value]);

  return (
    <textarea
      ref={(node) => {
        innerRef.current = node;
        if (typeof forwardedRef === "function") forwardedRef(node);
        else if (forwardedRef) forwardedRef.current = node;
      }}
      rows={2}
      value={value}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        // Enter sends, Shift+Enter breaks the line; never fire mid-IME composition.
        if (onEnter && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault();
          onEnter();
        }
      }}
      className={cx(
        "block w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-sm leading-relaxed text-ink placeholder:text-faint disabled:opacity-60",
        className
      )}
      {...rest}
    />
  );
});
AutoTextarea.displayName = "AutoTextarea";

/** Files pinned to the room: they travel with every message, so they sit inside the composer. */
const PinnedChips: React.FC<{ files: string[]; onUnpin: (filePath: string) => void }> = ({ files, onUnpin }) => (
  <div className="flex flex-wrap items-center gap-1.5 px-3 pt-3">
    {files.map((fp) => {
      const name = fp.split(/[\\/]/).pop();
      return (
        <span
          key={fp}
          title={`已固定并共享给全部 Agent：${fp}`}
          className="inline-flex h-6 max-w-[240px] items-center gap-1.5 rounded-md bg-surface pr-0.5 pl-2 text-xs text-body"
        >
          <Pin className="h-3 w-3 shrink-0 text-subtle" />
          <span className="truncate">{name}</span>
          <button
            type="button"
            onClick={() => onUnpin(fp)}
            aria-label={`取消固定 ${name}`}
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-subtle transition-colors hover:bg-ink/[0.06] hover:text-ink"
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      );
    })}
  </div>
);

interface ComposerShellProps {
  pinnedFiles: string[];
  onUnpin: (filePath: string) => void;
  error?: string | null;
  onDismissError?: () => void;
  /** Rendered above the card, e.g. seminar topic templates. */
  above?: React.ReactNode;
  children: React.ReactNode;
}

/** The input dock shared by chat and seminar, so both modes type in the same place. */
export const ComposerShell: React.FC<ComposerShellProps> = ({
  pinnedFiles,
  onUnpin,
  error,
  onDismissError,
  above,
  children,
}) => (
  <div className="relative shrink-0 px-6 pb-5">
    {/* Content above dissolves into the paper instead of being cut off by the card */}
    <div aria-hidden className="pointer-events-none absolute inset-x-0 -top-6 h-6 bg-linear-to-t from-canvas to-canvas/0" />
    <div className="mx-auto w-full max-w-3xl">
      {error && (
        <Banner className="mb-2" onDismiss={onDismissError}>
          {error}
        </Banner>
      )}
      {above}
      <div className="rounded-2xl border border-line-strong bg-raised transition-colors focus-within:border-subtle">
        {pinnedFiles.length > 0 && <PinnedChips files={pinnedFiles} onUnpin={onUnpin} />}
        {children}
      </div>
    </div>
  </div>
);

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onStop: () => void;
  isStreaming: boolean;
  sending: boolean;
  /** Who receives the next message. This also decides which columns are on screen. */
  targets: AgentId[];
  onToggleTarget: (agentId: AgentId) => void;
  onSelectAllTargets: () => void;
  agentMinRemaining: Record<AgentId, number | null>;
  lowRemainingCutoff: number;
  pinnedFiles: string[];
  onUnpin: (filePath: string) => void;
  error: string | null;
  onDismissError: () => void;
}

export const Composer: React.FC<ComposerProps> = ({
  value,
  onChange,
  onSend,
  onStop,
  isStreaming,
  sending,
  targets,
  onToggleTarget,
  onSelectAllTargets,
  agentMinRemaining,
  lowRemainingCutoff,
  pinnedFiles,
  onUnpin,
  error,
  onDismissError,
}) => {
  const names = targets.map((aid) => AGENT_META[aid].name).join("、");
  const roundButton =
    "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ink text-canvas transition-colors hover:bg-charcoal disabled:bg-strong disabled:text-faint";

  return (
    <ComposerShell pinnedFiles={pinnedFiles} onUnpin={onUnpin} error={error} onDismissError={onDismissError}>
      <AutoTextarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onEnter={() => {
          if (!isStreaming && !sending) onSend();
        }}
        aria-label="消息内容"
        placeholder={`发给 ${names}，支持 LaTeX。Enter 发送，Shift+Enter 换行`}
      />

      <div className="flex items-end justify-between gap-3 px-2.5 pt-1 pb-2.5">
        <div role="group" aria-label="发送给" className="flex min-w-0 flex-wrap items-center gap-1">
          {ALL_AGENTS.map((aid) => {
            const active = targets.includes(aid);
            const rem = agentMinRemaining[aid];
            const lowQuota = rem !== null && rem <= lowRemainingCutoff;
            const isLast = active && targets.length === 1;
            return (
              <button
                key={aid}
                type="button"
                aria-pressed={active}
                onClick={() => onToggleTarget(aid)}
                title={
                  isLast
                    ? "至少保留一个收件人"
                    : lowQuota && active
                    ? `${AGENT_META[aid].name} 仅剩 ${Math.round(rem!)}% 额度，可点击跳过`
                    : active
                    ? `不发给 ${AGENT_META[aid].name}`
                    : `同时发给 ${AGENT_META[aid].name}`
                }
                className={cx(
                  "inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors",
                  active ? "bg-strong/80 text-ink" : "text-subtle hover:bg-ink/[0.06] hover:text-ink"
                )}
              >
                <AgentDot agentId={aid} hollow={!active} />
                {AGENT_META[aid].name}
                {lowQuota && <span className="font-normal text-warn tabular-nums">剩 {Math.round(rem!)}%</span>}
              </button>
            );
          })}
          {targets.length < ALL_AGENTS.length && (
            <button
              type="button"
              onClick={onSelectAllTargets}
              className="h-7 rounded-lg px-2 text-xs text-subtle transition-colors hover:bg-ink/[0.06] hover:text-ink"
            >
              全选
            </button>
          )}
        </div>

        {isStreaming ? (
          <button type="button" onClick={onStop} title="停止生成" aria-label="停止生成" className={roundButton}>
            <Square className="h-3 w-3 fill-current" />
          </button>
        ) : (
          <button
            type="button"
            onClick={onSend}
            disabled={sending || !value.trim() || targets.length === 0}
            title="发送（Enter）"
            aria-label="发送"
            className={roundButton}
          >
            <ArrowUp className="h-4 w-4" strokeWidth={2.25} />
          </button>
        )}
      </div>
    </ComposerShell>
  );
};
