import React, { useEffect, useState } from "react";
import { FolderOpen } from "lucide-react";
import { AGENT_META, ALL_AGENTS, type AgentHealth, type AgentId, type AstudioConfig } from "../types";
import { AgentDot, Banner, Button, INPUT_CLASS, Modal, Select, Switch, cx } from "./ui";

interface SettingsModalProps {
  open: boolean;
  config: AstudioConfig;
  dataDir: string;
  agents: AgentHealth[];
  onClose: () => void;
  onSave: (patch: Partial<AstudioConfig>) => Promise<void>;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  config,
  dataDir,
  agents,
  onClose,
  onSave,
}) => {
  const [sharedPath, setSharedPath] = useState(config.shared_library_path || "");
  const [localRoot, setLocalRoot] = useState(config.local_workspace_root);
  const [protectShared, setProtectShared] = useState(config.protect_shared_library);
  const [showHw, setShowHw] = useState(config.show_hardware_monitor);
  const [warnPct, setWarnPct] = useState(config.quota_warn_threshold);
  const [models, setModels] = useState<Record<AgentId, string>>({
    agy: config.agent_models.agy || "",
    claude: config.agent_models.claude || "",
    codex: config.agent_models.codex || "",
  });
  const [efforts, setEfforts] = useState<Record<AgentId, string>>({
    agy: config.agent_effort.agy ?? "",
    claude: config.agent_effort.claude ?? "",
    codex: config.agent_effort.codex ?? "",
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // M8: Always re-initialize draft state from latest server config when opened
  useEffect(() => {
    if (!open) return;
    setSharedPath(config.shared_library_path || "");
    setLocalRoot(config.local_workspace_root);
    setProtectShared(config.protect_shared_library);
    setShowHw(config.show_hardware_monitor);
    setWarnPct(config.quota_warn_threshold);
    setModels({
      agy: config.agent_models.agy || "",
      claude: config.agent_models.claude || "",
      codex: config.agent_models.codex || "",
    });
    setEfforts({
      agy: config.agent_effort.agy ?? "",
      claude: config.agent_effort.claude ?? "",
      codex: config.agent_effort.codex ?? "",
    });
    setError(null);
  }, [open, config]);

  if (!open) return null;

  const pickFolder = async (current: string, setter: (v: string) => void) => {
    if (window.astudioDesktop?.selectFolder) {
      const chosen = await window.astudioDesktop.selectFolder(current || undefined);
      if (chosen) setter(chosen);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      // M8: Submit only dirty fields so external config updates are never clobbered
      const patch: Partial<AstudioConfig> = {};
      const nextShared = sharedPath.trim() || null;
      if (nextShared !== config.shared_library_path) {
        patch.shared_library_path = nextShared;
      }
      const nextLocal = localRoot.trim();
      if (nextLocal && nextLocal !== config.local_workspace_root) {
        patch.local_workspace_root = nextLocal;
      }
      if (protectShared !== config.protect_shared_library) {
        patch.protect_shared_library = protectShared;
      }
      if (showHw !== config.show_hardware_monitor) {
        patch.show_hardware_monitor = showHw;
      }
      const numWarn = Math.max(50, Math.min(100, Number(warnPct) || 90));
      if (numWarn !== config.quota_warn_threshold) {
        patch.quota_warn_threshold = numWarn;
      }

      const nextModels: Record<AgentId, string | null> = {
        agy: models.agy.trim() || null,
        claude: models.claude.trim() || null,
        codex: models.codex.trim() || null,
      };
      if (JSON.stringify(nextModels) !== JSON.stringify(config.agent_models)) {
        patch.agent_models = nextModels;
      }

      const nextEfforts: Record<AgentId, string | null> = {
        agy: efforts.agy || null,
        claude: efforts.claude || null,
        codex: efforts.codex || null,
      };
      if (JSON.stringify(nextEfforts) !== JSON.stringify(config.agent_effort)) {
        patch.agent_effort = nextEfforts;
      }

      if (Object.keys(patch).length > 0) {
        await onSave(patch);
      }
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const fieldClass = cx(INPUT_CLASS, "h-8 min-w-0 flex-1 px-3 font-mono text-xs");

  return (
    <Modal
      title="设置"
      subtitle={
        <>
          配置只保存在本机 <span className="font-mono">{dataDir}</span>，不会进入 Git 仓库。
        </>
      }
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={saving} onClick={handleSave}>
            {saving ? "保存中…" : "保存"}
          </Button>
        </>
      }
      bodyClassName="space-y-6 p-5"
    >
      {error && <Banner>保存失败：{error}</Banner>}

      {/* Paths */}
      <section>
        <SectionTitle>目录</SectionTitle>
        <div className="space-y-4">
          <div>
            <FieldLabel hint="macOS FileProvider 路径或 Windows 盘符">SeaDrive AI 资料共享库</FieldLabel>
            <div className="flex gap-2">
              <input
                type="text"
                value={sharedPath}
                onChange={(e) => setSharedPath(e.target.value)}
                placeholder="/Users/.../SeaDrive.../AI资料共享库 或 S:\我的资料库\AI资料共享库"
                className={fieldClass}
              />
              {window.astudioDesktop && (
                <Button variant="outline" onClick={() => pickFolder(sharedPath, setSharedPath)}>
                  <FolderOpen className="h-3.5 w-3.5" />
                  选择
                </Button>
              )}
            </div>
          </div>

          <div>
            <FieldLabel hint="与云盘隔离，避免 SQLite / Git 锁冲突">本机实验与输出根目录</FieldLabel>
            <div className="flex gap-2">
              <input
                type="text"
                value={localRoot}
                onChange={(e) => setLocalRoot(e.target.value)}
                className={fieldClass}
              />
              {window.astudioDesktop && (
                <Button variant="outline" onClick={() => pickFolder(localRoot, setLocalRoot)}>
                  <FolderOpen className="h-3.5 w-3.5" />
                  选择
                </Button>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Safety & monitoring */}
      <section>
        <SectionTitle>保护与监控</SectionTitle>
        <div className="divide-y divide-line rounded-xl bg-surface px-4">
          <SettingRow
            title="共享库原稿写保护"
            desc="即使在完全权限模式下，写入或删除共享库原稿也强制弹出人工审批。"
          >
            <Switch checked={protectShared} onChange={setProtectShared} label="共享库原稿写保护" />
          </SettingRow>
          <SettingRow title="显示硬件监控" desc="在额度面板顶部展示 CPU / GPU / 内存 / 磁盘 / 网络实时负载。">
            <Switch checked={showHw} onChange={setShowHw} label="显示硬件监控" />
          </SettingRow>
          <SettingRow title="配额预警阈值" desc="已用额度超过该比例时，在收件人处提醒是否跳过该 Agent。">
            <span className="inline-flex items-center gap-1.5 text-ui text-muted">
              <input
                type="number"
                min={50}
                max={100}
                value={warnPct}
                onChange={(e) => setWarnPct(Number(e.target.value))}
                aria-label="配额预警阈值（百分比）"
                className={cx(INPUT_CLASS, "h-8 w-16 px-2 text-right text-ui tabular-nums")}
              />
              %
            </span>
          </SettingRow>
        </div>
      </section>

      {/* Per-agent model / effort */}
      <section>
        <SectionTitle hint="留空则沿用 CLI 默认配置">模型与推理强度</SectionTitle>
        <div className="divide-y divide-line rounded-xl bg-surface px-4">
          {ALL_AGENTS.map((aid) => {
            const meta = AGENT_META[aid];
            const health = agents.find((a) => a.agent_id === aid);
            return (
              <div key={aid} className="flex items-center gap-3 py-2.5">
                <div className="w-32 shrink-0">
                  <div className="flex items-center gap-2 text-ui font-medium text-ink">
                    <AgentDot agentId={aid} />
                    {meta.name}
                  </div>
                  <div className="truncate pl-4 text-micro text-subtle">
                    {health?.status === "ready"
                      ? health.version || "已就绪"
                      : health?.status === "error"
                      ? "探测异常"
                      : "未检测到 CLI"}
                  </div>
                </div>
                <input
                  type="text"
                  value={models[aid]}
                  onChange={(e) => setModels((m) => ({ ...m, [aid]: e.target.value }))}
                  placeholder="默认模型（可填模型名）"
                  aria-label={`${meta.name} 模型`}
                  className={cx(INPUT_CLASS, "h-8 min-w-0 flex-1 px-2.5 font-mono text-xs")}
                />
                <Select
                  value={efforts[aid]}
                  onChange={(e) => setEfforts((ef) => ({ ...ef, [aid]: e.target.value }))}
                  aria-label={`${meta.name} 推理强度`}
                  tall
                  className="w-28 shrink-0"
                >
                  <option value="">默认强度</option>
                  <option value="low">low</option>
                  <option value="medium">medium</option>
                  <option value="high">high</option>
                  <option value="xhigh">xhigh</option>
                  <option value="max">max</option>
                </Select>
              </div>
            );
          })}
        </div>
      </section>
    </Modal>
  );
};

const SectionTitle: React.FC<{ hint?: string; children: React.ReactNode }> = ({ hint, children }) => (
  <div className="mb-2 flex items-baseline gap-2">
    <h4 className="text-ui font-semibold text-ink">{children}</h4>
    {hint && <span className="text-xs text-subtle">{hint}</span>}
  </div>
);

const FieldLabel: React.FC<{ hint?: string; children: React.ReactNode }> = ({ hint, children }) => (
  <div className="mb-1.5 flex items-baseline gap-2 text-xs">
    <span className="font-medium text-body">{children}</span>
    {hint && <span className="text-subtle">{hint}</span>}
  </div>
);

const SettingRow: React.FC<{ title: string; desc: string; children: React.ReactNode }> = ({
  title,
  desc,
  children,
}) => (
  <div className="flex items-center justify-between gap-6 py-3">
    <div className="min-w-0">
      <div className="text-ui font-medium text-ink">{title}</div>
      <p className="mt-0.5 text-xs leading-relaxed text-subtle">{desc}</p>
    </div>
    <div className="shrink-0">{children}</div>
  </div>
);
