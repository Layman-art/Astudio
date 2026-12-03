import React, { useState } from "react";
import { Check, Crown, Download, Square } from "lucide-react";
import {
  AGENT_META,
  ALL_AGENTS,
  type AgentId,
  type MessageRecord,
  type ReviewFocus,
  type SeminarStatus,
} from "../types";
import { AutoTextarea, ComposerShell } from "./Composer";
import { MessageCard } from "./MessageCard";
import { AgentDot, Banner, Button, LiveDot, Select, cx, useStickToBottom } from "./ui";

const SEMINAR_TEMPLATES = [
  {
    label: "数学推导联合攻坚",
    prompt:
      "请围绕当前课题的核心数学模型与稳定性/收敛性推导展开组会研讨：先梳理严格数学假设，再由各位专家互相核查推导过程、边界条件与量纲，最终收敛到可直接写入论文的严谨定理与证明步骤。",
  },
  {
    label: "AI + 电气实验设计",
    prompt:
      "请围绕我们的电气工程 + AI 方法设计一套完整实验方案：包括物理约束嵌入方式（如潮流方程/状态空间方程）、对比基线、消融实验、评价指标与防数据泄漏策略，请各位专家互相挑刺并完善。",
  },
  {
    label: "IEEE 论文结构与审稿预演",
    prompt:
      "请以 IEEE Transactions 审稿标准主持一场论文预审组会：评估当前方法的创新点表述、理论支撑与实验说服力，提前预演审稿人可能提出的最尖锐问题并给出针对性回复与修改方案。",
  },
];

interface SeminarViewProps {
  roomId: string;
  messages: MessageRecord[];
  status: SeminarStatus | null;
  hasSharedLibrary: boolean;
  pinnedFiles: string[];
  onUnpin: (filePath: string) => void;
  onStartSeminar: (
    topic: string,
    chair: AgentId,
    participants: AgentId[],
    rounds: number
  ) => Promise<void>;
  onStopSeminar: () => Promise<void>;
  onExportMinutes: () => Promise<string | null>;
  onCrossReview: (messageId: string, reviewers: AgentId[], focus: ReviewFocus) => void;
}

export const SeminarView: React.FC<SeminarViewProps> = ({
  roomId,
  messages,
  status,
  hasSharedLibrary,
  pinnedFiles,
  onUnpin,
  onStartSeminar,
  onStopSeminar,
  onExportMinutes,
  onCrossReview,
}) => {
  const [chair, setChair] = useState<AgentId>("agy");
  const [participants, setParticipants] = useState<AgentId[]>(["agy", "claude", "codex"]);
  const [rounds, setRounds] = useState<number>(2);
  const [topic, setTopic] = useState("");
  const [starting, setStarting] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const { ref: timelineRef, onScroll } = useStickToBottom<HTMLDivElement>(messages, roomId);

  const isRunning = Boolean(status?.running);

  const handleChairSelect = (aid: AgentId) => {
    setChair(aid);
    if (!participants.includes(aid)) {
      setParticipants((prev) => [aid, ...prev]);
    }
  };

  const toggleParticipant = (aid: AgentId) => {
    if (aid === chair) return; // Chair must always attend
    setParticipants((prev) =>
      prev.includes(aid) ? prev.filter((x) => x !== aid) : [...prev, aid]
    );
  };

  const handleStart = async () => {
    if (!topic.trim() || participants.length < 2 || isRunning) return;
    setStarting(true);
    setErrMsg(null);
    setExportMsg(null);
    try {
      await onStartSeminar(topic.trim(), chair, participants, rounds);
      setTopic("");
    } catch (err) {
      setErrMsg(`启动组会失败：${err}`);
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    setErrMsg(null);
    try {
      await onStopSeminar();
    } catch (err) {
      setErrMsg(`停止组会失败：${err}`);
    }
  };

  const handleExport = async () => {
    setErrMsg(null);
    try {
      const savedName = await onExportMinutes();
      if (savedName) {
        setExportMsg(`已导出到共享库：${savedName}`);
        setTimeout(() => setExportMsg(null), 4000);
      }
    } catch (err) {
      setErrMsg(`导出失败：${err}`);
    }
  };

  const activeChair = status?.chair || chair;
  const hasStatus = Boolean(status && status.stage !== "idle");
  const statusTone =
    status?.stage === "error" ? "text-danger" : status?.stage === "completed" ? "text-ok" : "text-ink";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Context row: live progress on the left, minutes export on the right */}
      <div className="shrink-0 border-b border-line px-6">
        <div className="mx-auto flex h-10 w-full max-w-3xl items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-2 text-ui">
            {hasStatus && status ? (
              <>
                {isRunning && <LiveDot />}
                {status.stage === "completed" && <Check className="h-3.5 w-3.5 shrink-0 text-ok" />}
                <span className={cx("truncate font-medium", statusTone)}>{status.label || "组会状态更新"}</span>
                {status.total_rounds > 0 && (
                  <span className="shrink-0 text-xs text-subtle tabular-nums">
                    第 {status.round} / {status.total_rounds} 轮
                  </span>
                )}
              </>
            ) : (
              <span className="truncate text-subtle">主持 Agent 开场，各方互看发言、多轮互辩，会后输出结构化纪要</span>
            )}
          </div>

          {hasSharedLibrary && messages.length > 0 && !isRunning && (
            <Button variant="ghost" size="sm" onClick={handleExport} className="max-w-[60%]">
              {exportMsg ? (
                <>
                  <Check className="h-3 w-3 shrink-0" />
                  <span className="truncate">{exportMsg}</span>
                </>
              ) : (
                <>
                  <Download className="h-3 w-3" />
                  导出纪要到共享库
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      {/* Timeline */}
      <div ref={timelineRef} onScroll={onScroll} data-scroller className="min-h-0 flex-1 overflow-y-auto px-6">
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col">
          {messages.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center pb-8 text-center">
              <h2 className="font-serif text-[28px] leading-tight tracking-tight text-ink">开一场组会</h2>
              <p className="mt-3 max-w-lg text-sm leading-relaxed text-subtle">
                在下方写下议题。主持人（默认 Antigravity）会先拆解议题，再依次邀请其他 Agent
                基于前面全部发言展开多轮互辩，最后汇总成规范的 LaTeX 组会纪要。
              </p>
            </div>
          ) : (
            <div className="space-y-7 pt-6 pb-8">
              {messages.map((msg) => {
                const isChairSpeech = msg.role === "assistant" && msg.agent_id === activeChair;
                return (
                  <MessageCard
                    key={msg.id}
                    message={msg}
                    tag={isChairSpeech ? "主持" : undefined}
                    onCrossReview={onCrossReview}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Setup dock: topic, chair, participants, rounds */}
      <ComposerShell
        pinnedFiles={pinnedFiles}
        onUnpin={onUnpin}
        error={errMsg}
        onDismissError={() => setErrMsg(null)}
        above={
          !isRunning && !topic ? (
            <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
              {SEMINAR_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.label}
                  type="button"
                  onClick={() => setTopic(tpl.prompt)}
                  title={tpl.prompt}
                  className="h-7 rounded-full border border-line-strong px-3 text-xs text-muted transition-colors hover:bg-surface hover:text-ink"
                >
                  {tpl.label}
                </button>
              ))}
            </div>
          ) : undefined
        }
      >
        <AutoTextarea
          disabled={isRunning}
          value={topic}
          onChange={(e) => setTopic(e.target.value)}
          onEnter={handleStart}
          aria-label="组会议题"
          placeholder={
            isRunning
              ? "组会进行中…"
              : `写下本次组会的议题，由 ${AGENT_META[chair].name} 主持。Enter 开始，Shift+Enter 换行`
          }
        />

        <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-2 px-2.5 pt-1 pb-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 pl-1.5 text-xs text-subtle">
            <label className="inline-flex items-center gap-0.5">
              主持
              <Select
                quiet
                disabled={isRunning}
                value={chair}
                onChange={(e) => handleChairSelect(e.target.value as AgentId)}
              >
                {ALL_AGENTS.map((aid) => (
                  <option key={aid} value={aid}>
                    {AGENT_META[aid].name}
                  </option>
                ))}
              </Select>
            </label>

            <div role="group" aria-label="参会 Agent" className="inline-flex items-center gap-1">
              <span className="mr-0.5">参会</span>
              {ALL_AGENTS.map((aid) => {
                const included = participants.includes(aid);
                const isHost = aid === chair;
                return (
                  <button
                    key={aid}
                    type="button"
                    aria-pressed={included}
                    disabled={isRunning || isHost}
                    onClick={() => toggleParticipant(aid)}
                    title={isHost ? `${AGENT_META[aid].name} 是主持人，必须参会` : AGENT_META[aid].name}
                    className={cx(
                      "inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors",
                      included ? "bg-strong/80 text-ink" : "text-subtle hover:bg-ink/[0.06] hover:text-ink"
                    )}
                  >
                    {isHost ? (
                      <Crown className="h-3 w-3 text-muted" strokeWidth={2} />
                    ) : (
                      <AgentDot agentId={aid} hollow={!included} />
                    )}
                    {AGENT_META[aid].short}
                  </button>
                );
              })}
            </div>

            <label className="inline-flex items-center gap-0.5">
              轮数
              <Select
                quiet
                disabled={isRunning}
                value={rounds}
                onChange={(e) => setRounds(Number(e.target.value))}
              >
                <option value={1}>1 轮 · 快速研讨</option>
                <option value={2}>2 轮 · 互辩追问（推荐）</option>
                <option value={3}>3 轮 · 深度攻坚</option>
              </Select>
            </label>
          </div>

          {isRunning ? (
            <Button variant="secondary" onClick={handleStop}>
              <Square className="h-3 w-3 fill-current" />
              停止组会
            </Button>
          ) : (
            <Button
              variant="primary"
              onClick={handleStart}
              disabled={starting || !topic.trim() || participants.length < 2}
            >
              开始组会
            </Button>
          )}
        </div>
      </ComposerShell>
    </div>
  );
};
