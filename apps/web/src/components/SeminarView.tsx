import React, { useState } from "react";
import {
  Check,
  Crown,
  Download,
  Loader2,
  Play,
  Sparkles,
  Square,
  Users,
} from "lucide-react";
import {
  AGENT_META,
  type AgentId,
  type MessageRecord,
  type ReviewFocus,
  type SeminarStatus,
} from "../types";
import { MessageCard } from "./MessageCard";

const ALL_AGENTS: AgentId[] = ["agy", "claude", "codex"];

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
  messages: MessageRecord[];
  status: SeminarStatus | null;
  hasSharedLibrary: boolean;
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
  messages,
  status,
  hasSharedLibrary,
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

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-slate-50/50">
      {/* Seminar Control Header */}
      <div className="shrink-0 border-b border-slate-200 bg-white px-5 py-3.5">
        <div className="mx-auto max-w-4xl space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-xl bg-amber-50 text-amber-600 border border-amber-200">
                <Users className="h-4 w-4" />
              </span>
              <div>
                <h2 className="text-sm font-semibold text-slate-900">多 Agent 科研组会模式</h2>
                <p className="text-[11px] text-slate-500">
                  指定一位主 Agent 主持开场、引导三方互看发言与交叉辩论，并在会后输出结构化组会纪要
                </p>
              </div>
            </div>

            {hasSharedLibrary && messages.length > 0 && !isRunning && (
              <button
                type="button"
                onClick={handleExport}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
              >
                {exportMsg ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600" />
                    {exportMsg}
                  </>
                ) : (
                  <>
                    <Download className="h-3.5 w-3.5 text-sky-600" />
                    导出纪要到共享库
                  </>
                )}
              </button>
            )}
          </div>

          {/* Chair, Participants, Rounds */}
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="inline-flex items-center gap-1 font-medium text-slate-600">
                <Crown className="h-3.5 w-3.5 text-amber-500" />
                主 Agent（主持）：
              </span>
              <div className="flex rounded-xl bg-slate-100 p-0.5">
                {ALL_AGENTS.map((aid) => (
                  <button
                    key={aid}
                    type="button"
                    disabled={isRunning}
                    onClick={() => handleChairSelect(aid)}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      chair === aid
                        ? "bg-white text-slate-900 shadow-2xs"
                        : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    {AGENT_META[aid].name}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              <span className="font-medium text-slate-600">参会：</span>
              {ALL_AGENTS.map((aid) => {
                const included = participants.includes(aid);
                const isHost = aid === chair;
                return (
                  <button
                    key={aid}
                    type="button"
                    disabled={isRunning || isHost}
                    onClick={() => toggleParticipant(aid)}
                    className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium ${
                      included
                        ? `${AGENT_META[aid].badgeBg} ${AGENT_META[aid].badgeText} ${AGENT_META[aid].borderColor}`
                        : "border-slate-200 bg-white text-slate-400"
                    }`}
                  >
                    {isHost && <Crown className="h-2.5 w-2.5 text-amber-500" />}
                    {AGENT_META[aid].short}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1.5">
              <span className="font-medium text-slate-600">讨论轮数：</span>
              <select
                disabled={isRunning}
                value={rounds}
                onChange={(e) => setRounds(Number(e.target.value))}
                className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-800"
              >
                <option value={1}>1 轮（快速研讨）</option>
                <option value={2}>2 轮（推荐 · 互辩追问）</option>
                <option value={3}>3 轮（深度攻坚）</option>
              </select>
            </div>
          </div>

          {/* Live Seminar Progress Banner */}
          {status && status.stage !== "idle" && (
            <div
              className={`flex items-center justify-between rounded-xl border px-3.5 py-2 text-xs ${
                isRunning
                  ? "border-sky-200 bg-sky-50 text-sky-900"
                  : status.stage === "completed"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                  : "border-amber-200 bg-amber-50 text-amber-800"
              }`}
            >
              <div className="flex items-center gap-2 font-medium">
                {isRunning && <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-600" />}
                <span>{status.label || "组会状态更新"}</span>
              </div>
              {status.total_rounds > 0 && (
                <span className="font-mono text-[11px] opacity-80">
                  Round {status.round}/{status.total_rounds}
                </span>
              )}
            </div>
          )}

          {errMsg && (
            <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-1.5 text-xs text-red-700">
              {errMsg}
            </div>
          )}

          {/* Quick templates + Topic input */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
              <Sparkles className="h-3 w-3" />
              科研议题模板：
            </span>
            {SEMINAR_TEMPLATES.map((tpl) => (
              <button
                key={tpl.label}
                type="button"
                disabled={isRunning}
                onClick={() => setTopic(tpl.prompt)}
                className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] text-slate-600 hover:border-sky-300 hover:bg-sky-50 hover:text-sky-700 disabled:opacity-50"
              >
                {tpl.label}
              </button>
            ))}
          </div>

          <div className="flex items-end gap-2">
            <textarea
              rows={2}
              disabled={isRunning}
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleStart();
                }
              }}
              placeholder={`输入本次组会议题（如：讨论神经微分方程在暂态稳定评估中的梯度消失问题与改进方案），将由 ${AGENT_META[chair].name} 主持三方交流…`}
              className="max-h-36 min-h-[48px] flex-1 resize-y rounded-2xl border border-slate-300 bg-slate-50 px-3.5 py-2 text-[13px] text-slate-900 focus:border-sky-400 focus:bg-white focus:outline-none disabled:opacity-60"
            />
            {isRunning ? (
              <button
                type="button"
                onClick={onStopSeminar}
                className="inline-flex h-11 items-center gap-1.5 rounded-2xl bg-red-600 px-4 text-xs font-semibold text-white hover:bg-red-700"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                停止组会
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStart}
                disabled={starting || !topic.trim() || participants.length < 2}
                className="inline-flex h-11 items-center gap-1.5 rounded-2xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                开始主持组会
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Seminar Timeline */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto max-w-4xl space-y-3.5">
          {messages.length === 0 ? (
            <div className="mt-10 rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center text-xs text-slate-500">
              <p className="font-medium text-slate-700">在上方输入议题并点击「开始主持组会」</p>
              <p className="mt-1.5 text-slate-500">
                主持人（默认 Antigravity）会先拆解议题，然后依次邀请 Claude Code 与 Codex 基于前面全部发言展开多轮互辩，最后汇总输出规范的 LaTeX 科研组会纪要。
              </p>
            </div>
          ) : (
            messages.map((msg) => {
              const isChairSpeech = msg.role === "assistant" && msg.agent_id === activeChair;
              return (
                <div
                  key={msg.id}
                  className={isChairSpeech ? "rounded-2xl ring-2 ring-amber-300/70" : ""}
                >
                  <MessageCard message={msg} onCrossReview={onCrossReview} />
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
