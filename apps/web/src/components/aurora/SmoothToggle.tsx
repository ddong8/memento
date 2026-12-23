"use client";

// Smooth modern iOS/Aurora style toggle switch
export function SmoothToggle({
  checked,
  onChange,
  disabled = false,
  size = "md",
  ariaLabel,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  size?: "sm" | "md";
  ariaLabel?: string;
}) {
  const isSm = size === "sm";
  const w = isSm ? 38 : 46;
  const h = isSm ? 22 : 26;
  const dot = isSm ? 16 : 20;
  const off = 3;
  const travel = w - dot - off * 2;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        if (!disabled) onChange(!checked);
      }}
      className={`memento-touch-target relative shrink-0 select-none focus-visible:outline-2 focus-visible:outline-[var(--aurora-accent)] focus-visible:outline-offset-2 ${
        disabled ? "cursor-not-allowed" : "cursor-pointer active:scale-[0.96]"
      }`}
      style={{
        width: w,
        height: h,
        borderRadius: 9999,
        background: checked
          ? "var(--aurora-accent)"
          : "var(--aurora-chip, rgba(20, 24, 36, 0.08))",
        border: checked ? "1px solid transparent" : "1px solid var(--aurora-border-strong)",
        opacity: disabled ? 0.55 : 1,
        transition:
          "background-color 200ms var(--aurora-ease-spring, cubic-bezier(0.22, 1, 0.36, 1)), border-color 200ms ease, transform 120ms ease",
      }}
    >
      <span
        style={{
          position: "absolute",
          top: (h - dot) / 2 - 1,
          left: off - 1,
          width: dot,
          height: dot,
          borderRadius: 9999,
          background: "#FFFFFF",
          boxShadow: "0 1px 3px rgba(0, 0, 0, 0.22)",
          transform: checked ? `translateX(${travel}px)` : "translateX(0)",
          transition: "transform 220ms var(--aurora-ease-spring, cubic-bezier(0.22, 1, 0.36, 1))",
        }}
      />
    </button>
  );
}
