"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type SystemSettingItem, type SystemSettingsPatch } from "@/lib/api-client";
import { useI18n, fmt } from "@/lib/i18n";
import { isCollectorExchangeForbiddenError } from "@/lib/media-ticket";
import { Icon } from "@/components/aurora/Icon";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";
import { confirmDialog } from "@/components/ui/ConfirmDialog";
import {
  AdminRowsSkeleton,
  adminCodeStyle,
  adminFieldInputStyle,
  type AdminFlash,
} from "@/components/admin/AdminSharedUi";

const SETTING_UNITS: Record<string, string> = {
  max_attachment_mb: "MB",
  media_cache_max_mb: "MB",
  plan_step_timeout_s: "s",
  task_retention_days: "d",
  doc_versions_retention_days: "d",
  metrics_retention_days: "d",
};

export function AdminSystemSettingsTab({
  flash,
  onRequireElevation,
}: {
  flash: AdminFlash;
  onRequireElevation: () => void;
}) {
  const { t, locale } = useI18n();
  const [items, setItems] = useState<SystemSettingItem[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string | boolean>>({});
  const [loading, setLoading] = useState(true);
  const [unsupported, setUnsupported] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resettingKey, setResettingKey] = useState<string | null>(null);
  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";

  const hydrateItems = useCallback((nextItems: SystemSettingItem[]) => {
    setItems(nextItems);
    const nextDrafts: Record<string, string | boolean> = {};
    for (const item of nextItems) {
      nextDrafts[item.key] = item.type === "boolean" ? Boolean(item.value) : String(item.value);
    }
    setDrafts(nextDrafts);
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    setUnsupported(false);
    try {
      const res = await api.getSystemSettings();
      if (!res.supported) {
        setUnsupported(true);
        setItems([]);
        setDrafts({});
        return;
      }
      hydrateItems(res.data.items);
    } catch (e) {
      if (isCollectorExchangeForbiddenError(e)) {
        onRequireElevation();
        return;
      }
      flash("err", fmt(t.admin.settingsLoadError, { msg: e instanceof Error ? e.message : String(e) }));
    } finally {
      setLoading(false);
    }
  }, [flash, hydrateItems, onRequireElevation, t.admin.settingsLoadError]);

  useEffect(() => {
    let cancelled = false;
    api
      .getSystemSettings()
      .then((res) => {
        if (cancelled) return;
        if (!res.supported) {
          setUnsupported(true);
          setItems([]);
          setDrafts({});
          return;
        }
        setUnsupported(false);
        hydrateItems(res.data.items);
      })
      .catch((e) => {
        if (cancelled) return;
        if (isCollectorExchangeForbiddenError(e)) {
          onRequireElevation();
          return;
        }
        flash("err", fmt(t.admin.settingsLoadError, { msg: e instanceof Error ? e.message : String(e) }));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [flash, hydrateItems, onRequireElevation, t.admin.settingsLoadError]);

  const settingMeta = useCallback(
    (key: string): { label: string; desc: string; unit?: string } => {
      const adminStrings = t.admin as Record<string, string>;
      const label = adminStrings[`setting_${key}_label`] || key.replace(/_/g, " ");
      const desc = adminStrings[`setting_${key}_desc`] || "";
      return { label, desc, unit: SETTING_UNITS[key] };
    },
    [t.admin],
  );

  const validateItem = useCallback(
    (
      item: SystemSettingItem,
      raw: string | boolean | undefined,
    ): { valid: true; parsed: number | boolean } | { valid: false; error: string } => {
      if (item.type === "boolean") {
        return { valid: true, parsed: Boolean(raw) };
      }
      const str = typeof raw === "string" ? raw.trim() : String(raw ?? "");
      if (!str) {
        return { valid: false, error: t.admin.settingsInvalidNumber };
      }
      const num = Number(str);
      if (!Number.isFinite(num)) {
        return { valid: false, error: t.admin.settingsInvalidNumber };
      }
      if (typeof item.min === "number" && num < item.min) {
        return { valid: false, error: fmt(t.admin.settingsOutOfRange, { min: item.min, max: item.max ?? "∞" }) };
      }
      if (typeof item.max === "number" && num > item.max) {
        return { valid: false, error: fmt(t.admin.settingsOutOfRange, { min: item.min ?? "-∞", max: item.max }) };
      }
      return { valid: true, parsed: num };
    },
    [t.admin.settingsInvalidNumber, t.admin.settingsOutOfRange],
  );

  const { dirtyPatch, validationErrors, overrideKeys } = useMemo(() => {
    const patch: SystemSettingsPatch = {};
    const errors: Record<string, string> = {};
    const overrides: string[] = [];
    for (const item of items) {
      if (item.source === "override") overrides.push(item.key);
      const res = validateItem(item, drafts[item.key]);
      if (!res.valid) {
        errors[item.key] = res.error;
      } else if (res.parsed !== item.value) {
        patch[item.key] = res.parsed;
      }
    }
    return { dirtyPatch: patch, validationErrors: errors, overrideKeys: overrides };
  }, [items, drafts, validateItem]);

  const dirtyCount = Object.keys(dirtyPatch).length;
  const hasErrors = Object.keys(validationErrors).length > 0;

  const handleSave = async () => {
    if (dirtyCount === 0 || hasErrors) return;
    setSaving(true);
    try {
      const res = await api.updateSystemSettings(dirtyPatch);
      hydrateItems(res.items);
      flash("ok", fmt(t.admin.settingsSaveSuccess, { count: res.updated?.length ?? dirtyCount }));
    } catch (e) {
      flash("err", e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleResetOne = async (item: SystemSettingItem) => {
    setResettingKey(item.key);
    try {
      const res = await api.updateSystemSettings({ [item.key]: null });
      hydrateItems(res.items);
      flash("ok", fmt(t.admin.settingsResetSuccess, { key: settingMeta(item.key).label }));
    } catch (e) {
      flash("err", e instanceof Error ? e.message : String(e));
    } finally {
      setResettingKey(null);
    }
  };

  const handleResetAll = async () => {
    if (overrideKeys.length === 0) return;
    const ok = await confirmDialog({
      title: t.admin.settingsResetAll,
      message: t.admin.settingsResetAllConfirm,
      tone: "danger",
    });
    if (!ok) return;
    setSaving(true);
    try {
      const patch: SystemSettingsPatch = {};
      for (const k of overrideKeys) patch[k] = null;
      const res = await api.updateSystemSettings(patch);
      hydrateItems(res.items);
      flash("ok", t.admin.settingsResetAllSuccess);
    } catch (e) {
      flash("err", e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const formatDefault = (item: SystemSettingItem) => {
    if (item.type === "boolean") {
      return item.default_value ? t.admin.settingsEnabled : t.admin.settingsDisabled;
    }
    const unit = SETTING_UNITS[item.key];
    return unit ? `${item.default_value} ${unit}` : String(item.default_value);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Header action bar */}
      <Glass padding={16} radius={20}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ minWidth: 0, flex: "1 1 240px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 15, fontWeight: 600, color: "var(--aurora-fg1)" }}>{t.admin.settingsTitle}</span>
              {dirtyCount > 0 && <Chip tone="accent">{fmt(t.admin.settingsUnsavedCount, { count: dirtyCount })}</Chip>}
            </div>
            <div style={{ fontSize: 12, color: "var(--aurora-fg4)", marginTop: 4, lineHeight: 1.5 }}>
              {t.admin.settingsSubtitle}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <Btn variant="glass" size="sm" icon="refresh" onClick={() => void reload()} disabled={loading || saving}>
              {t.admin.settingsRefresh}
            </Btn>
            {!unsupported && overrideKeys.length > 0 && (
              <Btn variant="ghost" size="sm" icon="rotate" onClick={() => void handleResetAll()} disabled={saving}>
                {t.admin.settingsResetAll}
              </Btn>
            )}
            {!unsupported && (
              <Btn
                size="sm"
                icon="check"
                onClick={() => void handleSave()}
                disabled={saving || dirtyCount === 0 || hasErrors}
              >
                {saving ? t.admin.settingsSaving : t.admin.settingsSave}
              </Btn>
            )}
          </div>
        </div>
      </Glass>

      {/* Unavailable / 404 friendly state */}
      {!loading && unsupported ? (
        <Glass padding={24} radius={20}>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", gap: 10, padding: "12px 0" }}>
            <div
              style={{
                width: 40,
                height: 40,
                borderRadius: 12,
                background: "var(--aurora-chip)",
                border: "1px solid var(--aurora-border)",
                color: "var(--aurora-fg3)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="settings" size={18} />
            </div>
            <div style={{ fontSize: 14, fontWeight: 600, color: "var(--aurora-fg1)" }}>
              {t.admin.settingsUnavailableTitle}
            </div>
            <div style={{ fontSize: 12.5, color: "var(--aurora-fg4)", maxWidth: 480, lineHeight: 1.55 }}>
              {t.admin.settingsUnavailableDesc}
            </div>
            <Btn variant="glass" size="sm" icon="refresh" onClick={() => void reload()}>
              {t.admin.settingsRefresh}
            </Btn>
          </div>
        </Glass>
      ) : (
        <Glass padding={6} radius={20}>
          {loading && items.length === 0 && <AdminRowsSkeleton count={6} />}
          {items.map((item, idx) => {
            const meta = settingMeta(item.key);
            const rawVal = drafts[item.key];
            const errMsg = validationErrors[item.key];
            const isDirty = item.key in dirtyPatch;
            const isResetting = resettingKey === item.key;

            return (
              <div
                key={item.key}
                data-testid={`system-setting-${item.key}`}
                style={{
                  padding: "14px 16px",
                  borderTop: idx === 0 ? "none" : "1px solid var(--aurora-border)",
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 14,
                  flexWrap: "wrap",
                }}
              >
                {/* Left metadata */}
                <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 14, fontWeight: 500, color: "var(--aurora-fg1)" }}>{meta.label}</span>
                    <code style={adminCodeStyle}>{item.key}</code>
                    <Chip tone={item.source === "override" ? "accent" : "neutral"}>
                      {item.source === "override" ? t.admin.settingsOverrideTag : t.admin.settingsDefaultTag}
                    </Chip>
                  </div>
                  {meta.desc && (
                    <div style={{ fontSize: 12, color: "var(--aurora-fg3)", marginTop: 4, lineHeight: 1.5 }}>
                      {meta.desc}
                    </div>
                  )}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      flexWrap: "wrap",
                      marginTop: 6,
                      fontSize: 11,
                      color: "var(--aurora-fg4)",
                    }}
                  >
                    <span>{fmt(t.admin.settingsDefaultValue, { value: formatDefault(item) })}</span>
                    {item.type === "number" && (typeof item.min === "number" || typeof item.max === "number") && (
                      <span>{fmt(t.admin.settingsRangeHint, { min: item.min ?? "-∞", max: item.max ?? "∞" })}</span>
                    )}
                    {item.updated_at && (
                      <span>{fmt(t.admin.settingsUpdatedAt, { time: new Date(item.updated_at).toLocaleString(dateFmt) })}</span>
                    )}
                  </div>
                </div>

                {/* Right control + reset */}
                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 6, flexShrink: 0, maxWidth: "100%" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    {item.type === "boolean" ? (
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <span
                          style={{
                            fontSize: 12,
                            color: Boolean(rawVal) ? "var(--aurora-fg1)" : "var(--aurora-fg4)",
                            fontWeight: 500,
                          }}
                        >
                          {Boolean(rawVal) ? t.admin.settingsEnabled : t.admin.settingsDisabled}
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={Boolean(rawVal)}
                          aria-label={meta.label}
                          disabled={saving || isResetting}
                          onClick={() =>
                            setDrafts((prev) => ({
                              ...prev,
                              [item.key]: !Boolean(prev[item.key]),
                            }))
                          }
                          style={{
                            position: "relative",
                            width: 42,
                            height: 24,
                            borderRadius: 9999,
                            border: Boolean(rawVal) ? "1px solid transparent" : "1px solid var(--aurora-border-strong)",
                            background: Boolean(rawVal) ? "var(--aurora-send-bg)" : "var(--aurora-chip)",
                            cursor: saving || isResetting ? "not-allowed" : "pointer",
                            padding: 2,
                            transition: "background-color 150ms ease",
                          }}
                        >
                          <span
                            style={{
                              display: "block",
                              width: 18,
                              height: 18,
                              borderRadius: 9999,
                              background: Boolean(rawVal) ? "var(--aurora-send-fg)" : "var(--aurora-surface-solid)",
                              boxShadow: "0 1px 2px rgba(0,0,0,0.2)",
                              transform: Boolean(rawVal) ? "translateX(18px)" : "translateX(0px)",
                              transition: "transform 150ms ease",
                            }}
                          />
                        </button>
                      </div>
                    ) : (
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <input
                          type="number"
                          inputMode="decimal"
                          aria-label={meta.label}
                          min={item.min}
                          max={item.max}
                          step={Number.isInteger(item.default_value) ? 1 : "any"}
                          value={typeof rawVal === "string" ? rawVal : String(rawVal ?? "")}
                          disabled={saving || isResetting}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [item.key]: e.target.value,
                            }))
                          }
                          style={{
                            ...adminFieldInputStyle(112),
                            textAlign: "right",
                            fontVariantNumeric: "tabular-nums",
                            borderColor: errMsg
                              ? "var(--aurora-danger)"
                              : isDirty
                                ? "var(--aurora-accent)"
                                : "var(--aurora-border)",
                          }}
                        />
                        {meta.unit && <span style={{ fontSize: 12, color: "var(--aurora-fg3)", minWidth: 22 }}>{meta.unit}</span>}
                      </div>
                    )}

                    {item.source === "override" && (
                      <Btn
                        variant="ghost"
                        size="sm"
                        icon="rotate"
                        disabled={saving || isResetting}
                        onClick={() => void handleResetOne(item)}
                      >
                        {t.admin.settingsResetItem}
                      </Btn>
                    )}
                  </div>

                  {errMsg && <div style={{ fontSize: 11, color: "var(--aurora-danger)", textAlign: "right" }}>{errMsg}</div>}
                </div>
              </div>
            );
          })}
        </Glass>
      )}
    </div>
  );
}
