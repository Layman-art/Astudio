import React, { useEffect, useState } from "react";
import { ShieldAlert, ShieldQuestion } from "lucide-react";
import { AGENT_META, type ApprovalRecord } from "../types";
import { AgentDot, Banner, Button, INPUT_CLASS, Modal, cx } from "./ui";

interface ApprovalModalProps {
  pending: ApprovalRecord[];
  onDecide: (
    approvalId: string,
    decision: "approve" | "approve_session" | "deny",
    feedback: string
  ) => Promise<void>;
}

const FieldLabel: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="mb-1.5 text-xs font-medium text-muted">{children}</div>
);

/** Unified diff on the dark surface, with added / removed lines told apart by tone. */
const DiffBlock: React.FC<{ diff: string }> = ({ diff }) => (
  <pre className="max-h-56 overflow-auto rounded-xl bg-dark p-3.5 font-mono text-xs leading-relaxed text-on-dark">
    {diff.split("\n").map((line, i) => {
      const tone =
        line.startsWith("+") && !line.startsWith("+++")
          ? "text-[#a9d3b0]"
          : line.startsWith("-") && !line.startsWith("---")
          ? "text-[#eba598]"
          : line.startsWith("@@") || line.startsWith("+++") || line.startsWith("---")
          ? "text-faint"
          : "";
      return (
        <span key={i} className={cx("block min-h-[1.25em]", tone)}>
          {line}
        </span>
      );
    })}
  </pre>
);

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
    <Modal
      title={
        <span className="flex items-center gap-2">
          {isHigh ? (
            <ShieldAlert className="h-[18px] w-[18px] shrink-0 text-danger" strokeWidth={1.75} />
          ) : (
            <ShieldQuestion className="h-[18px] w-[18px] shrink-0 text-muted" strokeWidth={1.75} />
          )}
          {isHigh ? "高风险操作，需要你确认" : "需要你确认这次操作"}
        </span>
      }
      subtitle={current.reason}
      headerExtra={
        pending.length > 1 ? (
          <span className="text-xs text-subtle tabular-nums">队列中 {pending.length} 项</span>
        ) : undefined
      }
      footer={
        <>
          <Button variant="danger" disabled={submitting} onClick={() => handle("deny")} className="mr-auto">
            拒绝
          </Button>
          {!isHigh && (
            <Button variant="secondary" disabled={submitting} onClick={() => handle("approve_session")}>
              本会话放行同类操作
            </Button>
          )}
          <Button variant="primary" disabled={submitting} onClick={() => handle("approve")}>
            本次允许
          </Button>
        </>
      }
      bodyClassName="space-y-4 p-5"
    >
      {errMsg && <Banner>{errMsg}</Banner>}

      {/* Who is asking, where, and how risky */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-ui">
        <span className="inline-flex items-center gap-2 font-medium text-ink">
          <AgentDot agentId={current.agent_id} />
          {meta.name}
        </span>
        {current.room_title && <span className="text-muted">会话：{current.room_title}</span>}
        {isHigh && (
          <span className="rounded-md bg-danger-soft px-2 py-0.5 text-xs font-medium text-danger">
            高风险 · 保护红线
          </span>
        )}
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 rounded-xl bg-surface px-4 py-3 text-ui">
        <dt className="text-subtle">调用工具</dt>
        <dd className="font-mono text-ink">{current.tool_name}</dd>
        <dt className="text-subtle">{current.target_path ? "目标路径" : "工作目录"}</dt>
        <dd
          className="min-w-0 truncate font-mono text-body"
          title={current.target_path || current.cwd || ""}
        >
          {current.target_path || current.cwd || "未提供路径（请核对参数）"}
        </dd>
      </dl>

      {current.command && (
        <div>
          <FieldLabel>待执行命令</FieldLabel>
          <pre className="max-h-36 overflow-auto rounded-xl bg-dark p-3.5 font-mono text-xs leading-relaxed text-on-dark">
            {current.command}
          </pre>
        </div>
      )}

      {current.diff && (
        <div>
          <FieldLabel>文件变更预览</FieldLabel>
          <DiffBlock diff={current.diff} />
        </div>
      )}

      {!current.command && !current.diff && (
        <div>
          <FieldLabel>参数详情</FieldLabel>
          <pre className="max-h-44 overflow-auto rounded-xl bg-surface p-3.5 font-mono text-xs leading-relaxed text-body">
            {JSON.stringify(current.raw_arguments, null, 2)}
          </pre>
        </div>
      )}

      <div>
        <FieldLabel>给 Agent 的反馈（可选，拒绝时可说明修改要求）</FieldLabel>
        <input
          type="text"
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          placeholder="例如：不要改动 SeaDrive 原稿，请写入本地 outputs 目录"
          className={cx(INPUT_CLASS, "h-9 w-full px-3 text-ui")}
        />
      </div>
    </Modal>
  );
};
