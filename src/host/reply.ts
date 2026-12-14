import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionEvent } from "../protocol/session.ts";
import type { ActiveTurn } from "./retry.ts";
import { turnInputPath } from "./state.ts";

type Said = Extract<SessionEvent, { type: "message" | "turn.background" | "turn.continued" }>;
const markerPath = (hostDir: string, turn: number) => join(dirname(turnInputPath(hostDir, turn)), "background");

interface Host {
  readonly spec: { hostDir: string };
  notice(text: string): void;
}

/** Keep the turn's reply: what the main agent said last, since it last began to work. Returns what to log. */
export function hear(turn: Pick<ActiveTurn, "turn" | "reply">, event: Said, host: Host) {
  if (event.type === "turn.continued") delete turn.reply;
  if (event.type === "turn.background") {
    writeFileSync(markerPath(host.spec.hostDir, turn.turn), event.waitingFor, { mode: 0o600 });
    host.notice(`Waiting for background work: ${event.waitingFor}`);
  }
  if (event.type !== "message") return null;
  const { fromSubagent, ...said } = event;
  if (!fromSubagent && said.text.trim()) turn.reply = said.text;
  return said;
}

/** The background work a turn waited for at some point; its agent may have had more to say when the host died. */
export function waitedFor(hostDir: string, turn: number): string | null {
  const marker = markerPath(hostDir, turn);
  return existsSync(marker) ? readFileSync(marker, "utf8") : null;
}
