// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import type { Components } from "react-markdown";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Headings keep the level written in index.md, which starts at "##" because the page's own heading is the only h1 (readDocs refuses a "#").
 * Wide tables and code blocks scroll sideways, so they take keyboard focus: without it a keyboard user could not scroll them.
 */
const COMPONENTS: Components = {
  table: (props) => (
    <div className="scroll" tabIndex={0}>
      <table {...props} />
    </div>
  ),
  pre: (props) => <pre tabIndex={0} {...props} />,
};

export function MarkdownContent({ children }: { children: string }) {
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
      {children}
    </ReactMarkdown>
  );
}
