import React, { useState } from "react";
import { Check, ChevronDown, RefreshCw } from "lucide-react";
import { AGENT_META, type AgentHealth, type AgentId, type AgentModelCatalog } from "../types";
import { Button, INPUT_CLASS, IconButton, POPOVER_CLASS, cx, useDismiss } from "./ui";

const FALLBACK_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** What Astudio asks an agent to run. `null` means "leave it to the CLI". */
export interface ModelChoice {
  model: string | null;
  effort: string | null;
}

/**
 * Work out what will actually run: the override if there is one, otherwise whatever the
 * CLI falls back to, plus the efforts that particular model accepts.
 */
export function resolveModelState(
  choice: ModelChoice,
  health: AgentHealth | undefined,
  catalog: AgentModelCatalog | undefined
) {
  const models = catalog?.models ?? [];
  const cliModel = health?.default_model || models.find((m) => m.is_default)?.id || null;
  const option = models.find((m) => m.id === (choice.model || cliModel)) ?? null;
  const agentEfforts = catalog?.efforts.length ? catalog.efforts : FALLBACK_EFFORTS;
  const efforts = option?.efforts?.length ? option.efforts : agentEfforts;
  const cliEffort = health?.default_effort || option?.default_effort || null;
  return { models, cliModel, option, efforts, cliEffort };
}

/** Efforts a given model accepts, to decide whether the current effort survives a model switch. */
function effortsFor(modelId: string | null, cliModel: string | null, catalog: AgentModelCatalog | undefined) {
  const option = catalog?.models.find((m) => m.id === (modelId || cliModel));
  if (option?.efforts?.length) return option.efforts;
  return catalog?.efforts.length ? catalog.efforts : FALLBACK_EFFORTS;
}

interface ModelPickerPanelProps {
  agentId: AgentId;
  choice: ModelChoice;
  health: AgentHealth | undefined;
  catalog: AgentModelCatalog | undefined;
  onChange: (next: ModelChoice) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  note?: React.ReactNode;
}

export const ModelPickerPanel: React.FC<ModelPickerPanelProps> = ({
  agentId,
  choice,
  health,
  catalog,
  onChange,
  onRefresh,
  refreshing = false,
  note,
}) => {
  const [custom, setCustom] = useState("");
  const { models, cliModel, efforts, cliEffort } = resolveModelState(choice, health, catalog);
  const isCustom = Boolean(choice.model) && !models.some((m) => m.id === choice.model);

  const pickModel = (model: string | null) => {
    // An effort the new model does not accept would make the CLI reject the turn
    const keepsEffort = !choice.effort || effortsFor(model, cliModel, catalog).includes(choice.effort);
    onChange({ model, effort: keepsEffort ? choice.effort : null });
  };

  const submitCustom = (e: React.FormEvent) => {
    e.preventDefault();
    const name = custom.trim();
    if (!name) return;
    pickModel(name);
    setCustom("");
  };

  const row = (key: string, selected: boolean, onPick: () => void, primary: React.ReactNode, secondary?: string) => (
    <button
      key={key}
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      onClick={onPick}
      className={cx(
        "flex min-h-8 w-full items-center gap-2 rounded-lg py-1 pr-2 pl-2 text-left text-ui transition-colors hover:bg-hover",
        selected ? "text-ink" : "text-body"
      )}
    >
      <Check className={cx("h-3.5 w-3.5 shrink-0", selected ? "text-ink" : "invisible")} strokeWidth={2.25} />
      {/* The name is what people read (and its tail, e.g. "(High)", matters); the id gives way first */}
      <span className={cx("max-w-full shrink-0 truncate", selected && "font-medium")}>{primary}</span>
      <span className="min-w-0 flex-1 truncate text-right font-mono text-micro text-faint">{secondary}</span>
    </button>
  );

  const effortChip = (value: string | null, label: string) => {
    const selected = (choice.effort ?? null) === value;
    return (
      <button
        key={value ?? "default"}
        type="button"
        role="radio"
        aria-checked={selected}
        onClick={() => onChange({ model: choice.model, effort: value })}
        className={cx(
          "h-7 rounded-lg px-2.5 text-xs transition-colors",
          selected ? "bg-ink font-medium text-canvas" : "bg-surface text-body hover:bg-hover"
        )}
      >
        {label}
      </button>
    );
  };

  return (
    <div className="p-1.5">
      <div className="flex h-7 items-center justify-between pr-0.5 pl-2">
        <span className="text-micro font-medium tracking-wider text-subtle">{AGENT_META[agentId].name} 的模型</span>
        {onRefresh && (
          <IconButton size="xs" label="重新获取可用模型" disabled={refreshing} onClick={onRefresh}>
            <RefreshCw className={cx("h-3 w-3", refreshing && "animate-spin")} />
          </IconButton>
        )}
      </div>

      <div role="menu" aria-label="模型" className="max-h-60 overflow-y-auto">
        {row("__default", !choice.model, () => pickModel(null), "跟随 CLI 默认", cliModel ?? undefined)}
        {isCustom && row("__custom", true, () => undefined, choice.model, "手动填写")}
        {models.map((m) =>
          row(m.id, choice.model === m.id, () => pickModel(m.id), m.label, m.label === m.id ? undefined : m.id)
        )}
      </div>

      {catalog?.error && (
        <p className="px-2 pt-1 text-micro leading-relaxed text-warn">
          没拿到可用模型列表（{catalog.error}），仍可在下面手动填写模型名。
        </p>
      )}

      <form onSubmit={submitCustom} className="mt-1 flex items-center gap-1.5 px-1">
        <input
          type="text"
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          placeholder="其他模型名"
          aria-label={`手动填写 ${AGENT_META[agentId].name} 的模型名`}
          className={cx(INPUT_CLASS, "h-7 min-w-0 flex-1 px-2 font-mono text-xs")}
        />
        <Button type="submit" variant="outline" size="sm" disabled={!custom.trim()}>
          使用
        </Button>
      </form>

      <div className="mt-2 border-t border-line px-2 pt-2 pb-1">
        <span className="text-micro font-medium tracking-wider text-subtle">推理强度</span>
        <div role="radiogroup" aria-label="推理强度" className="mt-1.5 flex flex-wrap gap-1">
          {effortChip(null, cliEffort ? `默认 · ${cliEffort}` : "默认")}
          {efforts.map((e) => effortChip(e, e))}
        </div>
        {note && <p className="mt-2 text-micro leading-relaxed text-faint">{note}</p>}
      </div>
    </div>
  );
};

interface ModelChipProps extends Omit<ModelPickerPanelProps, "note"> {
  note?: React.ReactNode;
}

/**
 * The model an agent is running, shown where its answers appear, and the way to change it.
 * The popover anchors to the nearest positioned ancestor so it can never leave the column.
 */
export const ModelChip: React.FC<ModelChipProps> = (props) => {
  const { agentId, choice, health, catalog } = props;
  const [open, setOpen] = useState(false);
  const ref = useDismiss<HTMLDivElement>(open, () => setOpen(false));
  const { cliModel, cliEffort } = resolveModelState(choice, health, catalog);

  const modelText = choice.model || cliModel || "默认模型";
  const effortText = choice.effort || cliEffort;

  return (
    <div ref={ref} className="flex min-w-0">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={`${AGENT_META[agentId].name} 的模型与推理强度（点击调整）\n当前：${modelText}${effortText ? ` · ${effortText}` : ""}`}
        className={cx(
          "inline-flex h-6 min-w-0 items-center gap-1 rounded-md pr-1 pl-1.5 text-xs transition-colors hover:bg-ink/[0.06] hover:text-ink",
          open ? "bg-ink/[0.06] text-ink" : "text-subtle"
        )}
      >
        <span className="truncate font-mono text-[11px]">{modelText}</span>
        {effortText && <span className="shrink-0 text-faint">· {effortText}</span>}
        <ChevronDown className="h-3 w-3 shrink-0" />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={`${AGENT_META[agentId].name} 的模型与推理强度`}
          className={cx(POPOVER_CLASS, "absolute top-full right-0 z-30 mt-1 w-[320px] max-w-full")}
        >
          <ModelPickerPanel {...props} />
        </div>
      )}
    </div>
  );
};
