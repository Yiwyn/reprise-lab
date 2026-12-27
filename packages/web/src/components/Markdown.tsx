import { memo, useEffect, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setHtml(null);
    void (async () => {
      try {
        const { codeToHtml } = await import("shiki");
        let out: string;
        try {
          out = await codeToHtml(code, { lang: lang || "text", theme: "github-dark" });
        } catch {
          out = await codeToHtml(code, { lang: "text", theme: "github-dark" });
        }
        if (!cancelled) setHtml(out);
      } catch {
        // keep the plain fallback
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, lang]);
  if (!html) {
    return (
      <div className="code-block">
        <pre>
          <code>{code}</code>
        </pre>
      </div>
    );
  }
  return <div className="code-block" dangerouslySetInnerHTML={{ __html: html }} />;
}

const components: Components = {
  pre: ({ children }) => <>{children}</>,
  code: ({ className, children }) => {
    const match = /language-([\w-]+)/.exec(className ?? "");
    const raw = String(children ?? "");
    const text = raw.replace(/\n$/, "");
    if (match || raw.includes("\n")) {
      return <CodeBlock code={text} lang={match?.[1] ?? "text"} />;
    }
    return <code className="inline-code">{children}</code>;
  },
  a: ({ children, href }) => (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ),
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md-content">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
