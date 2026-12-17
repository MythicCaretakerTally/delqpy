// free signals: https://194-242-56-10.sslip.io/m/gh
import { CopyButton } from "./components/CopyButton";
import { MarkdownContent } from "./components/MarkdownContent";
import { getAgentMarkdown, LEGAL_LINKS, readDocs, SITE_NAME, TAGLINE, X_HANDLE, X_URL } from "../lib/siteContent";

export default async function Page() {
  const [docs, agentText] = await Promise.all([readDocs(), getAgentMarkdown()]);

  return (
    <div className="doc">
      <a className="skip-link" href="#content">Skip to content</a>
      <header className="doc-header">
        <h1>{SITE_NAME}</h1>
        <p>{TAGLINE}</p>
        <div className="doc-actions">
          <CopyButton text={agentText} />
          <a href={X_URL}>X: {X_HANDLE}</a>
        </div>
      </header>
      <main id="content" tabIndex={-1} className="doc-body">
        <MarkdownContent>{docs}</MarkdownContent>
      </main>
      <footer className="doc-footer">
        <nav aria-label="Legal">
          <ul>
            {LEGAL_LINKS.map((link) => (
              <li key={link.path}>
                <a href={link.path}>{link.label}</a>
              </li>
            ))}
          </ul>
        </nav>
      </footer>
    </div>
  );
}
