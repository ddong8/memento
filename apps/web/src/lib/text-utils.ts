/**
 * 彻底过滤并剥离回复正文首尾夹带的瞬态执行进度与保活心跳提示（如后台任务启动/终止、模型思考用时等），
 * 当且仅当剥离后存在真正的回答正文时，予以干净纯化；若纯粹为等待中的单条心跳则予以保留。
 */
export function stripTransientStatusPrefix(text: string): string {
  if (!text) return "";
  let content = text;

  if (content.includes("<think>")) {
    content = content.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, "").trim();
  }

  const leadingStatusRegex =
    /^(?:(?:⚡|⏳|✅|⏹\uFE0F?|❌|🈳)\s*\[(?:后台任务|模型思考|等待用户|工具|任务在后台)[^\]]*\]|\[(?:STATUS_STILL_RUNNING|Checking|Verifying|Deploying|Building|Starting|Testing)[^\]]*\])\s*/u;

  let cleaned = content.trim();
  while (true) {
    const m = cleaned.match(leadingStatusRegex);
    if (m) {
      cleaned = cleaned.slice(m[0].length).trimStart();
    } else {
      break;
    }
  }

  if (cleaned.length > 0) {
    // 同时也剥离尾部因保护中断可能追加的纯心跳/STATUS_STILL_RUNNING
    cleaned = cleaned.replace(
      /\s*(?:\[STATUS_STILL_RUNNING:[^\]]*\]|(?:⚡|⏳|✅|⏹\uFE0F?|❌|🈳)\s*\[(?:后台任务|模型思考|等待用户|任务在后台)[^\]]*\])\s*$/u,
      "",
    );
    return cleaned.trim();
  }
  return content.trim();
}
