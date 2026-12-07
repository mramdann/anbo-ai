import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { AiDiffStatus } from "@/modules/tabs";
import { presentableDiff, unifiedMergeView } from "@codemirror/merge";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { Cancel01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import CodeMirror, { type ReactCodeMirrorRef } from "@uiw/react-codemirror";
import { useEffect, useMemo, useRef, useState } from "react";
import { aiDiffRenderPolicy } from "./lib/aiDiffPolicy";
import {
  buildSharedExtensions,
  DEFAULT_INDENT,
  languageCompartment,
} from "./lib/extensions";
import { resolveLanguage, resolveLanguageSync } from "./lib/languageResolver";
import { useEditorThemeExt } from "./lib/useEditorThemeExt";
import { useEditorWindowPresentation } from "./lib/useEditorWindowPresentation";

type Props = {
  path: string;
  originalContent: string;
  proposedContent: string;
  status: AiDiffStatus;
  isNewFile: boolean;
  onAccept: () => void;
  onReject: () => void;
};

const SHARED_EXT: readonly Extension[] = buildSharedExtensions();
const READONLY_EXT: Extension[] = [
  EditorState.readOnly.of(true),
  EditorView.editable.of(false),
];

const DIFF_THEME = EditorView.theme({
  // ".cm-changedLine": {
  //   backgroundColor:
  //     "color-mix(in srgb, #22c55e 10%, transparent) !important",
  // },
  // ".cm-merge-b .cm-changedText, .cm-merge-b ins.cm-insertedLine": {
  //   background:
  //     "color-mix(in srgb, #22c55e 28%, transparent) !important",
  //   textDecoration: "none !important",
  //   borderRadius: "2px",
  // },
  // ".cm-deletedChunk": {
  //   backgroundColor:
  //     "color-mix(in srgb, #ef4444 8%, transparent)",
  //   paddingLeft: "6px",
  //   paddingTop: "1px",
  //   paddingBottom: "1px",
  // },
  // ".cm-deletedChunk .cm-deletedText, .cm-deletedLine del": {
  //   background:
  //     "color-mix(in srgb, #ef4444 26%, transparent) !important",
  //   textDecoration: "none !important",
  //   borderRadius: "2px",
  // },
  // ".cm-changeGutter": {
  //   width: "3px",
  // },
  // ".cm-changedLineGutter": {
  //   backgroundColor: "#22c55e",
  // },
  // ".cm-deletedLineGutter": {
  //   backgroundColor: "#ef4444",
  // },
  ".cm-changedText": {
    background: "#88ff881a !important",
  },
});

const STATUS_LABEL: Record<AiDiffStatus, string> = {
  pending: "Pending review",
  approved: "Applied",
  rejected: "Rejected",
};

const STATUS_BADGE: Record<
  AiDiffStatus,
  "outline" | "secondary" | "destructive"
> = {
  pending: "outline",
  approved: "secondary",
  rejected: "destructive",
};

export function AiDiffPane({
  path,
  originalContent,
  proposedContent,
  status,
  isNewFile,
  onAccept,
  onReject,
}: Props) {
  const cmRef = useRef<ReactCodeMirrorRef>(null);
  useEditorWindowPresentation(cmRef);
  const themeExt = useEditorThemeExt();
  const policy = useMemo(
    () => aiDiffRenderPolicy(originalContent, proposedContent),
    [originalContent, proposedContent],
  );
  const [renderDeferred, setRenderDeferred] = useState(false);
  const shouldRender = !policy.deferred || renderDeferred;

  // Language resolves before mount; reconfiguring after would leave the
  // merge view's deleted-chunk widgets unhighlighted.
  const [lang, setLang] = useState<Extension | null>(() =>
    shouldRender ? (resolveLanguageSync(path)?.ext ?? null) : null,
  );
  useEffect(() => {
    if (!shouldRender || lang) return;
    let cancelled = false;
    resolveLanguage(path).then((res) => {
      if (!cancelled && res) setLang(res.ext);
    });
    return () => {
      cancelled = true;
    };
  }, [path, lang, shouldRender]);

  const extensions = useMemo(
    () =>
      shouldRender
        ? [
            ...SHARED_EXT,
            DEFAULT_INDENT,
            languageCompartment.of(lang ?? []),
            ...READONLY_EXT,
            unifiedMergeView({
              original: originalContent,
              mergeControls: false,
              highlightChanges: true,
              gutter: true,
              syntaxHighlightDeletions: true,
              collapseUnchanged: { margin: 3, minSize: 6 },
            }),
            DIFF_THEME,
          ]
        : [],
    [originalContent, lang, shouldRender],
  );

  const stats = useMemo(
    () =>
      shouldRender ? computeLineStats(originalContent, proposedContent) : null,
    [originalContent, proposedContent, shouldRender],
  );

  return (
    // `data-ai-diff`: a key or press in here is the user with the agent, not
    // the user typing elsewhere (ai/lib/diffTabPlan.ts).
    <div
      data-ai-diff
      className="flex h-full min-h-0 flex-col rounded-md border border-border/60 bg-background"
    >
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Badge
            className="text-[11px] px-2.5 py-2.5"
            variant={STATUS_BADGE[status]}
          >
            {STATUS_LABEL[status]}
          </Badge>
          {isNewFile ? (
            <span className="shrink-0 rounded-full border border-border/60 bg-accent/40 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              New file
            </span>
          ) : null}
          <span
            className="truncate font-mono text-[11px] text-muted-foreground"
            title={path}
          >
            {path}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-[10.5px] tabular-nums">
            <span className="text-emerald-600 dark:text-emerald-400">
              +{stats?.added ?? "?"}
            </span>
            <span className="text-rose-600 dark:text-rose-400">
              -{stats?.removed ?? "?"}
            </span>
          </span>
        </div>
        {status === "pending" ? (
          // Like a card's answers, a press here leaves the keyboard where it
          // is: in the AI panel's box, for one who writes to the agent. From
          // a web page beside the diff the keyboard goes back into the page
          // (`data-ai-diff-answer`, diffTabPlan).
          <div
            data-ai-diff-answer
            className="flex shrink-0 items-center gap-1.5"
          >
            <Button
              size="sm"
              variant="default"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onAccept}
              className="h-7 gap-1.5"
            >
              <HugeiconsIcon icon={Tick02Icon} size={13} strokeWidth={2} />
              Accept
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onReject}
              className="h-7 gap-1.5"
            >
              <HugeiconsIcon icon={Cancel01Icon} size={13} strokeWidth={2} />
              Reject
            </Button>
          </div>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {shouldRender ? (
          <CodeMirror
            ref={cmRef}
            value={proposedContent}
            theme={themeExt}
            extensions={extensions}
            editable={false}
            height="100%"
            className="anbo-code-editor h-full"
            basicSetup={{
              lineNumbers: true,
              foldGutter: true,
              highlightActiveLine: false,
              highlightActiveLineGutter: false,
              searchKeymap: true,
            }}
          />
        ) : (
          <div className="flex h-full items-center justify-center p-6">
            <div className="max-w-md rounded-lg border border-border/60 bg-card/50 p-5 text-center">
              <div className="text-sm font-medium text-foreground">
                Large diff preview paused
              </div>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                This diff contains {formatBytes(policy.totalBytes)} across{" "}
                {policy.totalLines.toLocaleString()} lines. Accept and Reject
                remain available without building the full highlighted view.
              </p>
              <Button
                size="sm"
                variant="outline"
                className="mt-4"
                onClick={() => setRenderDeferred(true)}
              >
                Render full diff
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function computeLineStats(
  original: string,
  proposed: string,
): { added: number; removed: number } {
  const changes = presentableDiff(original, proposed);
  let added = 0;
  let removed = 0;
  for (const c of changes) {
    removed += countLines(original, c.fromA, c.toA);
    added += countLines(proposed, c.fromB, c.toB);
  }
  return { added, removed };
}

function countLines(doc: string, from: number, to: number): number {
  if (from === to) return 0;
  const slice = doc.slice(from, to);
  // A change spanning N newlines touches N+1 lines, but a trailing newline
  // means the final segment is empty — don't count that as a touched line.
  let n = 1;
  for (let i = 0; i < slice.length; i++) {
    if (slice.charCodeAt(i) === 10) n++;
  }
  if (slice.endsWith("\n")) n--;
  return Math.max(n, 1);
}
