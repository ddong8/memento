"use client";

import { useState } from "react";
import { useI18n } from "@/lib/i18n";
import { Icon } from "@/components/aurora/Icon";
import { triggerHaptic } from "@/lib/haptics";

type TabKey = "code" | "table" | "media" | "wechat";

export function WorkbenchBlock() {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const [activeTab, setActiveTab] = useState<TabKey>("code");

  const tabs: { key: TabKey; label: string; icon: Parameters<typeof Icon>[0]["name"] }[] = [
    { key: "code", label: t.landing.workbench_tab_code, icon: "code" },
    { key: "table", label: t.landing.workbench_tab_table, icon: "grid" },
    { key: "media", label: t.landing.workbench_tab_media, icon: "paperclip" },
    { key: "wechat", label: t.landing.workbench_tab_wechat, icon: "share" },
  ];

  const fileNames: Record<TabKey, string> = {
    code: "worktree: feat/standalone-qr · packages/server/src/routes/media.ts",
    table: "eval_benchmark_results_2026.csv",
    media: "memento-promo-1080p.mp4 · report.pdf · voice_memo.m4a",
    wechat: isEn ? "shared-ai-memory-architecture.md" : "打造跨设备自进化AI第二大脑.md",
  };

  const tabMeta: Record<TabKey, string> = isEn
    ? {
        code: "Split Git Diff · Rewind · PR/CI Check",
        table: "100-Row Slicing · Two-Level Cache",
        media: "Up to 500MB · Chunked Stream + LAN P2P",
        wechat: "Public Share · Direct WeChat · Official Drafts",
      }
    : {
        code: "分栏 Git Diff · 检查点 Rewind · PR/CI 修复",
        table: "100 行窗口切片 · 两级缓存",
        media: "最大 500MB · 流式分片上传 + 局域网 P2P",
        wechat: "高质感公开分享 · 直发微信好友 · 公众号草稿箱",
      };

  const tableRows = isEn
    ? [
        { id: 1, caseName: "Cross-device hybrid memory recall", tool: "Claude Code", hit: "98.4%", status: "Passed" },
        { id: 2, caseName: "WorkBuddy ACP session resume", tool: "WorkBuddy", hit: "100.0%", status: "Passed" },
        { id: 3, caseName: "100-row windowed TSV slicing", tool: "Memento Web", hit: "99.2%", status: "Accelerated" },
        { id: 4, caseName: "Codex local skills auto-inject", tool: "Codex", hit: "97.8%", status: "Passed" },
      ]
    : [
        { id: 1, caseName: "跨设备长期记忆混合召回 + 重排", tool: "Claude Code", hit: "98.4%", status: "通过" },
        { id: 2, caseName: "WorkBuddy ACP 跨机原样续接", tool: "WorkBuddy", hit: "100.0%", status: "通过" },
        { id: 3, caseName: "大体积 TSV 窗口化切片渲染", tool: "Memento Web", hit: "99.2%", status: "已加速" },
        { id: 4, caseName: "Codex 本地技能自动灌入", tool: "Codex", hit: "97.8%", status: "通过" },
      ];

  const attachments = isEn
    ? [
        { icon: "video" as const, name: "Memento_Promo_1080p.mp4", meta: "51.7 MB · HTTP 206 Range + GPU Playback" },
        { icon: "file_text" as const, name: "Q4_Architecture_Spec.pdf", meta: "18.4 MB · Inline Preview & LaTeX Math" },
        { icon: "music" as const, name: "Design_Review_Voice.m4a", meta: "12.8 MB · Waveform Player & Lockscreen" },
        { icon: "layers" as const, name: "Dataset_Bundle_v2.zip", meta: "342 MB · Chunked Streaming Upload" },
      ]
    : [
        { icon: "video" as const, name: "Memento_Promo_1080p.mp4", meta: "51.7 MB · HTTP 206 流式播放 + GPU 加速" },
        { icon: "file_text" as const, name: "Q4_架构评审与公式推导.pdf", meta: "18.4 MB · 应用内直览与 LaTeX 数学渲染" },
        { icon: "music" as const, name: "产品评审语音纪要.m4a", meta: "12.8 MB · 音频波形播放与锁屏控制" },
        { icon: "layers" as const, name: "评测数据集压缩包_v2.zip", meta: "342 MB · 分片断点续传（最高 500MB）" },
      ];

  return (
    <section id="workbench" style={{ padding: "56px 20px", maxWidth: 1120, margin: "0 auto" }}>
      <div style={{ maxWidth: 680, marginBottom: 24 }}>
        <h2
          style={{
            margin: 0,
            fontSize: "clamp(24px, 3.2vw, 32px)",
            fontWeight: 700,
            color: "var(--aurora-fg1)",
            letterSpacing: "-0.03em",
            lineHeight: 1.18,
          }}
        >
          {t.landing.workbench_title}
        </h2>
        <p style={{ margin: "10px 0 0", fontSize: 15, color: "var(--aurora-fg3)", lineHeight: 1.55 }}>
          {t.landing.workbench_sub}
        </p>
      </div>

      {/* Segmented switcher */}
      <div
        style={{
          display: "flex",
          gap: 8,
          flexWrap: "wrap",
          marginBottom: 18,
        }}
      >
        {tabs.map((tab) => {
          const isActive = activeTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => {
                setActiveTab(tab.key);
                triggerHaptic();
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 7,
                padding: "8px 14px",
                borderRadius: 9,
                fontSize: 13.5,
                fontWeight: isActive ? 600 : 500,
                cursor: "pointer",
                transition: "background-color 160ms ease, border-color 160ms ease, color 160ms ease",
                border: isActive
                  ? "1px solid var(--aurora-accent-border, var(--aurora-accent))"
                  : "1px solid var(--aurora-border)",
                background: isActive
                  ? "var(--aurora-accent-soft)"
                  : "var(--aurora-surface-solid)",
                color: isActive
                  ? "var(--aurora-accent)"
                  : "var(--aurora-fg2)",
              }}
            >
              <Icon name={tab.icon} size={15} />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Single frosted glass showcase container */}
      <div
        className="aurora-glass-panel"
        style={{
          borderRadius: 18,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
            padding: "12px 18px",
            borderBottom: "1px solid var(--aurora-border)",
            background: "var(--aurora-surface-mute)",
            fontSize: 13,
          }}
        >
          <span
            style={{
              fontWeight: 600,
              color: "var(--aurora-fg1)",
              fontFamily: "var(--font-mono)",
              fontSize: 12.5,
              overflowWrap: "anywhere",
            }}
          >
            {fileNames[activeTab]}
          </span>
          <span style={{ fontSize: 12.5, color: "var(--aurora-fg3)" }}>
            {tabMeta[activeTab]}
          </span>
        </div>

        <div style={{ padding: 20 }}>
          {activeTab === "code" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <p style={{ margin: 0, fontSize: 14, color: "var(--aurora-fg3)", lineHeight: 1.6 }}>
                {t.landing.workbench_code_desc}
              </p>

              <div
                style={{
                  borderRadius: 12,
                  border: "1px solid var(--aurora-border)",
                  background: "var(--aurora-bg)",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: 10,
                    padding: "10px 14px",
                    borderBottom: "1px solid var(--aurora-border)",
                    background: "var(--aurora-surface-mute)",
                    fontSize: 12.5,
                  }}
                >
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: 6,
                        background: "var(--aurora-accent-soft)",
                        color: "var(--aurora-accent)",
                        fontWeight: 600,
                        fontFamily: "var(--font-mono)",
                      }}
                    >
                      worktree/feat-qr
                    </span>
                    <span style={{ color: "var(--aurora-success)", fontFamily: "var(--font-mono)", fontWeight: 600 }}>+42</span>
                    <span style={{ color: "var(--aurora-danger, #EF4444)", fontFamily: "var(--font-mono)", fontWeight: 600 }}>-8</span>
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "3px 9px",
                        borderRadius: 7,
                        background: "var(--aurora-success-soft)",
                        color: "var(--aurora-success)",
                        fontSize: 12,
                        fontWeight: 600,
                      }}
                    >
                      <Icon name="check" size={12} />
                      {isEn ? "CI Checks Passing" : "CI 校验全部通过"}
                    </span>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "3px 9px",
                        borderRadius: 7,
                        background: "var(--aurora-chip)",
                        border: "1px solid var(--aurora-border)",
                        color: "var(--aurora-fg2)",
                        fontSize: 12,
                        fontWeight: 500,
                      }}
                    >
                      <Icon name="rotate" size={12} />
                      {isEn ? "Checkpoint #3 Ready" : "检查点 #3 可一键 Rewind"}
                    </span>
                  </div>
                </div>

                <div
                  className="grid grid-cols-1 md:grid-cols-2"
                  style={{ fontFamily: "var(--font-mono)", fontSize: 12, lineHeight: 1.65 }}
                >
                  <div
                    className="border-b md:border-b-0 md:border-r"
                    style={{ padding: "12px 14px", borderColor: "var(--aurora-border)", overflowX: "auto" }}
                  >
                    <div style={{ color: "var(--aurora-fg4)", marginBottom: 6 }}>
                      {isEn ? "Before · HEAD" : "修改前 · HEAD"}
                    </div>
                    <div style={{ color: "var(--aurora-fg3)", padding: "1px 6px" }}>
                      {"const maxSize = 50 * 1024 * 1024;"}
                    </div>
                    <div
                      style={{
                        color: "var(--aurora-fg2)",
                        background: "rgba(239, 68, 68, 0.1)",
                        padding: "1px 6px",
                        borderRadius: 4,
                        marginTop: 2,
                      }}
                    >
                      {"- if (file.size > maxSize) throw 413;"}
                    </div>
                    <div
                      style={{
                        color: "var(--aurora-fg2)",
                        background: "rgba(239, 68, 68, 0.1)",
                        padding: "1px 6px",
                        borderRadius: 4,
                        marginTop: 2,
                      }}
                    >
                      {"- return uploadSingleShot(file);"}
                    </div>
                  </div>
                  <div style={{ padding: "12px 14px", overflowX: "auto" }}>
                    <div style={{ color: "var(--aurora-fg4)", marginBottom: 6 }}>
                      {isEn ? "After · Worktree" : "修改后 · Worktree"}
                    </div>
                    <div style={{ color: "var(--aurora-fg3)", padding: "1px 6px" }}>
                      {"const maxSize = 500 * 1024 * 1024;"}
                    </div>
                    <div
                      style={{
                        color: "var(--aurora-fg1)",
                        background: "rgba(16, 185, 129, 0.12)",
                        padding: "1px 6px",
                        borderRadius: 4,
                        marginTop: 2,
                      }}
                    >
                      {"+ if (file.size > DIRECT_THRESHOLD) {"}
                    </div>
                    <div
                      style={{
                        color: "var(--aurora-fg1)",
                        background: "rgba(16, 185, 129, 0.12)",
                        padding: "1px 6px",
                        borderRadius: 4,
                        marginTop: 2,
                      }}
                    >
                      {"+   return uploadChunkedStream(file, 8 * MB);"}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === "table" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <p style={{ margin: 0, fontSize: 14, color: "var(--aurora-fg3)", lineHeight: 1.6 }}>
                {t.landing.workbench_table_desc}
              </p>

              <div style={{ overflowX: "auto", overscrollBehaviorX: "contain", borderRadius: 10, border: "1px solid var(--aurora-border)" }}>
                <table className="w-full sm:min-w-[540px]" style={{ borderCollapse: "collapse", fontSize: 13, textAlign: "left" }}>
                  <thead style={{ background: "var(--aurora-surface-mute)", borderBottom: "1px solid var(--aurora-border)" }}>
                    <tr>
                      <th style={{ padding: "10px 12px", width: 44, color: "var(--aurora-fg3)", fontWeight: 600 }}>#</th>
                      <th style={{ padding: "10px 12px", color: "var(--aurora-fg1)", fontWeight: 600 }}>
                        {isEn ? "Benchmark Case" : "测试样本"}
                      </th>
                      <th style={{ padding: "10px 12px", color: "var(--aurora-fg1)", fontWeight: 600 }}>
                        {isEn ? "Agent / Runtime" : "智能体工具"}
                      </th>
                      <th style={{ padding: "10px 12px", color: "var(--aurora-fg1)", fontWeight: 600 }}>
                        {isEn ? "Recall Hit Rate" : "检索命中率"}
                      </th>
                      <th style={{ padding: "10px 12px", color: "var(--aurora-fg1)", fontWeight: 600 }}>
                        {isEn ? "Status" : "状态"}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {tableRows.map((row, idx, arr) => (
                      <tr key={row.id} style={{ borderBottom: idx < arr.length - 1 ? "1px solid var(--aurora-border)" : "none" }}>
                        <td style={{ padding: "10px 12px", color: "var(--aurora-fg4)", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>{row.id}</td>
                        <td style={{ padding: "10px 12px", color: "var(--aurora-fg1)", fontWeight: 500 }}>{row.caseName}</td>
                        <td style={{ padding: "10px 12px", color: "var(--aurora-fg3)" }}>{row.tool}</td>
                        <td style={{ padding: "10px 12px", color: "var(--aurora-success)", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{row.hit}</td>
                        <td style={{ padding: "10px 12px" }}>
                          <span style={{ fontSize: 12, padding: "2px 8px", borderRadius: 6, background: "var(--aurora-success-soft)", color: "var(--aurora-success)", fontWeight: 500 }}>
                            {row.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8, fontSize: 12.5, color: "var(--aurora-fg4)", fontVariantNumeric: "tabular-nums" }}>
                <span>{isEn ? "Rows 1 – 100 of 12,480" : "第 1 – 100 行，共 12,480 条记录"}</span>
                <span>{isEn ? "Constant memory · Zero main-thread jank" : "内存占用恒定 · 零主线程卡顿"}</span>
              </div>
            </div>
          )}

          {activeTab === "media" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <p style={{ margin: 0, fontSize: 14, color: "var(--aurora-fg3)", lineHeight: 1.6 }}>
                {t.landing.workbench_media_desc}
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2" style={{ gap: 10 }}>
                {attachments.map((item) => (
                  <div
                    key={item.name}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      padding: "13px 14px",
                      borderRadius: 12,
                      background: "var(--aurora-bg)",
                      border: "1px solid var(--aurora-border)",
                      minWidth: 0,
                    }}
                  >
                    <div
                      style={{
                        width: 36,
                        height: 36,
                        borderRadius: 9,
                        background: "var(--aurora-accent-soft)",
                        color: "var(--aurora-accent)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                      }}
                    >
                      <Icon name={item.icon} size={17} />
                    </div>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div
                        style={{
                          fontSize: 13.5,
                          fontWeight: 600,
                          color: "var(--aurora-fg1)",
                          fontFamily: "var(--font-mono)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {item.name}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--aurora-fg3)", marginTop: 2 }}>
                        {item.meta}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 8,
                  padding: "10px 14px",
                  borderRadius: 10,
                  background: "var(--aurora-surface-mute)",
                  border: "1px solid var(--aurora-border)",
                  fontSize: 12.5,
                  color: "var(--aurora-fg3)",
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--aurora-fg2)", fontWeight: 500 }}>
                  <Icon name="zap" size={14} style={{ color: "var(--aurora-accent)" }} />
                  {isEn ? "Direct LAN WebRTC P2P transfer + automatic cloud relay fallback" : "局域网 WebRTC 点对点直传 + 云端流式中继自动兜底"}
                </span>
                <span style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}>MAX 500 MB / file</span>
              </div>
            </div>
          )}

          {activeTab === "wechat" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <p style={{ margin: 0, fontSize: 14, color: "var(--aurora-fg3)", lineHeight: 1.6 }}>
                {t.landing.workbench_wechat_desc}
              </p>
              <div
                style={{
                  borderRadius: 12,
                  padding: 18,
                  background: "var(--aurora-bg)",
                  border: "1px solid var(--aurora-border)",
                  display: "flex",
                  gap: 18,
                  alignItems: "center",
                  flexWrap: "wrap",
                }}
              >
                <div
                  style={{
                    width: 144,
                    height: 86,
                    borderRadius: 10,
                    background: "var(--aurora-accent)",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                    color: "#fff",
                    fontWeight: 600,
                    fontSize: 12.5,
                    textAlign: "center",
                    padding: 10,
                    flexShrink: 0,
                  }}
                >
                  <Icon name="share" size={18} />
                  <span>{isEn ? "Share & WeChat" : "对话与文件直享"}</span>
                </div>
                <div style={{ flex: 1, minWidth: 220 }}>
                  <div style={{ fontSize: 15, fontWeight: 600, color: "var(--aurora-fg1)", marginBottom: 6 }}>
                    {isEn
                      ? "Redesigned Public Share Pages + Native WeChat File Sharing"
                      : "高质感公开分享页 + 原生直发微信好友与公众号草稿箱"}
                  </div>
                  <div style={{ fontSize: 13.5, color: "var(--aurora-fg3)", lineHeight: 1.55 }}>
                    {isEn
                      ? "Share complete conversations, code, videos, or voice notes directly to WeChat on macOS, Windows, iOS & Android — or push formatted long-form reports straight to WeChat Official Account drafts."
                      : "桌面端与手机端支持把对话链接、文档、视频与语音直接分享到微信聊天；长文研报自动转存高清配图与代码高亮，一键同步至微信公众号草稿箱。"}
                  </div>
                </div>
                <span
                  style={{
                    padding: "6px 12px",
                    borderRadius: 8,
                    background: "var(--aurora-success-soft)",
                    color: "var(--aurora-success)",
                    fontSize: 12.5,
                    fontWeight: 600,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                  }}
                >
                  <Icon name="check" size={13} />
                  <span>{isEn ? "Ready to Share" : "全端支持直发"}</span>
                </span>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
