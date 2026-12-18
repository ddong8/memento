// Interactive `ask_question` tool dialog bridge for Memento's Antigravity ACP runner.
import {
  clip,
  formatAskQuestionAnswers,
  parseAskQuestionArgs,
  type AcpQuestionItem,
  type Json,
} from "./helpers.js";

export interface PendingAskBatch {
  toolCallId: string;
  items: AcpQuestionItem[];
  questionIds: string[];
  answers: Array<string | undefined>;
}

/**
 * Tracks interactive `ask_question` tool batches, suppresses duplicate plain-text fallback
 * lists emitted by the CLI while a question card is open, and formats completed user replies.
 */
export class AskQuestionBridge {
  private readonly openQuestions: Array<{ id: string; batch: PendingAskBatch; index: number }> = [];
  private readonly askToolCallIds = new Set<string>();
  private suppressFallback = false;

  constructor(private readonly emit: (event: Json) => void) {}

  get hasOpen(): boolean {
    return this.openQuestions.length > 0;
  }

  get shouldSuppressFallbackText(): boolean {
    return this.suppressFallback && this.openQuestions.length > 0;
  }

  clearFallbackSuppression(): void {
    this.suppressFallback = false;
  }

  handleToolUpdate(toolCallId: string, status: string, toolArgs: Json): void {
    const items = parseAskQuestionArgs(toolArgs);
    if ((status === "pending" || status === "in_progress") && items.length > 0 && !this.askToolCallIds.has(toolCallId)) {
      this.askToolCallIds.add(toolCallId);
      this.suppressFallback = true;
      const batch: PendingAskBatch = {
        toolCallId,
        items,
        questionIds: items.map((_, i) => `agy_q_${toolCallId}:${i}`),
        answers: items.map(() => undefined),
      };
      items.forEach((q, i) => {
        const qid = batch.questionIds[i]!;
        this.openQuestions.push({ id: qid, batch, index: i });
        this.emit({
          kind: "question",
          id: qid,
          tool: "ask_question",
          question: q.question,
          options: q.options,
          is_multi_select: q.isMultiSelect,
          status: "waiting",
        });
      });
    } else if (status === "completed") {
      this.suppressFallback = false;
    }
  }

  tryAnswer(qid: string | undefined, text: string): { handled: boolean; reply?: string } {
    const qIdx = this.openQuestions.findIndex((q) => (qid ? q.id === qid : true));
    if (qIdx < 0) return { handled: false };
    const [entry] = this.openQuestions.splice(qIdx, 1);
    if (!entry) return { handled: false };
    entry.batch.answers[entry.index] = text;
    this.emit({ kind: "question", id: entry.id, status: "answered", answer: clip(text, 200) });
    if (entry.batch.answers.every((a) => a !== undefined)) {
      const reply = formatAskQuestionAnswers(
        entry.batch.items,
        entry.batch.answers.map((a) => a ?? ""),
      );
      return { handled: true, reply };
    }
    return { handled: true };
  }
}
