import { getAgentMarkdown } from "../../lib/siteContent";

export const dynamic = "force-static";

/** The same text as /index.md, under the name that crawlers of the llms.txt convention look for. */
export async function GET(): Promise<Response> {
  return new Response(await getAgentMarkdown(), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
