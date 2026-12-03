import React, { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { ChevronDown, X } from "lucide-react";
import { AGENT_META, type AgentId } from "../types";

/** Shared, deliberately small set of UI primitives so every surface speaks the same visual language. */

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/** True inside the macOS desktop shell, where the traffic lights overlay the top-left corner. */
export const IS_MAC_DESKTOP =
  typeof window !== "undefined" && Boolean(window.astudioDesktop) && /Mac/i.test(navigator.userAgent);

/* ---------- Buttons ---------- */

type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";
type ButtonSize = "sm" | "md";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: "bg-ink text-canvas hover:bg-charcoal",
  secondary: "bg-strong text-ink hover:bg-line-strong",
  outline: "border border-line-strong bg-canvas text-ink hover:bg-surface",
  ghost: "text-muted hover:bg-ink/[0.06] hover:text-ink",
  danger: "border border-line-strong bg-canvas text-danger hover:bg-danger-soft",
};

const BUTTON_SIZES: Record<ButtonSize, string> = {
  sm: "h-7 gap-1 px-2.5 text-xs",
  md: "h-8 gap-1.5 px-3.5 text-ui",
};

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export const Button: React.FC<ButtonProps> = ({
  variant = "secondary",
  size = "md",
  className,
  type = "button",
  ...rest
}) => (
  <button
    type={type}
    className={cx(
      "inline-flex shrink-0 items-center justify-center rounded-lg font-medium whitespace-nowrap transition-colors disabled:opacity-40",
      BUTTON_VARIANTS[variant],
      BUTTON_SIZES[size],
      className
    )}
    {...rest}
  />
);

const ICON_BUTTON_SIZES = { xs: "h-6 w-6", sm: "h-7 w-7", md: "h-8 w-8" } as const;

interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** Required: icon-only buttons need a name for tooltips and assistive tech. */
  label: string;
  size?: keyof typeof ICON_BUTTON_SIZES;
  /** Resting state already "on" (e.g. a pinned file). */
  active?: boolean;
  /** Destructive action: turns red on hover only. */
  danger?: boolean;
}

/*
 * Variants are props rather than className overrides: without a class merger,
 * two utilities for the same property would race on stylesheet order.
 * The hover wash is translucent ink so it reads on any surface tone.
 */
export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(
  ({ label, size = "sm", active = false, danger = false, className, type = "button", ...rest }, ref) => (
    <button
      ref={ref}
      type={type}
      title={label}
      aria-label={label}
      className={cx(
        "inline-flex shrink-0 items-center justify-center rounded-md transition-colors hover:bg-ink/[0.06] disabled:opacity-40",
        active ? "text-ink" : "text-subtle",
        danger ? "hover:text-danger" : "hover:text-ink",
        ICON_BUTTON_SIZES[size],
        className
      )}
      {...rest}
    />
  )
);
IconButton.displayName = "IconButton";

/* ---------- Segmented control ---------- */

interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
}

interface SegmentedProps<T extends string> {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  className?: string;
}

export function Segmented<T extends string>({ value, options, onChange, className }: SegmentedProps<T>) {
  return (
    <div role="tablist" className={cx("inline-flex rounded-lg bg-strong/70 p-0.5", className)}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={opt.disabled}
            onClick={() => onChange(opt.value)}
            className={cx(
              "inline-flex h-7 items-center gap-1.5 rounded-md px-3.5 text-ui font-medium transition-colors disabled:opacity-50",
              active ? "bg-raised text-ink shadow-seg" : "text-muted hover:text-ink"
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- Agent identity ---------- */

export const AgentDot: React.FC<{ agentId: AgentId; hollow?: boolean; small?: boolean; className?: string }> = ({
  agentId,
  hollow = false,
  small = false,
  className,
}) => (
  <span
    aria-hidden
    className={cx("inline-block shrink-0 rounded-full", small ? "h-1.5 w-1.5" : "h-2 w-2", className)}
    style={
      hollow
        ? { boxShadow: `inset 0 0 0 1.5px ${AGENT_META[agentId].color}` }
        : { backgroundColor: AGENT_META[agentId].color }
    }
  />
);

/** A pulsing ink dot: the single "something is running" signal across the app. */
export const LiveDot: React.FC<{ className?: string }> = ({ className }) => (
  <span aria-hidden className={cx("live-dot inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-ink", className)} />
);

/* ---------- Form controls ---------- */

/** Field chrome only: callers add their own height, padding and type size. */
export const INPUT_CLASS =
  "rounded-lg border border-line-strong bg-raised text-ink placeholder:text-faint transition-colors focus:border-subtle disabled:opacity-60";

/** Native select with the system chrome stripped: keeps keyboard and platform behaviour for free. */
export const Select: React.FC<
  React.SelectHTMLAttributes<HTMLSelectElement> & { quiet?: boolean; tall?: boolean }
> = ({ className, quiet = false, tall = false, children, ...rest }) => (
  <span className={cx("relative inline-flex items-center", tall ? "h-8" : "h-7", className)}>
    <select
      className={cx(
        "h-full w-full appearance-none rounded-lg pr-6 pl-2.5 text-xs font-medium text-ink transition-colors disabled:opacity-50",
        quiet ? "bg-transparent hover:bg-ink/[0.06]" : "border border-line-strong bg-raised"
      )}
      {...rest}
    >
      {children}
    </select>
    <ChevronDown className="pointer-events-none absolute right-1.5 h-3 w-3 text-subtle" />
  </span>
);

export const Switch: React.FC<{
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}> = ({ checked, onChange, label }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    onClick={() => onChange(!checked)}
    className={cx(
      "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
      checked ? "bg-ink" : "bg-line-strong"
    )}
  >
    <span
      className={cx(
        "inline-block h-4 w-4 rounded-full bg-raised shadow-seg transition-transform",
        checked ? "translate-x-[18px]" : "translate-x-0.5"
      )}
    />
  </button>
);

/* ---------- Feedback ---------- */

export const Banner: React.FC<{
  tone?: "danger" | "neutral";
  onDismiss?: () => void;
  className?: string;
  children: React.ReactNode;
}> = ({ tone = "danger", onDismiss, className, children }) => (
  <div
    role={tone === "danger" ? "alert" : "status"}
    className={cx(
      "flex items-start justify-between gap-2 rounded-lg px-3 py-2 text-xs leading-relaxed",
      tone === "danger" ? "bg-danger-soft text-danger" : "bg-surface text-muted",
      className
    )}
  >
    <span className="min-w-0 break-words">{children}</span>
    {onDismiss && (
      <button type="button" onClick={onDismiss} aria-label="关闭提示" className="mt-0.5 shrink-0 opacity-70 hover:opacity-100">
        <X className="h-3.5 w-3.5" />
      </button>
    )}
  </div>
);

/* ---------- Overlays ---------- */

/** Close a popover on outside pointer-down or Escape. */
export function useDismiss<T extends HTMLElement>(open: boolean, onClose: () => void) {
  const ref = useRef<T>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return ref;
}

export const POPOVER_CLASS = "pop-in rounded-xl border border-line bg-canvas shadow-pop";

interface ModalProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  /** Omit to make the dialog non-dismissable (used for approvals, which need an explicit decision). */
  onClose?: () => void;
  footer?: React.ReactNode;
  headerExtra?: React.ReactNode;
  width?: string;
  bodyClassName?: string;
  children: React.ReactNode;
}

export const Modal: React.FC<ModalProps> = ({
  title,
  subtitle,
  onClose,
  footer,
  headerExtra,
  width = "max-w-2xl",
  bodyClassName = "p-5",
  children,
}) => {
  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-ink/25 p-6 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (onClose && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className={cx(
          "pop-in flex max-h-[86vh] w-full flex-col overflow-hidden rounded-2xl bg-canvas shadow-modal",
          width
        )}
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h3 className="text-[15px] leading-snug font-semibold text-ink">{title}</h3>
            {subtitle && <p className="mt-0.5 text-xs leading-relaxed text-subtle">{subtitle}</p>}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {headerExtra}
            {onClose && (
              <IconButton label="关闭" onClick={onClose} className="-mr-1.5">
                <X className="h-4 w-4" />
              </IconButton>
            )}
          </div>
        </div>
        <div className={cx("min-h-0 flex-1 overflow-y-auto", bodyClassName)}>{children}</div>
        {footer && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
};

/* ---------- Scrolling ---------- */

/**
 * Keep a scroll container pinned to the bottom while content streams in, unless
 * the reader has scrolled up. `resetKey` (e.g. the room id) re-pins unconditionally.
 *
 * The container needs one stable wrapper child: it is observed for size changes, so
 * late reflows (column count changing, images and diagrams loading) stay pinned too.
 */
export function useStickToBottom<T extends HTMLElement>(content: unknown, resetKey: unknown) {
  const ref = useRef<T>(null);
  const pinned = useRef(true);

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
  }, []);

  useLayoutEffect(() => {
    pinned.current = true;
  }, [resetKey]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [content, resetKey]);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);

  return { ref, onScroll };
}
