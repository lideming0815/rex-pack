import { Background, type BackgroundTask, leftoverNote } from "./background.ts";
import { asRecord, str } from "./shared.ts";

/** Codex never takes a turn by itself after background work, so there is no wake to wait for. */
export class CodexBackground extends Background {
  private readonly replies = new Map<string, string>();

  constructor() {
    super(0);
  }

  /** Follow what a turn started, by the events of its own thread and of its subagents' threads. */
  track(mainThread: string | undefined, method: string, p: Record<string, unknown>): void {
    const item = asRecord(p.item);
    if (p.threadId !== mainThread) {
      const child = String(p.threadId);
      const reply = method === "item/completed" && item?.type === "agentMessage" ? str(item.text) : undefined;
      if (reply && this.holding && this.ids.includes(child)) this.replies.set(child, reply);
      if (method === "turn/completed") this.remove(child);
    } else if (item?.type === "subAgentActivity" && typeof item.agentThreadId === "string") {
      const id = item.agentThreadId;
      if (item.kind === "completed" || item.kind === "interrupted") this.remove(id);
      else this.add({ id, kind: "agent", label: str(item.agentPath) ?? id });
    } else if (item?.type === "commandExecution" && typeof item.id === "string") {
      if (method === "item/completed") this.remove(item.id);
      else this.add({ id: item.id, kind: "command", label: str(item.command) ?? item.id });
    }
  }

  /** What the main agent never saw: its subagents' later replies, and work still running. */
  appendix(left: BackgroundTask[]): { appendix?: string } {
    const late = [...this.replies].map(([id, reply]) => `Subagent ${id}, after the reply above:\n\n${reply}`);
    const text = [...late, leftoverNote(left)].filter(Boolean).join("\n\n");
    return text ? { appendix: text } : {};
  }

  override close(): void {
    super.close();
    this.replies.clear();
  }
}
