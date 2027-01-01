"use client";

import { memo } from "react";
import { Icon } from "@/components/aurora/Icon";

export interface SuggestedDeviceItem {
  reason: string;
  device: {
    device_id: string;
    name: string;
  };
}

export const SuggestedDevicePill = memo(function SuggestedDevicePill({
  suggestedDevice,
  configLocked,
  isZh,
  onSwitch,
}: {
  suggestedDevice: SuggestedDeviceItem | null;
  configLocked: boolean;
  isZh: boolean;
  onSwitch: (deviceId: string) => void;
}) {
  if (!suggestedDevice || configLocked) return null;
  return (
    <div
      style={{
        margin: "0 0 8px 0",
        padding: "6px 12px",
        borderRadius: 9,
        background: "var(--aurora-accent-soft)",
        border: "1px solid var(--aurora-accent-border)",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        fontSize: 12,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
        <Icon name="sparkles" size={13} style={{ color: "var(--aurora-accent)" }} />
        <span style={{ color: "var(--aurora-fg2)" }}>
          {suggestedDevice.reason}，{isZh ? "建议切换目标设备至：" : "recommended target device:"}
        </span>
        <strong style={{ color: "var(--aurora-fg1)" }}>{suggestedDevice.device.name}</strong>
      </div>
      <button
        type="button"
        onClick={() => onSwitch(suggestedDevice.device.device_id)}
        className="bg-[var(--aurora-send-bg)] text-[var(--aurora-send-fg)] hover:bg-[var(--aurora-send-bg-hover)] transition-colors"
        style={{
          padding: "2px 9px",
          borderRadius: 6,
          fontSize: 11.5,
          fontWeight: 600,
          border: "none",
          cursor: "pointer",
          flexShrink: 0,
        }}
      >
        {isZh ? "一键切换" : "Switch"}
      </button>
    </div>
  );
});
