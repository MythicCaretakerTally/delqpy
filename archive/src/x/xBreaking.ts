// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { X_BREAKING_MAX_POSTS_PER_RUN, X_BREAKING_POST_LIMIT, X_BREAKING_WRITER } from "../config.ts";
import { pushError } from "../logging/errors.ts";
import { runTask } from "../opencode.ts";
import { postToX, recordSkipped } from "./x.ts";

export interface BreakingBlock {
  /** Where the report the block came from is archived in R2. */
  report: string;
  text: string;
}

const NO_POST = /^no post\.?$/i;

// Output that is chatter or a refusal instead of a post. The writer is told to return only the post, so this is a backstop.
const NOT_A_POST = /^(post:|here(?:'s|’s| is| are)\b|sure[,.!:]|okay[,.!:]|certainly[,.!:]|i can(?:'|’)?t\b|i cannot\b|i(?:'|’)?m sorry|sorry,|as an ai\b)/i;

export function looksLikeNotAPost(text: string): boolean {
  return NOT_A_POST.test(text);
}

async function writeAndPost(block: BreakingBlock, signal: AbortSignal): Promise<void> {
  const skipped = (reason: string, writerOutput?: string) =>
    recordSkipped(reason, { type: "breaking", report: block.report, block: block.text, ...(writerOutput === undefined ? {} : { writerOutput }) });

  // A fresh session per block. The news goes in as the message, never into the system prompt.
  const result = await runTask(X_BREAKING_WRITER, `INFORMATION:\n\n${block.text}`, signal);
  if (result.status === "interrupted") return;
  if (result.status === "failed") return skipped("the writer session failed (see the run error sent just before this one)");

  const text = result.text.trim();
  if (NO_POST.test(text)) return skipped("the writer returned NO POST");
  if (looksLikeNotAPost(text)) return skipped("the writer output does not look like a post", text);

  const posted = await postToX(text, { limit: X_BREAKING_POST_LIMIT, type: "breaking" });
  if (posted.ok) {
    console.log(`[${new Date().toISOString()}] posted to X: ${posted.url}\n${text}`);
  } else {
    console.error(`[${new Date().toISOString()}] X post not sent (${posted.status}): ${posted.error}`);
  }
}

/**
 * Turns each breaking block into an X post, one block at a time. No retries: a failure only means that post is missed.
 * Never throws.
 */
export async function postBreakingBlocks(blocks: BreakingBlock[], signal: AbortSignal): Promise<void> {
  let handled = 0;
  for (const block of blocks) {
    if (signal.aborted) return;

    if (handled >= X_BREAKING_MAX_POSTS_PER_RUN) {
      await recordSkipped(`more than ${X_BREAKING_MAX_POSTS_PER_RUN} breaking blocks in one run, safety cap reached`, { type: "breaking", report: block.report, block: block.text });
      continue;
    }
    handled++;

    try {
      await writeAndPost(block, signal);
    } catch (err) {
      pushError(`run (${X_BREAKING_WRITER.name}): unexpected error: ${err instanceof Error ? err.stack : String(err)}`);
    }
  }
}
