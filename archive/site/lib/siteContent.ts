// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { readFile } from "node:fs/promises";
import path from "node:path";

export const SITE_URL = "https://mdataagent.com";
export const X_URL = "https://x.com/mDataAgent";
export const X_HANDLE = "@mDataAgent";
export const SITE_NAME = "mDataAgent";
export const TAGLINE = "Copy all the docs and pass it to your agent";
/** One sentence for the page description, /llms.txt and the top of the copied text. Placeholder until the real content is written. */
export const SUMMARY = "Market intelligence reports for agents, updated through the US trading day.";

/** The same four documents the report API links to (worker/src/index.ts). */
export const LEGAL_LINKS = [
  { label: "Disclaimer", path: "/legal/disclaimer" },
  { label: "Privacy Policy", path: "/legal/privacy" },
  { label: "Terms of Service", path: "/legal/terms" },
  { label: "Acceptable Use Policy", path: "/legal/use" },
] as const;

/** Line numbers (1-based) of level-one headings outside code blocks. */
function levelOneHeadings(text: string): number[] {
  let fence = "";
  const found: number[] = [];
  text.split("\n").forEach((line, index) => {
    const marker = line.match(/^\s*(```|~~~)/)?.[1];
    if (marker) fence = fence === "" ? marker : fence === marker ? "" : fence;
    else if (!fence && /^#\s/.test(line)) found.push(index + 1);
  });
  return found;
}

/**
 * The site's one markdown file. Throws, so the build fails, when it is missing, empty, or has a "# " heading: the page header and the copied
 * text already carry the one h1, so the file starts at "##".
 */
export async function readDocs(): Promise<string> {
  const text = (await readFile(path.join(process.cwd(), "content", "index.md"), "utf8")).trim();
  if (!text) throw new Error("site/content/index.md is empty");
  const bad = levelOneHeadings(text);
  if (bad.length) throw new Error(`site/content/index.md line ${bad.join(", ")}: use "##" for the top headings, the page already has the one h1`);
  return text;
}

/**
 * Everything an agent needs, as one markdown text: the copy button, /index.md and /llms-full.txt all return exactly this.
 * The page itself renders only the docs, because its header and footer already show the rest.
 */
export async function getAgentMarkdown(): Promise<string> {
  const docs = await readDocs();
  return [
    `# ${SITE_NAME}`,
    "",
    SUMMARY,
    "",
    `- Site: ${SITE_URL}/`,
    `- This text as raw markdown: ${SITE_URL}/index.md`,
    `- X: ${X_URL}`,
    "",
    docs,
    "",
    "## Legal",
    "",
    ...LEGAL_LINKS.map((link) => `- ${link.label}: ${SITE_URL}${link.path}`),
    "",
  ].join("\n");
}

/** The short index in the llms.txt format (llmstxt.org). */
export function getLlmsTxt(): string {
  return [
    `# ${SITE_NAME}`,
    "",
    `> ${SUMMARY}`,
    "",
    "The whole site is one markdown document.",
    "",
    "## Docs",
    "",
    `- [${SITE_NAME} docs](${SITE_URL}/index.md): The complete documentation as one markdown file.`,
    "",
    "## Legal",
    "",
    ...LEGAL_LINKS.map((link) => `- [${link.label}](${SITE_URL}${link.path})`),
    "",
  ].join("\n");
}
