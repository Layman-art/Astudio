import React from "react";
import { Cpu, Gauge, HardDrive, MemoryStick, Network, RefreshCw } from "lucide-react";
import { AGENT_META, type AgentHealth, type HardwareSnapshot, type QuotaBar, type QuotaSnapshot } from "../types";
import { AgentDot, Button, POPOVER_CLASS, cx } from "./ui";

interface QuotaDashboardProps {
  snapshot: QuotaSnapshot | null;
  showHardware: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}

const HardwareTile: React.FC<{
  icon: React.ReactNode;
  label: string;
  value: React.ReactNode;
  detail?: string;
  percent?: number | null;
}> = ({ icon, label, value, detail, percent }) => (
  <div className="rounded-xl bg-surface px-3 py-2.5">
    <div className="flex items-center gap-1.5 text-micro text-subtle">
      {icon}
      <span className="truncate">{label}</span>
    </div>
    <div className="mt-1.5 text-[17px] leading-none font-semibold tracking-tight text-ink tabular-nums">{value}</div>
    <div className="mt-1 h-4 truncate text-micro text-subtle">{detail}</div>
    {percent !== undefined && (
      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-strong">
        <div
          className="h-full rounded-full bg-muted transition-all duration-300"
          style={{ width: `${Math.max(0, Math.min(100, percent ?? 0))}%` }}
        />
      </div>
    )}
  </div>
);

function HardwareCards({ hw }: { hw: HardwareSnapshot }) {
  const iconClass = "h-3.5 w-3.5 shrink-0";
  return (
    <div className="grid grid-cols-5 gap-2">
      <HardwareTile
        icon={<Cpu className={iconClass} strokeWidth={1.75} />}
        label="CPU"
        value={`${Math.round(hw.cpu_percent)}%`}
        detail={hw.cpu_temp_c !== null ? `${hw.cpu_temp_c}°C` : "实时负载"}
        percent={hw.cpu_percent}
      />
      <HardwareTile
        icon={<Gauge className={iconClass} strokeWidth={1.75} />}
        label="GPU"
        value={hw.gpu_percent !== null ? `${Math.round(hw.gpu_percent)}%` : "—"}
        detail={
          hw.gpu_temp_c !== null
            ? `${hw.gpu_temp_c}°C`
            : hw.gpu_mem_used_gb !== null
            ? `${hw.gpu_mem_used_gb.toFixed(2)} GB`
            : "实时负载"
        }
        percent={hw.gpu_percent}
      />
      <HardwareTile
        icon={<MemoryStick className={iconClass} strokeWidth={1.75} />}
        label="内存"
        value={`${Math.round(hw.memory_percent)}%`}
        detail={`${hw.memory_used_gb.toFixed(1)} / ${hw.memory_total_gb.toFixed(0)} GB`}
        percent={hw.memory_percent}
      />
      <HardwareTile
        icon={<HardDrive className={iconClass} strokeWidth={1.75} />}
        label={`磁盘 ${hw.disk_mount}`}
        value={
          <>
            {hw.disk_free_gb.toFixed(1)}
            <span className="ml-0.5 text-micro font-medium text-subtle">GB</span>
          </>
        }
        detail="可用"
        percent={hw.disk_used_percent}
      />
      <HardwareTile
        icon={<Network className={iconClass} strokeWidth={1.75} />}
        label="网络"
        value={
          <span className="flex flex-col gap-1.5 text-xs font-medium">
            <span>↓ {hw.net_down_kbps.toFixed(1)}</span>
            <span>↑ {hw.net_up_kbps.toFixed(1)}</span>
          </span>
        }
        detail="KB/s"
      />
    </div>
  );
}

function QuotaRow({ bar }: { bar: QuotaBar }) {
  const pctUnknown = bar.remaining_percent === null;
  const remVal = bar.remaining_percent ?? 0;
  // Convert elapsed time % to remaining time % so the pacing tick shares the bar's axis:
  // fill reaching past the tick = quota to spare; fill short of it = burning faster than time.
  const remTimePct =
    bar.elapsed_percent !== null ? Math.max(1, Math.min(99, 100 - bar.elapsed_percent)) : null;

  const spentPart =
    bar.estimated_spent_usd !== null && bar.estimated_spent_usd > 0
      ? bar.estimated_limit_usd !== null
        ? `$${bar.estimated_spent_usd} / ≈$${bar.estimated_limit_usd}`
        : `$${bar.estimated_spent_usd}`
      : "";

  return (
    <div
      title={[
        bar.label,
        pctUnknown
          ? "还没有拿到官方剩余比例：给这个 Agent 发一条消息后会自动同步"
          : `剩余可用 ${bar.remaining_percent}%（已使用 ${bar.used_percent}%）`,
        bar.reset_countdown ? bar.reset_countdown : null,
        remTimePct !== null
          ? `刻度线：本周期还剩 ${remTimePct.toFixed(1)}% 时间（色条超过刻度线代表充裕）`
          : null,
        `来源：${bar.source}`,
      ]
        .filter(Boolean)
        .join("\n")}
      className="flex h-9 items-center gap-3 text-ui"
    >
      <div className="flex w-44 shrink-0 items-center gap-2">
        <AgentDot agentId={bar.agent_id} />
        <span className="truncate text-body">{bar.label}</span>
      </div>

      {/* Remaining-quota bar with a pacing tick for the time left in this window */}
      <div className="relative h-1.5 min-w-0 flex-1">
        <div className="absolute inset-0 overflow-hidden rounded-full bg-strong">
          {!pctUnknown && (
            <div
              className="h-full rounded-full transition-all duration-500"
              style={{
                width: `${Math.max(0, Math.min(100, remVal))}%`,
                backgroundColor: AGENT_META[bar.agent_id].color,
                opacity: bar.stale ? 0.45 : 1,
              }}
            />
          )}
        </div>
        {remTimePct !== null && (
          <div
            className="pointer-events-none absolute -top-[3px] -bottom-[3px] w-[1.5px] rounded-full bg-ink"
            style={{ left: `${remTimePct}%` }}
          />
        )}
      </div>

      <div className="flex w-44 shrink-0 items-baseline justify-end gap-2 tabular-nums">
        {spentPart && <span className="truncate text-xs text-subtle">{spentPart}</span>}
        <span className="w-12 text-right font-medium text-ink">
          {pctUnknown ? "待同步" : `${Math.round(remVal)}%`}
        </span>
      </div>
    </div>
  );
}

function healthSummary(a: AgentHealth): { dot: string; label: string } {
  if (a.status === "ready") return { dot: "bg-ok-dot", label: a.version || "已就绪" };
  if (a.status === "error") return { dot: "bg-danger", label: `异常：${a.detail || "探测失败"}` };
  if (a.status === "auth_needed") return { dot: "bg-warn-dot", label: "需要登录" };
  return { dot: "bg-warn-dot", label: "未安装" };
}

export const QuotaDashboard: React.FC<QuotaDashboardProps> = ({
  snapshot,
  showHardware,
  refreshing,
  onRefresh,
}) => {
  return (
    <div className={cx(POPOVER_CLASS, "w-[660px] max-w-[calc(100vw-2rem)] p-4")}>
      <div className="mb-3 flex items-start justify-between gap-4">
        <div>
          <h3 className="text-[15px] leading-snug font-semibold text-ink">额度与资源</h3>
          <p className="mt-0.5 text-xs text-subtle">
            色条是剩余可用额度，刻度线是本周期剩余时间；色条超过刻度线说明额度充裕。
          </p>
        </div>
        <Button variant="ghost" size="sm" onClick={onRefresh} disabled={refreshing}>
          <RefreshCw className={cx("h-3 w-3", refreshing && "animate-spin")} />
          刷新
        </Button>
      </div>

      {showHardware && snapshot?.hardware && (
        <div className="mb-3">
          <HardwareCards hw={snapshot.hardware} />
        </div>
      )}

      {snapshot && snapshot.bars.length > 0 ? (
        <div className="divide-y divide-line border-y border-line">
          {snapshot.bars.map((bar) => (
            <QuotaRow key={bar.id} bar={bar} />
          ))}
        </div>
      ) : (
        <div className="rounded-xl bg-surface p-4 text-center text-xs text-subtle">
          正在采集 Antigravity / Claude Code / Codex 的配额信息…
        </div>
      )}

      {snapshot && snapshot.agents.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-micro text-subtle">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {snapshot.agents.map((a) => {
              const health = healthSummary(a);
              return (
                <span
                  key={a.agent_id}
                  className="inline-flex items-center gap-1.5"
                  title={a.detail || a.binary_path || ""}
                >
                  <span className={cx("h-1.5 w-1.5 rounded-full", health.dot)} />
                  <span className="font-medium text-muted">{AGENT_META[a.agent_id].short}</span>
                  <span className="max-w-[160px] truncate">{health.label}</span>
                </span>
              );
            })}
          </div>
          <span className="tabular-nums">更新于 {new Date(snapshot.updated_at).toLocaleTimeString()}</span>
        </div>
      )}
    </div>
  );
};
