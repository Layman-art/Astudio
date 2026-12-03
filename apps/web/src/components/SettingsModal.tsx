import React, { useEffect, useState } from "react";
import { FolderOpen, Save, Shield, X } from "lucide-react";
import { AGENT_META, type AgentHealth, type AgentId, type AstudioConfig } from "../types";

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

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-xs">
      <div className="w-full max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Astudio 本机设置（隐私与路径隔离）</h3>
            <p className="text-[11px] text-slate-500">
              本配置保存在本机 <span className="font-mono">{dataDir}</span>，绝不会提交到 Git 仓库
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[72vh] space-y-4 overflow-y-auto p-5 text-xs">
          {error && (
            <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-red-700">
              保存失败：{error}
            </div>
          )}

          {/* Shared Library */}
          <div>
            <label className="mb-1 block font-medium text-slate-700">
              SeaDrive AI 资料共享库路径（macOS FileProvider / Windows 盘符）
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={sharedPath}
                onChange={(e) => setSharedPath(e.target.value)}
                placeholder="/Users/.../SeaDrive.../AI资料共享库 或 S:\我的资料库\AI资料共享库"
                className="flex-1 rounded-xl border border-slate-200 px-3 py-2 font-mono text-xs focus:border-sky-400 focus:outline-none"
              />
              {window.astudioDesktop && (
                <button
                  type="button"
                  onClick={() => pickFolder(sharedPath, setSharedPath)}
                  className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-slate-700 hover:bg-slate-100"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  选择
                </button>
              )}
            </div>
          </div>

          {/* Local Workspace Root */}
          <div>
            <label className="mb-1 block font-medium text-slate-700">
              本机实验与输出根目录（与云盘隔离，防 SQLite/Git 锁冲突）
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={localRoot}
                onChange={(e) => setLocalRoot(e.target.value)}
                className="flex-1 rounded-xl border border-slate-200 px-3 py-2 font-mono text-xs focus:border-sky-400 focus:outline-none"
              />
              {window.astudioDesktop && (
                <button
                  type="button"
                  onClick={() => pickFolder(localRoot, setLocalRoot)}
                  className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-slate-700 hover:bg-slate-100"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  选择
                </button>
              )}
            </div>
          </div>

          {/* Switches */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-200 bg-slate-50 p-3">
              <input
                type="checkbox"
                checked={protectShared}
                onChange={(e) => setProtectShared(e.target.checked)}
                className="mt-0.5 rounded border-slate-300"
              />
              <div>
                <div className="flex items-center gap-1 font-medium text-slate-800">
                  <Shield className="h-3.5 w-3.5 text-emerald-600" />
                  SeaDrive 原稿写保护红线
                </div>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  即使在完全权限模式下，写入/删除共享库原稿也强制弹出人工审批
                </p>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-200 bg-slate-50 p-3">
              <input
                type="checkbox"
                checked={showHw}
                onChange={(e) => setShowHw(e.target.checked)}
                className="mt-0.5 rounded border-slate-300"
              />
              <div>
                <div className="font-medium text-slate-800">显示硬件监控卡片</div>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  在配额面板顶部展示 CPU / GPU / 内存 / 磁盘 / 网络实时负载
                </p>
              </div>
            </label>
          </div>

          {/* Quota threshold */}
          <div className="flex items-center justify-between rounded-xl border border-slate-200 px-3.5 py-2.5">
            <div>
              <div className="font-medium text-slate-800">配额预警阈值 (%)</div>
              <div className="text-[11px] text-slate-500">
                超过该比例时，在 @All 群发栏标黄提醒是否跳过该 Agent
              </div>
            </div>
            <input
              type="number"
              min={50}
              max={100}
              value={warnPct}
              onChange={(e) => setWarnPct(Number(e.target.value))}
              className="w-20 rounded-lg border border-slate-200 px-2.5 py-1 text-right font-mono"
            />
          </div>

          {/* Per-agent model / effort */}
          <div>
            <div className="mb-2 font-medium text-slate-700">三端模型与推理强度（留空则沿用 CLI 默认配置）</div>
            <div className="space-y-2">
              {(["agy", "claude", "codex"] as AgentId[]).map((aid) => {
                const meta = AGENT_META[aid];
                const health = agents.find((a) => a.agent_id === aid);
                return (
                  <div
                    key={aid}
                    className="grid grid-cols-12 items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/60 p-2.5"
                  >
                    <div className="col-span-3">
                      <div className="font-semibold text-slate-800">{meta.name}</div>
                      <div className="truncate text-[10.5px] text-slate-500">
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
                      className="col-span-6 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-[11.5px]"
                    />
                    <select
                      value={efforts[aid]}
                      onChange={(e) => setEfforts((ef) => ({ ...ef, [aid]: e.target.value }))}
                      className="col-span-3 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11.5px]"
                    >
                      <option value="">默认</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="xhigh">xhigh</option>
                      <option value="max">max</option>
                    </select>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-slate-100 bg-slate-50 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100"
          >
            取消
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={handleSave}
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            保存设置
          </button>
        </div>
      </div>
    </div>
  );
};
