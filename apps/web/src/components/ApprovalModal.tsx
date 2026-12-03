import React, { useEffect, useState } from "react";
import { AlertTriangle, Check, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { AGENT_META, type ApprovalRecord } from "../types";

interface ApprovalModalProps {
  pending: ApprovalRecord[];
  onDecide: (
    approvalId: string,
    decision: "approve" | "approve_session" | "deny",
    feedback: string
  ) => Promise<void>;
}

export const ApprovalModal: React.FC<ApprovalModalProps> = ({ pending, onDecide }) => {
  const current = pending[0] || null;
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  // H16: Reset form feedback & error whenever switching to a different approval ID
  useEffect(() => {
    setFeedback("");
    setErrMsg(null);
  }, [current?.id]);

  if (!current) return null;

  const meta = AGENT_META[current.agent_id];
  const isHigh = current.risk_level === "high";

  const handle = async (decision: "approve" | "approve_session" | "deny") => {
    setSubmitting(true);
    setErrMsg(null);
    try {
      await onDecide(current.id, decision, feedback.trim());
    } catch (err) {
      setErrMsg(`提交失败（已自动同步最新审批队列）：${err}`);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-xs">
      <div className="w-full max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div
          className={`flex items-center justify-between border-b px-5 py-3.5 ${
            isHigh ? "border-red-200 bg-red-50/90" : "border-amber-200 bg-amber-50/80"
          }`}
        >
          <div className="flex items-center gap-2.5">
            {isHigh ? (
              <ShieldAlert className="h-5 w-5 text-red-600" />
            ) : (
              <AlertTriangle className="h-5 w-5 text-amber-600" />
            )}
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-slate-900">需要人工权限审批</h3>
                <span
                  className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${meta.badgeBg} ${meta.badgeText}`}
                >
                  {meta.name}
                </span>
                {current.room_title && (
                  <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[10.5px] font-medium text-slate-700">
                    空间：{current.room_title}
                  </span>
                )}
                {isHigh && (
                  <span className="rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                    高风险 / 保护红线
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-600">{current.reason}</p>
            </div>
          </div>
          {pending.length > 1 && (
            <span className="rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-xs font-medium text-slate-600">
              队列中 {pending.length} 项
            </span>
          )}
        </div>

        {/* Body */}
        <div className="space-y-3 p-5">
          {errMsg && (
            <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {errMsg}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 text-xs">
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-2.5">
              <div className="text-[11px] text-slate-400">调用工具</div>
              <div className="mt-0.5 font-mono font-semibold text-slate-800">
                {current.tool_name}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-2.5">
              <div className="text-[11px] text-slate-400">
                {current.target_path ? "目标路径" : "执行工作目录 (cwd)"}
              </div>
              <div
                className="mt-0.5 truncate font-mono text-slate-700"
                title={current.target_path || current.cwd || ""}
              >
                {current.target_path || current.cwd || "未提供路径（请核对参数）"}
              </div>
            </div>
          </div>

          {current.command && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-slate-500">待执行命令</div>
              <pre className="max-h-36 overflow-auto rounded-xl bg-slate-950 p-3 font-mono text-xs text-emerald-300">
                {current.command}
              </pre>
            </div>
          )}

          {current.diff && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-slate-500">文件变更预览 (Diff)</div>
              <pre className="max-h-56 overflow-auto rounded-xl border border-slate-200 bg-slate-950 p-3 font-mono text-[11.5px] text-slate-100">
                {current.diff}
              </pre>
            </div>
          )}

          {!current.command && !current.diff && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-slate-500">参数详情</div>
              <pre className="max-h-44 overflow-auto rounded-xl border border-slate-200 bg-slate-50 p-3 font-mono text-[11.5px] text-slate-700">
                {JSON.stringify(current.raw_arguments, null, 2)}
              </pre>
            </div>
          )}

          <div>
            <label className="mb-1 block text-[11px] font-medium text-slate-500">
              可选反馈（拒绝时可告知 Agent 你的修改要求）
            </label>
            <input
              type="text"
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              placeholder="例如：不要改动 SeaDrive 原稿，请写入本地 outputs 目录"
              className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs text-slate-800 focus:border-sky-400 focus:outline-none"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-slate-100 bg-slate-50 px-5 py-3">
          <button
            type="button"
            disabled={submitting}
            onClick={() => handle("deny")}
            className="inline-flex items-center gap-1.5 rounded-xl border border-red-200 bg-white px-3.5 py-2 text-xs font-semibold text-red-600 hover:bg-red-50 disabled:opacity-50"
          >
            <X className="h-3.5 w-3.5" />
            拒绝
          </button>
          {!isHigh && (
            <button
              type="button"
              disabled={submitting}
              onClick={() => handle("approve_session")}
              className="inline-flex items-center gap-1.5 rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-2 text-xs font-semibold text-sky-700 hover:bg-sky-100 disabled:opacity-50"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              本会话放行同类操作
            </button>
          )}
          <button
            type="button"
            disabled={submitting}
            onClick={() => handle("approve")}
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" />
            本次允许
          </button>
        </div>
      </div>
    </div>
  );
};
