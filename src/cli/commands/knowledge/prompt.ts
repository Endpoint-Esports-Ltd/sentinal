/**
 * The `knowledge assign` prompt: a numbered list read from stdin. A number
 * picks a listed choice; any other non-empty answer is taken verbatim (the
 * server decides whether that namespace is writable); empty or an
 * out-of-range number cancels.
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export type Ask = (
  question: string,
  choices: string[],
) => Promise<string | null>;

export function createAsk(
  io: { input: Readable; output: Writable } = {
    input: process.stdin,
    output: process.stderr,
  },
): Ask {
  return (question, choices) =>
    new Promise((resolve) => {
      const rl = createInterface({ input: io.input, output: io.output });
      choices.forEach((c, i) => io.output.write(`  ${i + 1}) ${c}\n`));
      rl.question(`${question}: `, (answer) => {
        const a = answer.trim();
        // Resolve first: closing emits "close", which resolves null.
        if (a === "") resolve(null);
        else if (/^\d+$/.test(a)) resolve(choices[Number(a) - 1] ?? null);
        else resolve(a);
        rl.close();
      });
      rl.on("close", () => resolve(null));
    });
}
