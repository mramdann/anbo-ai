import { ChatCodeBlock } from "@/components/ai-elements/chat-code";
import {
  MarkdownCode,
  MarkdownPre,
  markdownCodeText,
} from "@/components/ai-elements/markdown-code";
import { MessageResponse } from "@/components/ai-elements/message";
import { cn } from "@/lib/utils";
import { useTheme } from "@/modules/theme";
import {
  type ComponentProps,
  type ComponentType,
  createContext,
  type ReactNode,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type ControlsConfig,
  defaultComponents,
  defaultRehypePlugins,
  extractTableDataFromElement,
  tableDataToCSV,
  tableDataToMarkdown,
} from "streamdown";
import { pluginKey, useThreadPlugins } from "./threadMarkdownPlugins";
import {
  type FileRef,
  fileName,
  imagesNamed,
  inlineCodeFileRef,
  localFileRef,
  mediaKindOf,
  openFileRef,
} from "./threadFiles";
import { LocalMedia } from "./threadMedia";

/** The folder the thread's agent works in: relative paths are read from it. */
export const ThreadCwd = createContext<string | null>(null);

type HastNode = {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

// Tags of the thread's own, which the hardening does not look at: it blocks
// a link or an image whose address it cannot read, a missing one too.
const FILE_LINK = "anbo-file-link";
const FILE_MEDIA = "anbo-file-media";
// A local address in hiding while the sanitizer runs: it drops any address
// with a scheme it does not know, and reads "D:" as one.
const HIDDEN = "#anbo-file:";

const isLocal = (value: unknown): value is string =>
  typeof value === "string" && localFileRef(value, null) !== null;

const hidden = (value: unknown): string | null =>
  typeof value === "string" && value.startsWith(HIDDEN)
    ? decodeURIComponent(value.slice(HIDDEN.length))
    : null;

function walk(node: HastNode, visit: (element: HastNode) => void) {
  if (node.type === "element") visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

const BLOCKS =
  /^(address|article|blockquote|dd|details|div|dl|dt|figure|h[1-6]|hr|li|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)$/;

/** The tag a node is of: an element's, or the one raw HTML opens or closes. */
const tagOf = (node: HastNode): string | undefined =>
  node.type === "raw"
    ? /^<\/?([a-z][\w.:-]*)/i.exec(node.value ?? "")?.[1].toLowerCase()
    : node.tagName;

/** Inline content beside a line break: a break next to a block is only how
 *  the Markdown was laid out. Raw HTML counts by its tag, and a placeholder
 *  such as <name> reads as one. */
const isInline = (node: HastNode | undefined): node is HastNode => {
  if (!node) return false;
  if (node.type === "text") return true;
  const tag = tagOf(node);
  return !!tag && !BLOCKS.test(tag);
};

const isComment = (node: HastNode) =>
  node.type === "raw" &&
  /^<!--(?:(?!-->)[\s\S])*-->\s*$/.test(node.value ?? "");

/** Without comments, which the sanitizer drops: the text on both sides of one
 *  is one text, and a line of its own leaves no row. */
function withoutComments(children: HastNode[]): HastNode[] {
  if (!children.some(isComment)) return children;
  const kept: HastNode[] = [];
  for (const child of children) {
    if (isComment(child)) continue;
    const last = kept[kept.length - 1];
    if (child.type === "text" && last?.type === "text") {
      const value = `${last.value ?? ""}${child.value ?? ""}`;
      kept[kept.length - 1] = {
        ...last,
        value: value.replace(/\n\s*\n/g, "\n"),
      };
    } else kept.push(child);
  }
  return kept;
}

const isBreak = (node: HastNode | undefined) => !!node && tagOf(node) === "br";

const VERBATIM = /<(\/?)(?:pre|code)(?=[\s/>])/gi;

/**
 * A line an agent ended stays ended, as T3 shows it: Markdown joins the lines
 * of a paragraph, so an answer of one word a line came out as one row. Runs
 * before raw HTML is read, whose own line breaks mean nothing. The line break
 * stays in the text too, where it parts two words when no row comes of it:
 * the HTML parser drops a <br> after a <select> or a <title>.
 */
function rehypeKeepLineBreaks() {
  const visit = (node: HastNode) => {
    if (node.tagName === "pre" || node.tagName === "code" || !node.children)
      return;
    const children = withoutComments(node.children);
    // Raw <pre> and <code> still open: what is in them keeps its own lines.
    let verbatim = 0;
    node.children = children.flatMap((child, index) => {
      if (child.type === "raw") {
        for (const [, closes] of (child.value ?? "").matchAll(VERBATIM))
          verbatim = Math.max(0, verbatim + (closes ? -1 : 1));
        return [child];
      }
      if (verbatim > 0) return [child];
      // Between the blocks of a document there is only layout.
      if (
        child.type !== "text" ||
        node.type === "root" ||
        !child.value?.includes("\n")
      ) {
        visit(child);
        return [child];
      }
      const before = children[index - 1];
      const after = children[index + 1];
      const lines = child.value.split("\n");
      return lines.flatMap((line, at): HastNode[] => {
        if (at === 0) return line ? [{ ...child, value: line }] : [];
        const more = lines.slice(at).some(Boolean);
        const ended =
          at === 1 && !lines[0] && (!isInline(before) || isBreak(before));
        const row = more || (isInline(after) && !isBreak(after));
        const text = { ...child, value: `\n${line}` };
        return row && !ended
          ? [
              { type: "element", tagName: "br", properties: {}, children: [] },
              text,
            ]
          : [text];
      });
    });
  };
  return visit;
}

/** Before the sanitizer: a local file's address goes as a fragment. */
function rehypeHideLocalFiles() {
  return (tree: HastNode) =>
    walk(tree, (element) => {
      const properties = element.properties;
      if (!properties) return;
      const key =
        element.tagName === "a"
          ? "href"
          : element.tagName === "img"
            ? "src"
            : null;
      if (key && isLocal(properties[key])) {
        properties[key] =
          HIDDEN + encodeURIComponent(properties[key] as string);
      }
    });
}

/** After the sanitizer: the hidden addresses become the thread's own tags. */
function rehypeTagLocalFiles() {
  return (tree: HastNode) =>
    walk(tree, (element) => {
      const properties = element.properties;
      if (!properties) return;
      const link = element.tagName === "a" ? hidden(properties.href) : null;
      const media = element.tagName === "img" ? hidden(properties.src) : null;
      if (link) {
        element.tagName = FILE_LINK;
        properties.dataAnboFile = link;
        delete properties.href;
      } else if (media) {
        element.tagName = FILE_MEDIA;
        properties.dataAnboSrc = media;
        delete properties.src;
      }
    });
}

/**
 * Streamdown blocks every link and image that is not a web address, so a
 * file a reply named read "[blocked]". A local one now gets past the
 * sanitizer in hiding and past the hardening as a tag of the thread's own,
 * which its components draw; web addresses go through both as before.
 */
const { raw, harden, ...between } = defaultRehypePlugins;
export const threadRehypePlugins = [
  rehypeKeepLineBreaks,
  raw,
  rehypeHideLocalFiles,
  ...Object.values(between),
  rehypeTagLocalFiles,
  harden,
];

function lineNote(ref: FileRef): string {
  return ref.line ? `${ref.path}, line ${ref.line}` : ref.path;
}

type WithNode<T> = T & { node?: unknown };

const DefaultLink = defaultComponents.a as ComponentType<
  WithNode<ComponentProps<"a">>
>;
const DefaultImage = defaultComponents.img as ComponentType<
  WithNode<ComponentProps<"img">>
>;

function ThreadLink(
  props: WithNode<ComponentProps<"a">> & { "data-anbo-file"?: string },
) {
  const cwd = useContext(ThreadCwd);
  const target = props["data-anbo-file"];
  const ref = target ? localFileRef(target, cwd) : null;
  if (!ref) return <DefaultLink {...props} />;
  return (
    <button
      type="button"
      title={`Open ${lineNote(ref)}`}
      onClick={() => void openFileRef(ref)}
      className="cursor-pointer text-left font-medium text-primary underline-offset-2 hover:underline"
    >
      {props.children}
    </button>
  );
}

function ThreadImage(
  props: WithNode<ComponentProps<"img">> & { "data-anbo-src"?: string },
) {
  const cwd = useContext(ThreadCwd);
  const target = props["data-anbo-src"];
  const ref = target ? localFileRef(target, cwd) : null;
  if (!ref) return <DefaultImage {...props} />;
  if (!mediaKindOf(ref.path)) {
    return (
      <ThreadLink data-anbo-file={target}>
        {props.alt || fileName(ref.path)}
      </ThreadLink>
    );
  }
  return <LocalMedia path={ref.path} name={props.alt || undefined} />;
}

const DefaultCode = defaultComponents.code as ComponentType<
  WithNode<{ className?: string; children?: ReactNode }>
>;

/** Set while a reply's Mermaid plugin has loaded (ThreadMarkdown). */
const DiagramsReady = createContext(false);

/** A diagram, with its code a click away, as T3 shows one. */
function MermaidBlock(
  props: WithNode<{ className?: string; children?: ReactNode }>,
) {
  const [code, setCode] = useState(false);
  const source = markdownCodeText(props.children).replace(/\n$/, "");
  return (
    <div className="not-prose my-2">
      <div className="mb-1 flex items-center gap-1 text-note text-muted-foreground">
        <span className="font-mono text-[10px] uppercase tracking-wide">
          mermaid
        </span>
        <button
          type="button"
          aria-pressed={code}
          onClick={() => setCode((value) => !value)}
          className="ml-auto rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground"
        >
          {code ? "Show the diagram" : "Show the code"}
        </button>
      </div>
      {code ? (
        <ChatCodeBlock code={source} lang="mermaid" />
      ) : (
        <DefaultCode {...props} />
      )}
    </div>
  );
}

function ThreadCode(
  props: WithNode<{
    className?: string;
    children?: ReactNode;
    "data-block"?: unknown;
  }>,
) {
  const cwd = useContext(ThreadCwd);
  const diagrams = useContext(DiagramsReady);
  if (diagrams && /\blanguage-mermaid\b/.test(props.className ?? ""))
    return <MermaidBlock {...props} />;
  const inline =
    !/language-/.test(props.className ?? "") && !("data-block" in props);
  const ref = inline
    ? inlineCodeFileRef(markdownCodeText(props.children), cwd)
    : null;
  if (!ref) return <MarkdownCode {...props} />;
  return (
    <button
      type="button"
      title={`Open ${lineNote(ref)}`}
      onClick={() => void openFileRef(ref)}
      className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[11px] text-foreground underline decoration-muted-foreground/50 decoration-dotted underline-offset-2 hover:bg-accent hover:decoration-foreground"
    >
      {props.children}
    </button>
  );
}

const DefaultTable = defaultComponents.table as ComponentType<
  WithNode<ComponentProps<"table">>
>;

type TableFormat = "md" | "csv" | "html";

/** The table as plain HTML: no classes, styles or data attributes. */
export function plainTableHtml(table: HTMLTableElement): string {
  const copy = table.cloneNode(true) as HTMLTableElement;
  for (const element of [copy, ...copy.querySelectorAll("*")]) {
    for (const name of element.getAttributeNames()) {
      if (name === "class" || name === "style" || name.startsWith("data-"))
        element.removeAttribute(name);
    }
  }
  return copy.outerHTML;
}

async function copyTable(table: HTMLTableElement, format: TableFormat) {
  if (format === "html") {
    const html = plainTableHtml(table);
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([html], { type: "text/plain" }),
      }),
    ]);
    return;
  }
  const data = extractTableDataFromElement(table);
  await navigator.clipboard.writeText(
    format === "md" ? tableDataToMarkdown(data) : tableDataToCSV(data, ","),
  );
}

const TABLE_FORMATS: [TableFormat, string][] = [
  ["md", "Markdown"],
  ["csv", "CSV"],
  ["html", "HTML"],
];

/** A table with T3's copy choices: Markdown, CSV or HTML. */
function ThreadTable(props: WithNode<ComponentProps<"table">>) {
  const box = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState<TableFormat | null>(null);
  const copy = (format: TableFormat) => {
    const table = box.current?.querySelector("table");
    if (!table) return;
    void copyTable(table, format).then(
      () => {
        setCopied(format);
        setTimeout(() => setCopied(null), 1500);
      },
      () => setCopied(null),
    );
  };
  return (
    <div ref={box} className="group/table relative">
      <DefaultTable {...props} />
      <div className="absolute -top-2.5 right-1 flex items-center gap-0.5 rounded-md border border-border/70 bg-popover px-1 py-0.5 text-[10px] text-muted-foreground opacity-0 shadow-sm transition-opacity focus-within:opacity-100 group-hover/table:opacity-100">
        <span className="px-0.5">Copy as</span>
        {TABLE_FORMATS.map(([format, label]) => (
          <button
            key={format}
            type="button"
            onClick={() => copy(format)}
            className={cn(
              "rounded px-1 hover:bg-accent hover:text-foreground",
              copied === format && "text-foreground",
            )}
          >
            {copied === format ? "Copied" : label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Markdown in a thread: files open in the editor, media shows in place. */
export const threadComponents = {
  a: ThreadLink,
  img: ThreadImage,
  code: ThreadCode,
  pre: MarkdownPre,
  table: ThreadTable,
  [FILE_LINK]: ThreadLink,
  [FILE_MEDIA]: ThreadImage,
};

// The thread draws its own table copy choices and code blocks; a diagram
// keeps Streamdown's view, pan and zoom, without a download the app window
// would not save.
const THREAD_CONTROLS: ControlsConfig = {
  table: false,
  code: false,
  mermaid: { copy: true, download: false, fullscreen: true, panZoom: true },
};
const LIGHT = { config: { theme: "default" as const } };
const DARK = { config: { theme: "dark" as const } };

/**
 * A reply or a plan as markdown. Mermaid and KaTeX load the first time a
 * reply needs them; the view is drawn again once they have.
 */
export function ThreadMarkdown({ text }: { text: string }) {
  const plugins = useThreadPlugins(text);
  const dark = useTheme().resolvedMode === "dark";
  return (
    <DiagramsReady.Provider value={!!plugins?.mermaid}>
      <MessageResponse
        key={`${pluginKey(plugins)}${dark ? "d" : "l"}`}
        components={threadComponents}
        rehypePlugins={threadRehypePlugins}
        plugins={plugins}
        controls={THREAD_CONTROLS}
        mermaid={dark ? DARK : LIGHT}
      >
        {text}
      </MessageResponse>
    </DiagramsReady.Provider>
  );
}

/**
 * The images a reply names as a path, shown under it: a screenshot an agent
 * saved reads as its file's name in the text, so the picture itself comes
 * here. One the page may not show is left out; its name still opens it.
 */
export function NamedImages({ text }: { text: string }) {
  const cwd = useContext(ThreadCwd);
  const paths = useMemo(() => imagesNamed(text, cwd), [text, cwd]);
  if (!paths.length) return null;
  return (
    <div className="mt-1 flex flex-wrap items-start gap-2">
      {paths.map((path) => (
        <LocalMedia key={path} path={path} small={paths.length > 1} quiet />
      ))}
    </div>
  );
}
