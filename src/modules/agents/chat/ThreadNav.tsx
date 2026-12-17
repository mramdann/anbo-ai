import { cn } from "@/lib/utils";
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatItem } from "./chatItems";

/** Scrolls a thread to one of its items and marks it for a moment. */
export function revealItem(root: HTMLElement | null, id: string): boolean {
  const element = root?.querySelector<HTMLElement>(
    `[data-thread-item="${CSS.escape(id)}"]`,
  );
  if (!element) return false;
  element.scrollIntoView({ block: "center" });
  element.classList.remove("thread-flash");
  // Restarts the mark when the same item is found again.
  void element.offsetWidth;
  element.classList.add("thread-flash");
  return true;
}

/**
 * Find in a thread (Ctrl+F), as T3's: the messages, notes and replies that
 * hold every word typed, newest last, with Enter and Shift+Enter to step.
 * An item on an earlier page is found too: `onReveal` shows its page first.
 */
export function ThreadFindBar({
  items,
  initialQuery = "",
  onReveal,
  onClose,
}: {
  items: ChatItem[];
  /** What to look for at once, as a search in the thread list asked. */
  initialQuery?: string;
  onReveal: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState(initialQuery);
  const [at, setAt] = useState(0);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);

  const hits = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return items
      .filter((item) => item.kind !== "tool")
      .filter((item) => {
        const text = item.text.toLowerCase();
        return words.every((word) => text.includes(word));
      })
      .map((item) => item.id);
  }, [items, query]);

  // The newest hit first, as a search from the bottom of the thread.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new search starts at the newest hit
  useEffect(() => {
    if (!hits.length) return;
    setAt(hits.length - 1);
    onReveal(hits[hits.length - 1]);
  }, [hits]);

  const step = (by: -1 | 1) => {
    if (!hits.length) return;
    const next = (at + by + hits.length) % hits.length;
    setAt(next);
    onReveal(hits[next]);
  };

  return (
    <div className="flex items-center gap-1.5 border-border/50 border-b bg-card/50 px-3 py-1">
      <HugeiconsIcon
        icon={Search01Icon}
        size={12}
        className="shrink-0 text-muted-foreground"
      />
      <input
        ref={field}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
        placeholder="Find in this thread"
        aria-label="Find in this thread"
        className="min-w-0 flex-1 bg-transparent text-chrome text-foreground outline-none placeholder:text-muted-foreground"
      />
      <span className="shrink-0 text-note text-muted-foreground">
        {query.trim()
          ? hits.length
            ? `${at + 1} of ${hits.length}`
            : "None"
          : ""}
      </span>
      <button
        type="button"
        aria-label="Previous"
        onClick={() => step(-1)}
        disabled={!hits.length}
        className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-accent disabled:opacity-40"
      >
        <HugeiconsIcon icon={ArrowUp01Icon} size={12} />
      </button>
      <button
        type="button"
        aria-label="Next"
        onClick={() => step(1)}
        disabled={!hits.length}
        className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-accent disabled:opacity-40"
      >
        <HugeiconsIcon icon={ArrowDown01Icon} size={12} />
      </button>
      <button
        type="button"
        aria-label="Close find"
        onClick={onClose}
        className="grid size-5 place-items-center rounded text-muted-foreground hover:bg-accent"
      >
        <HugeiconsIcon icon={Cancel01Icon} size={11} />
      </button>
    </div>
  );
}

/**
 * T3's minimap: one mark per message the user sent, top to bottom, with the
 * message as its tooltip. A click goes to it.
 */
export function ThreadRail({
  prompts,
  current,
  onGo,
}: {
  prompts: ChatItem[];
  current: string | null;
  onGo: (id: string) => void;
}) {
  if (prompts.length < 3) return null;
  return (
    <nav
      aria-label="Messages in this thread"
      className="absolute top-3 right-1 bottom-3 hidden w-3 flex-col items-center justify-center gap-1 @[44rem]/thread:flex"
    >
      {prompts.map((item) => (
        <button
          key={item.id}
          type="button"
          title={item.text.slice(0, 160)}
          aria-label={`Go to: ${item.text.slice(0, 60)}`}
          onClick={() => onGo(item.id)}
          className={cn(
            "h-1 w-2.5 shrink rounded-full transition-colors",
            item.id === current
              ? "bg-foreground/70"
              : "bg-muted-foreground/30 hover:bg-muted-foreground/70",
          )}
        />
      ))}
    </nav>
  );
}
