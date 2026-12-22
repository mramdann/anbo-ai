import {
  MarkdownCode,
  MarkdownPre,
} from "@/components/ai-elements/markdown-code";
import { askBeforeOpening } from "@/components/ai-elements/markdown-links";
import { cn } from "@/lib/utils";
import { currentWorkspaceEnv } from "@/modules/workspace";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { defaultUrlTransform, Streamdown } from "streamdown";
import {
  boundLargeMarkdownFences,
  MARKDOWN_PREVIEW_MAX_BYTES,
} from "./policy";
import { MarkdownViewToggle } from "./MarkdownViewToggle";

type ReadResult =
  | { kind: "text"; content: string; size: number }
  | { kind: "binary"; size: number }
  | { kind: "toolarge"; size: number; limit: number };

type Status =
  | { kind: "loading" }
  | { kind: "ready"; content: string }
  | { kind: "binary" }
  | { kind: "toolarge"; size: number; limit: number }
  | { kind: "error"; message: string };

type Props = {
  path: string;
  visible: boolean;
  onSetView: (mode: "rendered" | "raw") => void;
};

const components = { code: MarkdownCode, pre: MarkdownPre };

export function MarkdownPreviewPane({ path, visible, onSetView }: Props) {
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const loadedPath = useRef<string | null>(null);
  // A relative link starts from the folder the file is in.
  const linkSafety = useMemo(
    () => askBeforeOpening(() => path.replace(/[\\/][^\\/]*$/, "") || "/"),
    [path],
  );
  const boundedMarkdown = useMemo(
    () =>
      status.kind === "ready"
        ? boundLargeMarkdownFences(status.content)
        : null,
    [status],
  );

  useEffect(() => {
    if (!visible || loadedPath.current === path) return;
    let cancelled = false;
    let settled = false;
    loadedPath.current = path;
    setStatus({ kind: "loading" });
    invoke<ReadResult>("fs_read_file", {
      maxBytes: MARKDOWN_PREVIEW_MAX_BYTES,
      path,
      workspace: currentWorkspaceEnv(),
    })
      .then((res) => {
        if (cancelled) return;
        if (res.kind === "text") {
          setStatus({ kind: "ready", content: res.content });
        } else if (res.kind === "binary") {
          setStatus({ kind: "binary" });
        } else {
          setStatus({ kind: "toolarge", size: res.size, limit: res.limit });
        }
      })
      .catch((e) => {
        if (!cancelled) setStatus({ kind: "error", message: String(e) });
      })
      .finally(() => {
        settled = true;
      });
    return () => {
      cancelled = true;
      if (!settled) loadedPath.current = null;
    };
  }, [path, visible]);

  return (
    <div
      className={cn(
        "relative flex h-full w-full flex-col overflow-hidden rounded-md border border-border/60 bg-background",
        !visible && "pointer-events-none",
      )}
    >
      <MarkdownViewToggle mode="rendered" onChange={onSetView} />
      {/* The app hides every scrollbar globally (see globals.css); a scroll
          pane opts its bar back in with panel-scrollbar, the same way the file
          explorer, git history and source-control panes do. Without it this
          pane still scrolled by wheel but showed no bar, while the raw view
          did because CodeMirror re-enables its own. */}
      <div className="panel-scrollbar min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
        <div className="px-8 py-6">
          {status.kind === "loading" && (
            <p className="text-[12px] text-muted-foreground">Loading…</p>
          )}
          {status.kind === "error" && (
            <p className="text-[12px] text-destructive">
              Failed to read file: {status.message}
            </p>
          )}
          {status.kind === "binary" && (
            <p className="text-[12px] text-muted-foreground">
              Binary file — cannot render as markdown.
            </p>
          )}
          {status.kind === "toolarge" && (
            <p className="text-[12px] text-muted-foreground">
              File is {status.size} bytes; limit {status.limit}.
            </p>
          )}
          {boundedMarkdown ? (
            <>
              {boundedMarkdown.truncatedFences > 0 ? (
                <div className="mb-4 rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
                  {boundedMarkdown.truncatedFences} large code fence previewed
                  with a safe limit. Switch to Raw for the full content.
                </div>
              ) : null}
              <Streamdown
                className="select-text [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
                components={components}
                linkSafety={linkSafety}
                mode="static"
                parseIncompleteMarkdown={false}
                urlTransform={defaultUrlTransform}
              >
                {boundedMarkdown.content}
              </Streamdown>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
