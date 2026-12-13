// ACP form elicitations: show the form's fields as questions and turn the answers back into form content.
import { z } from "zod";
import type { RequestDraft } from "../protocol/session.ts";

const text = z.string();
const choices = z.array(z.object({ const: text, title: text }));
const field = z.union([
  z.object({ type: z.literal("string"), title: text, oneOf: choices.optional() }),
  z.object({ type: z.literal("array"), title: text, items: z.object({ anyOf: choices }) }),
]);
const requestedSchema = z.object({ properties: z.record(text, field) });
export const formSchema = z.object({ sessionId: text, toolCallId: text, mode: z.literal("form"), requestedSchema });
type Form = z.infer<typeof formSchema>;
type Content = Record<string, string | string[]>;

/** PROTOCOL: agy 1.5.30 follows each question `ID` with a free-text field `ID_other`, for an answer not listed. */
export function formQuestions({ requestedSchema: { properties } }: Form) {
  const entries = Object.entries(properties).filter(
    ([id]) => !(id.endsWith("_other") && Object.hasOwn(properties, id.slice(0, -"_other".length))),
  );
  const fields = entries.map(([id, f]) => ({ id, f, options: f.type === "array" ? f.items.anyOf : (f.oneOf ?? []) }));
  const questions: NonNullable<RequestDraft["questions"]> = fields.map(({ id, f, options }) => {
    const listed = options.length ? { options: options.map(({ title }) => title) } : {};
    return { id, text: f.title, secret: false, ...listed };
  });
  const content = (answers: Record<string, string>): Content => {
    const filled = fields.flatMap(({ id, f, options }): Array<[string, string | string[]]> => {
      const answer = answers[id];
      if (answer === undefined) return [];
      if (!options.length) return [[id, answer]];
      const pick = (title: string) => options.find((option) => option.title === title.trim())?.const;
      const whole = pick(answer);
      const parts = whole !== undefined || f.type === "string" ? [whole] : answer.split(",").map(pick);
      const values = parts.filter((value) => value !== undefined);
      if (values.length !== parts.length) return [[`${id}_other`, answer]];
      return [[id, f.type === "array" ? values : values.join()]];
    });
    return Object.fromEntries(filled);
  };
  return { questions, content };
}
