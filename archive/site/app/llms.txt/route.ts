import { getLlmsTxt } from "../../lib/siteContent";

export const dynamic = "force-static";

export function GET(): Response {
  return new Response(getLlmsTxt(), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
