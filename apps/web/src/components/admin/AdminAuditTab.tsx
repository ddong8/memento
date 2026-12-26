"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AUDIT_ACTION_LABELS, auditSummary } from "@/lib/audit-labels";
import { logWebDiag } from "@/lib/diag-log";
import { useI18n, fmt } from "@/lib/i18n";
import { getApiBase } from "@/lib/api-client";
import { Btn, Chip, Glass } from "@/components/aurora/primitives";
import {
  AdminLoadErrorCard,
  AdminRequestError,
  AdminRowsSkeleton,
  adminFieldInputStyle,
  fetchAdminJson,
  type AdminHeaders,
  type AuditEntry,
} from "@/components/admin/AdminSharedUi";

export function AdminAuditTab({
  headers,
  onRequireElevation,
}: {
  headers: AdminHeaders;
  onRequireElevation: () => void;
}) {
  const { t, locale } = useI18n();
  const [items, setItems] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(true);
  const [filterUser, setFilterUser] = useState("");
  const [filterAction, setFilterAction] = useState("");
  const [debouncedFilterUser, setDebouncedFilterUser] = useState("");
  const [debouncedFilterAction, setDebouncedFilterAction] = useState("");
  // Admin actions, sign-ins and remote commands only (not every document view)
  const [auditOnly, setAuditOnly] = useState(true);
  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);
  const LIMIT = 50;
  const dateFmt = locale === "zh-CN" ? "zh-CN" : "en-US";

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedFilterUser(filterUser);
      setDebouncedFilterAction(filterAction);
    }, 250);
    return () => clearTimeout(timer);
  }, [filterUser, filterAction]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      reqSeqRef.current += 1;
    };
  }, []);

  const load = useCallback(
    (append: boolean, off: number) => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      const seq = ++reqSeqRef.current;
      const params = new URLSearchParams({ limit: String(LIMIT), offset: String(off) });
      if (debouncedFilterUser) params.set("user_id", debouncedFilterUser);
      if (debouncedFilterAction) params.set("action", debouncedFilterAction);
      if (auditOnly) params.set("audit_only", "true");
      fetchAdminJson<{ items?: AuditEntry[] }>(`${getApiBase()}/api/admin/audit-log?${params}`, {
        headers,
        signal: ctrl.signal,
      })
        .then((d) => {
          if (ctrl.signal.aborted || seq !== reqSeqRef.current) return;
          const rows = Array.isArray(d?.items) ? d.items : [];
          setLoadError(null);
          setItems((prev) => (append ? [...prev, ...rows] : rows));
          setOffset(off);
          setHasMore(rows.length === LIMIT);
        })
        .catch((err: unknown) => {
          if (ctrl.signal.aborted || seq !== reqSeqRef.current) return;
          if (err instanceof AdminRequestError && err.requiresElevation) {
            onRequireElevation();
            return;
          }
          setLoadError(err instanceof Error ? err.message : String(err));
          logWebDiag("admin.audit_log_load_failed", err, { offset: off });
        })
        .finally(() => {
          if (!ctrl.signal.aborted && seq === reqSeqRef.current) {
            setLoading(false);
          }
        });
    },
    [headers, debouncedFilterUser, debouncedFilterAction, auditOnly, onRequireElevation],
  );

  useEffect(() => {
    load(false, 0);
    return () => {
      abortRef.current?.abort();
    };
  }, [load]);

  return (
    <>
      <p style={{ fontSize: 13, color: "var(--aurora-fg3)", marginBottom: 14 }}>{t.admin.auditSubtitle}</p>

      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
        <input
          type="text"
          placeholder={t.admin.auditFilterUser}
          value={filterUser}
          onChange={(e) => setFilterUser(e.target.value)}
          style={adminFieldInputStyle(220)}
        />
        <input
          type="text"
          placeholder={t.admin.auditFilterAction}
          value={filterAction}
          onChange={(e) => setFilterAction(e.target.value)}
          style={adminFieldInputStyle(140)}
        />
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--aurora-fg2)", cursor: "pointer" }}>
          <input type="checkbox" checked={auditOnly} onChange={(e) => setAuditOnly(e.target.checked)} />
          {t.admin.auditOnlyFilter}
        </label>
      </div>

      <Glass padding={6} radius={20}>
        {loading && items.length === 0 && <AdminRowsSkeleton count={5} />}
        {!loading && loadError && items.length === 0 && (
          <AdminLoadErrorCard message={loadError} onRetry={() => load(false, 0)} />
        )}
        {!loading && !loadError && items.length === 0 && (
          <div style={{ textAlign: "center", color: "var(--aurora-fg4)", fontSize: 13, padding: 24 }}>
            {t.admin.auditEmpty}
          </div>
        )}
        {items.map((row, i) => (
          <div
            key={row.id}
            className="grid grid-cols-1 md:grid-cols-[1fr_1.2fr_1.2fr_2fr_1fr] gap-1.5 md:gap-2 items-start md:items-center"
            style={{
              padding: "10px 14px",
              borderTop: i === 0 ? "none" : "1px solid var(--aurora-border)",
              fontSize: 12,
            }}
          >
            <span style={{ color: "var(--aurora-fg4)" }}>{new Date(row.created_at).toLocaleString(dateFmt)}</span>
            <span style={{ color: "var(--aurora-fg2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {(row.metadata?.actor_email as string) || (row.user_id ? row.user_id.slice(0, 8) + "…" : "—")}
            </span>
            <span>
              <Chip>{AUDIT_ACTION_LABELS[row.action] || row.action}</Chip>
            </span>
            <span style={{ color: "var(--aurora-fg3)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {auditSummary(row.metadata) ||
                (row.document_id ? fmt(t.admin.auditDocPrefix, { id: row.document_id.slice(0, 8) }) : "—")}
            </span>
            <span style={{ color: "var(--aurora-fg4)", fontFamily: "var(--font-mono)" }}>{row.ip_address || "—"}</span>
          </div>
        ))}
        {hasMore && items.length >= LIMIT && (
          <div style={{ textAlign: "center", padding: 12, borderTop: "1px solid var(--aurora-border)" }}>
            <Btn variant="ghost" size="sm" onClick={() => load(true, offset + LIMIT)}>
              {t.admin.auditLoadMore}
            </Btn>
          </div>
        )}
      </Glass>
    </>
  );
}
