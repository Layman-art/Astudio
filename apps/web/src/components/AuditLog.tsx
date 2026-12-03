import React from "react";
import { AGENT_META, APPROVAL_STATUS_LABELS, type ApprovalRecord } from "../types";
import { AgentDot, Modal, cx } from "./ui";

interface AuditLogProps {
  open: boolean;
  history: ApprovalRecord[];
  onClose: () => void;
}

function statusTone(status: ApprovalRecord["status"]): string {
  if (status === "pending") return "text-warn";
  if (status.includes("approved") || status === "auto_allowed") return "text-ok";
  return "text-danger";
}

/** Approval and safety audit trail. A log rather than a mode, so it lives in a dialog off the sidebar. */
export const AuditLog: React.FC<AuditLogProps> = ({ open, history, onClose }) => {
  if (!open) return null;

  return (
    <Modal
      title="审批记录"
      subtitle="Agent 请求写入文件或执行命令时，每一次拦截与放行都会在这里留痕。"
      onClose={onClose}
      bodyClassName="px-5 py-1"
    >
      {history.length === 0 ? (
        <div className="py-14 text-center text-ui text-subtle">暂无审批记录</div>
      ) : (
        <ul className="divide-y divide-line">
          {history.map((ap) => (
            <li key={ap.id} className="flex items-start justify-between gap-6 py-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                    <AgentDot agentId={ap.agent_id} />
                    {AGENT_META[ap.agent_id].name}
                  </span>
                  {ap.room_title && <span className="text-subtle">{ap.room_title}</span>}
                </div>
                <div className="mt-1 font-mono text-xs leading-relaxed break-words text-ink">{ap.summary}</div>
                {ap.reason && <p className="mt-0.5 text-xs leading-relaxed text-subtle">{ap.reason}</p>}
              </div>
              <div className="shrink-0 text-right text-xs">
                <div className={cx("font-medium", statusTone(ap.status))}>
                  {APPROVAL_STATUS_LABELS[ap.status] ?? ap.status}
                </div>
                <time dateTime={ap.created_at} className="mt-0.5 block text-micro text-faint tabular-nums">
                  {new Date(ap.created_at).toLocaleString(undefined, {
                    month: "numeric",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </time>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
};
