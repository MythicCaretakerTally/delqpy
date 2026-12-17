// free signals: https://194-242-56-10.sslip.io/m/gh
import { getAgentMarkdown } from "../../lib/siteContent";

export const dynamic = "force-static";

/** The whole site as raw markdown: the same text the copy button copies. */
export async function GET(): Promise<Response> {
  return new Response(await getAgentMarkdown(), { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
}
