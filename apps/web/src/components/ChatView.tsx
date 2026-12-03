import React from "react";
import { Columns3, Maximize2 } from "lucide-react";
import {
  AGENT_META,
  ALL_AGENTS,
  type AgentHealth,
  type AgentId,
  type AgentModelCatalog,
  type MessageRecord,
  type ModelCatalogs,
  type ReviewFocus,
  type Room,
} from "../types";
import { MessageCard } from "./MessageCard";
import { ModelChip, type ModelChoice } from "./ModelPicker";
import { AgentDot, IconButton, LiveDot, cx, useStickToBottom } from "./ui";

function messageVisibleForAgent(msg: MessageRecord, aid: AgentId): boolean {
  if (msg.role !== "user") return msg.agent_id === aid;
  // Backward compatibility: older messages with empty target_agents appear in all columns
  if (!msg.target_agents || msg.target_agents.length === 0) return true;
  return msg.target_agents.includes(aid);
}

interface AgentColumnProps {
  agentId: AgentId;
  room: Room;
  messages: MessageRecord[];
  /** The only agent on screen: centred reading column instead of a narrow lane. */
  focused: boolean;
  onFocus: () => void;
  onShowAll: () => void;
  onCrossReview: (messageId: string, reviewers: AgentId[], focus: ReviewFocus) => void;
  modelChoice: ModelChoice;
  health: AgentHealth | undefined;
  catalog: AgentModelCatalog | undefined;
  refreshingModels: boolean;
  onRefreshModels: () => void;
  onModelChange: (choice: ModelChoice) => void;
}

const AgentColumn: React.FC<AgentColumnProps> = ({
  agentId,
  room,
  messages,
  focused,
  onFocus,
  onShowAll,
  onCrossReview,
  modelChoice,
  health,
  catalog,
  refreshingModels,
  onRefreshModels,
  onModelChange,
}) => {
  const meta = AGENT_META[agentId];
  const colMessages = messages.filter((m) => messageVisibleForAgent(m, agentId));
  const streaming = colMessages.some((m) => m.status === "streaming");
  const { ref, onScroll } = useStickToBottom<HTMLDivElement>(messages, room.id);
  const measure = focused ? "mx-auto w-full max-w-3xl" : "w-full";

  return (
    <section aria-label={meta.name} className="flex min-h-0 min-w-0 flex-col">
      <div className={cx("shrink-0 border-b border-line", focused ? "px-6" : "px-4")}>
        {/* `relative` anchors the model popover, so it stays inside this column */}
        <div className={cx("relative flex h-10 items-center justify-between gap-3", measure)}>
          <div className="flex shrink-0 items-center gap-2">
            <AgentDot agentId={agentId} />
            <span className="text-ui font-semibold text-ink">{meta.name}</span>
            {streaming && <LiveDot />}
          </div>
          <div className="flex min-w-0 items-center gap-0.5">
            <ModelChip
              agentId={agentId}
              choice={modelChoice}
              health={health}
              catalog={catalog}
              refreshing={refreshingModels}
              onRefresh={onRefreshModels}
              onChange={onModelChange}
              note={`${room.agent_sessions[agentId] ? "已续接会话" : "新会话"} · 对所有会话生效，从下一条消息开始`}
            />
            {focused ? (
              <IconButton size="xs" label="并排显示全部 Agent" onClick={onShowAll}>
                <Columns3 className="h-3.5 w-3.5" />
              </IconButton>
            ) : (
              <IconButton size="xs" label={`只看 ${meta.name}`} onClick={onFocus}>
                <Maximize2 className="h-3 w-3" />
              </IconButton>
            )}
          </div>
        </div>
      </div>

      <div
        ref={ref}
        onScroll={onScroll}
        data-scroller
        className={cx("min-h-0 flex-1 overflow-y-auto", focused ? "px-6" : "px-4")}
      >
        <div className={cx("space-y-6 pt-5 pb-8", measure)}>
          {colMessages.length === 0 ? (
            <p className="pt-16 text-center text-ui text-faint">还没有和 {meta.name} 的对话</p>
          ) : (
            colMessages.map((msg) => (
              <MessageCard
                key={msg.id}
                message={msg}
                compact={!focused}
                showAgent={false}
                onCrossReview={onCrossReview}
              />
            ))
          )}
        </div>
      </div>
    </section>
  );
};

interface ChatViewProps {
  room: Room;
  messages: MessageRecord[];
  /** Agents on screen, which is also who the composer sends to. */
  targets: AgentId[];
  onFocusAgent: (agentId: AgentId) => void;
  onShowAll: () => void;
  onCrossReview: (messageId: string, reviewers: AgentId[], focus: ReviewFocus) => void;
  /** Astudio's own per-agent overrides; null leaves the choice to the CLI. */
  agentModels: Record<AgentId, string | null>;
  agentEfforts: Record<AgentId, string | null>;
  agentHealth: AgentHealth[];
  modelCatalogs: ModelCatalogs | null;
  refreshingModels: boolean;
  onRefreshModels: () => void;
  onModelChange: (agentId: AgentId, choice: ModelChoice) => void;
}

/**
 * One chat surface for both "compare" and "focus": a single selected agent gets a
 * centred reading column, two or three sit side by side.
 */
export const ChatView: React.FC<ChatViewProps> = ({
  room,
  messages,
  targets,
  onFocusAgent,
  onShowAll,
  onCrossReview,
  agentModels,
  agentEfforts,
  agentHealth,
  modelCatalogs,
  refreshingModels,
  onRefreshModels,
  onModelChange,
}) => {
  if (messages.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 pb-8 text-center">
        <h2 className="font-serif text-[28px] leading-tight tracking-tight text-ink">今天想研究什么？</h2>
        <p className="mt-3 max-w-md text-sm leading-relaxed text-subtle">
          把推导、代码或论文问题同时交给几个 Agent，并排比较它们的回答；也可以只留一个，专注深聊。
        </p>
      </div>
    );
  }

  const visible = ALL_AGENTS.filter((aid) => targets.includes(aid));

  return (
    <div
      className="grid min-h-0 flex-1 divide-x divide-line"
      style={{ gridTemplateColumns: `repeat(${visible.length}, minmax(0, 1fr))` }}
    >
      {visible.map((aid) => (
        <AgentColumn
          key={aid}
          agentId={aid}
          room={room}
          messages={messages}
          focused={visible.length === 1}
          onFocus={() => onFocusAgent(aid)}
          onShowAll={onShowAll}
          onCrossReview={onCrossReview}
          modelChoice={{ model: agentModels[aid] ?? null, effort: agentEfforts[aid] ?? null }}
          health={agentHealth.find((a) => a.agent_id === aid)}
          catalog={modelCatalogs?.[aid]}
          refreshingModels={refreshingModels}
          onRefreshModels={onRefreshModels}
          onModelChange={(choice) => onModelChange(aid, choice)}
        />
      ))}
    </div>
  );
};
