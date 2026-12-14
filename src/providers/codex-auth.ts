import { createHash } from "node:crypto";
import { z } from "zod";

const text = z.string();
const account = z.object({ type: text.min(1), planType: text.nullish(), email: text.nullish() }).nullable();
const routing = z.object({ chatgptAccountId: z.unknown().optional() }).nullish();
export const accountSchema = z.object({ account, requiresOpenaiAuth: z.boolean(), workspaceRouting: routing });

/** A private, stable digest of the signed-in account and workspace. Null when Codex reports too little. */
export function codexAccountFingerprint(read: z.infer<typeof accountSchema>): string | null {
  const routed = read.workspaceRouting?.chatgptAccountId;
  const chatgptAccountId = typeof routed === "string" && routed !== "" ? routed : null;
  const email = read.account?.email || null;
  if (chatgptAccountId === null && email === null) return null;
  const parts = ["codex", read.account?.type ?? null, read.account?.planType ?? null, email, chatgptAccountId];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
