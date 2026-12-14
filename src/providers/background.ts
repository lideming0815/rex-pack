import type { SessionHooks } from "../protocol/session.ts";

// A turn is over only when the work it left running is over too. Subagents always end, so they are waited
// for without a limit. A command may never end (a dev server), so a finished turn waits only this long.
const COMMAND_WAIT_MS = 10 * 60_000;

export interface BackgroundTask {
  id: string;
  kind: "agent" | "command";
  label: string;
}

export class Background {
  private tasks = new Map<string, BackgroundTask>();
  private readonly abandoned = new Set<string>(); // left behind by an earlier turn: they never hold a later one
  private finish: ((left: BackgroundTask[]) => void) | undefined;
  private timer: NodeJS.Timeout | undefined;
  private used = false;
  private readonly wakeMs: number;
  private readonly commandWaitMs: number;

  /** `wakeMs`: how long the main agent may take to pick up again after its last background task ends. */
  constructor(wakeMs: number, commandWaitMs = COMMAND_WAIT_MS) {
    this.wakeMs = wakeMs;
    this.commandWaitMs = commandWaitMs;
  }

  get holding(): boolean {
    return this.finish !== undefined;
  }
  get detail(): string {
    return `the main turn ended; waiting for background work: ${labels([...this.tasks.values()])}`;
  }
  get ids(): string[] {
    return [...this.tasks.keys()];
  }

  set(tasks: BackgroundTask[]): void {
    this.tasks = new Map(tasks.filter((task) => !this.abandoned.has(task.id)).map((task) => [task.id, task]));
    this.used ||= this.tasks.size > 0;
    this.arm();
  }
  add(task: BackgroundTask): void {
    this.set([...this.tasks.values(), task]);
  }
  remove(id: string): void {
    if (this.tasks.has(id)) this.set([...this.tasks.values()].filter((task) => task.id !== id));
  }

  /** The main turn ended. False when it left nothing to wait for; else `finish` runs once the work is over. */
  hold(hooks: Pick<SessionHooks, "emit">, nativeTurnId: string, finish: (left: BackgroundTask[]) => void): boolean {
    if (this.tasks.size === 0 && !(this.used && this.wakeMs > 0)) return false;
    const waitingFor = labels([...this.tasks.values()]);
    if (this.tasks.size > 0) hooks.emit({ type: "turn.background", nativeTurnId, waitingFor });
    this.finish = finish;
    this.arm();
    return true;
  }
  /** The main agent works again, so its held end no longer stands. */
  resumed(): void {
    this.finish = undefined;
    clearTimeout(this.timer);
  }
  close(): void {
    this.resumed();
    for (const id of this.tasks.keys()) this.abandoned.add(id);
    this.tasks.clear();
    this.used = false;
  }

  private arm(): void {
    clearTimeout(this.timer);
    const { finish } = this;
    const left = [...this.tasks.values()];
    if (!finish || left.some((task) => task.kind === "agent")) return;
    const fire = () => {
      this.resumed();
      finish(left);
    };
    this.timer = setTimeout(fire, left.length > 0 ? this.commandWaitMs : this.wakeMs);
  }
}

const labels = (tasks: BackgroundTask[]) =>
  tasks.map(({ label }) => (label.length > 120 ? `${label.slice(0, 117)}...` : label)).join("; ") || "none left";

export const leftoverNote = (left: BackgroundTask[]): string | undefined =>
  left.length > 0 ? `rex-pack: still running in the background when this turn was closed: ${labels(left)}` : undefined;
