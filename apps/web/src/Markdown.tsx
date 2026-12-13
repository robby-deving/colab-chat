import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { codeToHtml } from "shiki";
import { Check, Copy } from "lucide-react";
import "katex/dist/katex.min.css";

function Code({ code, language, dark, live }: { code: string; language: string; dark: boolean; live: boolean }) {
  const [html, setHtml] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let active = true;
    setHtml("");
    if (!live) void codeToHtml(code, { lang: language || "text", theme: dark ? "github-dark" : "github-light" })
      .then(value => { if (active) setHtml(value); }).catch(() => {});
    return () => { active = false; };
  }, [code, language, dark, live]);
  return <div className="code"><div className="code-top">
    <span>{language || "text"}</span><button title="Copy code" onClick={async () => {
      await navigator.clipboard.writeText(code); setCopied(true); setTimeout(() => setCopied(false), 1400);
    }}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? "Copied" : "Copy"}</button>
  </div>{html ? <div dangerouslySetInnerHTML={{ __html: html }} /> : <pre><code>{code}</code></pre>}</div>;
}

export function Markdown({ text, dark, live }: { text: string; dark: boolean; live: boolean }) {
  return <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeKatex]}
    components={{
      a: props => <a {...props} target="_blank" rel="noreferrer noopener" />,
      img: props => <span>{props.alt || "Image"}</span>,
      table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>,
      pre: ({ children, node }) => {
        const code = node?.children[0];
        if (code?.type === "element" && code.tagName === "code") {
          const language = String((code.properties.className as string[] | undefined)?.[0] || "").replace(/^language-/, "");
          return <Code code={code.children.map(child => child.type === "text" ? child.value : "").join("").trimEnd()}
            language={language} dark={dark} live={live} />;
        }
        return <pre>{children}</pre>;
      },
    }}>{text}</ReactMarkdown></div>;
}
