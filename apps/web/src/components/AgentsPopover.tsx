import React, { useState } from "react";
import { RotateCcw, ShieldCheck } from "lucide-react";
import {
  AGENT_META,
  ALL_AGENTS,
  PERMISSION_LABELS,
  PERMISSION_MODES,
  type AgentId,
  type PermissionMode,
  type Room,
} from "../types";
import { AgentDot, IconButton, POPOVER_CLASS, Select, cx, useDismiss } from "./ui";

interface AgentsPopoverProps {
  room: Room;
  defaultPermissions: Record<AgentId, PermissionMode>;
  onPermissionChange: (agentId: AgentId, mode: PermissionMode) => void;
  onResetSession: (agentId: AgentId) => void;
}

/**
 * Per-agent permission tier and session reset for the active room.
 * The trigger summarises the current tiers so the safety posture stays visible while closed.
 */
export const AgentsPopover: React.FC<AgentsPopoverProps> = ({
  room,
  defaultPermissions,
  onPermissionChange,
  onResetSession,
}) => {
  const [open, setOpen] = useState(false);
  const ref = useDismiss<HTMLDivElement>(open, () => setOpen(false));

  const modeOf = (aid: AgentId): PermissionMode =>
    room.agent_permissions[aid] || defaultPermissions[aid] || "auto_review";

  const modes = ALL_AGENTS.map(modeOf);
  const uniform = modes.every((m) => m === modes[0]);
  const summary = uniform ? PERMISSION_LABELS[modes[0]].label : "各不相同";

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title="各 Agent 的权限档位与会话"
        className={cx(
          "inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-ui text-muted transition-colors hover:bg-ink/[0.06] hover:text-ink",
          open && "bg-ink/[0.06] text-ink"
        )}
      >
        <ShieldCheck className="h-4 w-4" strokeWidth={1.75} />
        <span>权限</span>
        <span className="text-subtle">{summary}</span>
      </button>

      {open && (
        <div role="dialog" aria-label="Agent 权限与会话" className={cx(POPOVER_CLASS, "absolute top-full right-0 z-30 mt-2 w-[400px] p-1.5")}>
          <ul className="divide-y divide-line">
            {ALL_AGENTS.map((aid) => {
              const mode = modeOf(aid);
              const resumed = Boolean(room.agent_sessions[aid]);
              return (
                <li key={aid} className="px-2.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <AgentDot agentId={aid} />
                    <span className="min-w-0 flex-1 truncate text-ui font-medium text-ink">
                      {AGENT_META[aid].name}
                    </span>
                    <Select
                      value={mode}
                      onChange={(e) => onPermissionChange(aid, e.target.value as PermissionMode)}
                      aria-label={`${AGENT_META[aid].name} 权限档位`}
                      className="w-[104px]"
                    >
                      {PERMISSION_MODES.map((m) => (
                        <option key={m} value={m}>
                          {PERMISSION_LABELS[m].label}
                        </option>
                      ))}
                    </Select>
                    <IconButton
                      label={`重置 ${AGENT_META[aid].name} 的上下文会话`}
                      onClick={() => onResetSession(aid)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </IconButton>
                  </div>
                  <p className="mt-1 pl-4 text-xs leading-relaxed text-subtle">
                    {PERMISSION_LABELS[mode].desc}
                    <span className="text-faint"> · {resumed ? "已续接会话" : "新会话"}</span>
                  </p>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
};
