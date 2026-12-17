import {
  MarkdownCode,
  markdownCodeText,
} from "@/components/ai-elements/markdown-code";
import {
  type ComponentProps,
  type ComponentType,
  createContext,
  type ReactNode,
  useContext,
} from "react";
import { defaultComponents, defaultRehypePlugins } from "streamdown";
import {
  type FileRef,
  fileName,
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

function ThreadCode(
  props: WithNode<{
    className?: string;
    children?: ReactNode;
    "data-block"?: unknown;
  }>,
) {
  const cwd = useContext(ThreadCwd);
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

/** Markdown in a thread: files open in the editor, media shows in place. */
export const threadComponents = {
  a: ThreadLink,
  img: ThreadImage,
  code: ThreadCode,
  [FILE_LINK]: ThreadLink,
  [FILE_MEDIA]: ThreadImage,
};
