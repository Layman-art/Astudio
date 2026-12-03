import React from "react";
import {
  Brain,
  Cpu,
  Gauge,
  HardDrive,
  MemoryStick,
  Network,
  RefreshCw,
  Sparkles,
  Terminal,
} from "lucide-react";
import type { AgentId, HardwareSnapshot, QuotaBar, QuotaSnapshot } from "../types";

interface QuotaDashboardProps {
  snapshot: QuotaSnapshot | null;
  showHardware: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}

function AgentGlyph({ agentId }: { agentId: AgentId }) {
  if (agentId === "codex") {
    return (
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-emerald-500 text-white shadow-xs">
        <Terminal className="h-3.5 w-3.5" />
      </span>
    );
  }
  if (agentId === "claude") {
    return (
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-orange-200 bg-orange-100 text-orange-600">
        <Brain className="h-3.5 w-3.5" />
      </span>
    );
  }
  return (
    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-sky-500 text-white shadow-xs">
      <Sparkles className="h-3.5 w-3.5" />
    </span>
  );
}

function HardwareCards({ hw }: { hw: HardwareSnapshot }) {
  return (
    <div className="grid grid-cols-5 gap-2.5">
      {/* CPU */}
      <div className="rounded-2xl border border-slate-200/70 bg-slate-100/90 p-3">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
          <Cpu className="h-3.5 w-3.5 text-blue-500" />
          <span>CPU</span>
        </div>
        <div className="mt-1 text-lg font-bold tracking-tight text-slate-900">
          {Math.round(hw.cpu_percent)}%
        </div>
        <div className="text-[11px] text-slate-400">
          {hw.cpu_temp_c !== null ? `${hw.cpu_temp_c}°C` : "实时负载"}
        </div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
          <div
            className="h-full rounded-full bg-blue-500 transition-all duration-300"
            style={{ width: `${Math.min(100, hw.cpu_percent)}%` }}
          />
        </div>
      </div>

      {/* GPU */}
      <div className="rounded-2xl border border-slate-200/70 bg-slate-100/90 p-3">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
          <Gauge className="h-3.5 w-3.5 text-indigo-500" />
          <span>GPU</span>
        </div>
        <div className="mt-1 text-lg font-bold tracking-tight text-slate-900">
          {hw.gpu_percent !== null ? `${Math.round(hw.gpu_percent)}%` : "—"}
        </div>
        <div className="text-[11px] text-slate-400">
          {hw.gpu_temp_c !== null ? `${hw.gpu_temp_c}°C` : "无独显探针"}
        </div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
          <div
            className="h-full rounded-full bg-indigo-500 transition-all duration-300"
            style={{ width: `${Math.min(100, hw.gpu_percent ?? 0)}%` }}
          />
        </div>
      </div>

      {/* Memory */}
      <div className="rounded-2xl border border-slate-200/70 bg-slate-100/90 p-3">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
          <MemoryStick className="h-3.5 w-3.5 text-fuchsia-500" />
          <span>内存</span>
        </div>
        <div className="mt-1 text-lg font-bold tracking-tight text-slate-900">
          {Math.round(hw.memory_percent)}%
        </div>
        <div className="text-[11px] text-slate-400">{hw.memory_used_gb.toFixed(1)} GB</div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
          <div
            className="h-full rounded-full bg-fuchsia-500 transition-all duration-300"
            style={{ width: `${Math.min(100, hw.memory_percent)}%` }}
          />
        </div>
      </div>

      {/* Disk */}
      <div className="rounded-2xl border border-slate-200/70 bg-slate-100/90 p-3">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
          <HardDrive className="h-3.5 w-3.5 text-cyan-500" />
          <span>磁盘 ({hw.disk_mount})</span>
        </div>
        <div className="mt-1 text-lg font-bold tracking-tight text-slate-900">
          {hw.disk_free_gb.toFixed(1)} <span className="text-xs font-semibold">GB</span>
        </div>
        <div className="text-[11px] text-slate-400">可用</div>
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
          <div
            className="h-full rounded-full bg-cyan-500 transition-all duration-300"
            style={{ width: `${Math.min(100, hw.disk_used_percent)}%` }}
          />
        </div>
      </div>

      {/* Network */}
      <div className="rounded-2xl border border-slate-200/70 bg-slate-100/90 p-3">
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
          <Network className="h-3.5 w-3.5 text-emerald-500" />
          <span>网络</span>
        </div>
        <div className="mt-1.5 space-y-0.5 text-[12px] font-semibold text-slate-800">
          <div className="flex items-center gap-1">
            <span className="text-emerald-600">↓</span>
            <span>{hw.net_down_kbps.toFixed(1)} KB/s</span>
          </div>
          <div className="flex items-center gap-1">
            <span className="text-blue-600">↑</span>
            <span>{hw.net_up_kbps.toFixed(1)} KB/s</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function QuotaRow({ bar }: { bar: QuotaBar }) {
  const pctUnknown = bar.used_percent === null;
  const pctVal = bar.used_percent ?? 0;

  const spentPart =
    bar.estimated_spent_usd !== null && bar.estimated_spent_usd > 0
      ? bar.estimated_limit_usd !== null
        ? ` · $${bar.estimated_spent_usd} / ≈$${bar.estimated_limit_usd}`
        : ` · $${bar.estimated_spent_usd}`
      : "";

  return (
    <div
      title={[
        bar.label,
        pctUnknown ? "官方比例暂未同步（待完成一轮对话或刷新）" : `已用 ${bar.used_percent}%（剩余 ${bar.remaining_percent}%）`,
        bar.reset_countdown ? bar.reset_countdown : null,
        bar.elapsed_percent !== null ? `白线：当前周期已过去 ${bar.elapsed_percent}%` : null,
        `来源：${bar.source}`,
      ]
        .filter(Boolean)
        .join("\n")}
      className="flex items-center gap-3 rounded-2xl border border-slate-200/70 bg-slate-100/85 px-3.5 py-2.5 transition-colors hover:bg-slate-100"
    >
      <AgentGlyph agentId={bar.agent_id} />

      <div className="w-48 shrink-0 truncate text-[13px] font-medium text-slate-700">
        {bar.label}
      </div>

      {/* Progress track + white pacing tick marker */}
      <div className="relative h-3 flex-1 overflow-hidden rounded-full bg-slate-300/70">
        {!pctUnknown && (
          <div
            className="h-full rounded-full transition-all duration-500"
            style={{
              width: `${Math.max(0, Math.min(100, pctVal))}%`,
              backgroundColor: bar.color,
              opacity: bar.stale ? 0.55 : 1,
            }}
          />
        )}
        {bar.elapsed_percent !== null && (
          <div
            className="pointer-events-none absolute top-0 bottom-0 w-[2.5px] bg-white shadow-[0_0_2px_rgba(0,0,0,0.45)]"
            style={{ left: `${Math.max(1, Math.min(99, bar.elapsed_percent))}%` }}
          />
        )}
      </div>

      <div className="w-44 shrink-0 text-right font-mono text-[12.5px] font-semibold text-slate-800">
        <span>{pctUnknown ? "未知" : `${Math.round(pctVal)}%`}</span>
        {spentPart && <span className="text-slate-600">{spentPart}</span>}
      </div>
    </div>
  );
}

export const QuotaDashboard: React.FC<QuotaDashboardProps> = ({
  snapshot,
  showHardware,
  refreshing,
  onRefresh,
}) => {
  return (
    <div className="w-[680px] max-w-[92vw] rounded-3xl border border-slate-200 bg-white/95 p-4 shadow-2xl backdrop-blur-md">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">三端 Agent 配额与资源监控</h3>
          <p className="text-[11px] text-slate-500">
            进度条白线表示本周期已过时间比例；悬停查看精确重置倒计时
          </p>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={refreshing}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          刷新配额
        </button>
      </div>

      {showHardware && snapshot?.hardware && (
        <div className="mb-3">
          <HardwareCards hw={snapshot.hardware} />
        </div>
      )}

      <div className="space-y-2">
        {snapshot && snapshot.bars.length > 0 ? (
          snapshot.bars.map((bar) => <QuotaRow key={bar.id} bar={bar} />)
        ) : (
          <div className="rounded-2xl bg-slate-50 p-4 text-center text-xs text-slate-500">
            正在采集 Antigravity / Claude Code / Codex 配额信息…
          </div>
        )}
      </div>

      {snapshot && snapshot.agents.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2.5 text-[11px] text-slate-500">
          <div className="flex flex-wrap items-center gap-3">
            {snapshot.agents.map((a) => {
              const dotClass =
                a.status === "ready"
                  ? "bg-emerald-500"
                  : a.status === "error"
                  ? "bg-red-500"
                  : "bg-amber-400";
              const label =
                a.status === "ready"
                  ? a.version || "已就绪"
                  : a.status === "error"
                  ? `异常: ${a.detail || "探测失败"}`
                  : "未安装";
              return (
                <span key={a.agent_id} className="inline-flex items-center gap-1.5" title={a.detail || a.binary_path || ""}>
                  <span className={`h-2 w-2 rounded-full ${dotClass}`} />
                  <span className="font-medium uppercase text-slate-700">{a.agent_id}</span>
                  <span className="max-w-[160px] truncate">{label}</span>
                </span>
              );
            })}
          </div>
          <span>更新于 {new Date(snapshot.updated_at).toLocaleTimeString()}</span>
        </div>
      )}
    </div>
  );
};
