import { cn } from "@/lib/utils";
import { forwardRef, useMemo } from "react";
import { type BlockEdit, type Mark, markdownMarks } from "./composerMarkdown";

// Colour and background only: the text behind the box must take exactly the
// room the box's own (hidden) text takes, or the caret would drift. Bold is
// a thin shadow, not a heavier weight.
const MARK_CLASS: Record<Mark, string> = {
  plain: "",
  marker: "text-muted-foreground/70",
  heading: "text-primary [text-shadow:0.45px_0_0_currentColor]",
  strong: "[text-shadow:0.45px_0_0_currentColor]",
  em: "text-foreground/80 underline decoration-muted-foreground/40 decoration-dotted underline-offset-4",
  code: "rounded-sm bg-muted",
  link: "text-primary underline underline-offset-2",
  mention: "rounded-sm bg-primary/10 text-primary",
  quote: "text-muted-foreground",
};

/**
 * The message as Markdown, drawn behind the message box, whose own text is
 * transparent (round 178). Same font, size, line height and wrapping as the
 * box; the box scrolls it along.
 */
export const ComposerHighlight = forwardRef<
  HTMLDivElement,
  { text: string; className?: string }
>(function ComposerHighlight({ text, className }, ref) {
  const segments = useMemo(() => markdownMarks(text), [text]);
  return (
    <div
      ref={ref}
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words text-foreground",
        className,
      )}
    >
      {segments.map((segment, at) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: runs have no identity of their own
        <span key={at} className={MARK_CLASS[segment.mark]}>
          {segment.text}
        </span>
      ))}
      {/* A last empty line takes room in the box; here too. */}
      {text.endsWith("\n") ? "​" : null}
    </div>
  );
});

/** Applies an edit the way typing would, so Ctrl+Z still undoes it. */
export function applyBlockEdit(
  field: HTMLTextAreaElement,
  edit: BlockEdit,
  fallback: (value: string) => void,
) {
  field.focus({ preventScroll: true });
  field.setSelectionRange(edit.from, edit.to);
  const done = edit.insert
    ? document.execCommand("insertText", false, edit.insert)
    : edit.from === edit.to || document.execCommand("delete");
  if (!done) {
    fallback(
      field.value.slice(0, edit.from) +
        edit.insert +
        field.value.slice(edit.to),
    );
    requestAnimationFrame(() =>
      field.setSelectionRange(edit.caret, edit.caret),
    );
    return;
  }
  field.setSelectionRange(edit.caret, edit.caret);
}
