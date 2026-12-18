import { create } from "zustand";

/**
 * Review comments on diff lines (round 177), as T3 collects them: each one a
 * chip in the thread's message box until the message goes, then written into
 * it ahead of what the user typed. Round 178 adds T3's other context chips:
 * a terminal excerpt and a file excerpt, picked from a selection.
 */

export type ContextKind = "review" | "terminal" | "file";

export type ReviewComment = {
  id: string;
  /** "review" when absent. */
  kind?: ContextKind;
  /** The file; for a terminal excerpt, the terminal's name. */
  path: string;
  /** "12" or "12-18". */
  span: string;
  side: "new" | "old";
  /** The lines, each with its diff mark. */
  excerpt: string;
  comment: string;
};

const NONE: ReviewComment[] = [];

export const useReviewComments = create<{
  comments: Record<number, ReviewComment[]>;
  add: (leafId: number, comment: Omit<ReviewComment, "id">) => void;
  remove: (leafId: number, id: string) => void;
  clear: (leafId: number) => void;
}>((set) => ({
  comments: {},
  add: (leafId, comment) =>
    set((s) => ({
      comments: {
        ...s.comments,
        [leafId]: [
          ...(s.comments[leafId] ?? NONE),
          { ...comment, id: crypto.randomUUID() },
        ],
      },
    })),
  remove: (leafId, id) =>
    set((s) => ({
      comments: {
        ...s.comments,
        [leafId]: (s.comments[leafId] ?? NONE).filter((c) => c.id !== id),
      },
    })),
  clear: (leafId) =>
    set((s) => {
      if (!s.comments[leafId]?.length) return s;
      const { [leafId]: _, ...rest } = s.comments;
      return { comments: rest };
    }),
}));

export function useLeafReviewComments(leafId: number): ReviewComment[] {
  return useReviewComments((s) => s.comments[leafId] ?? NONE);
}

/** "src/app.ts:12-18" or "src/app.ts:4 (removed)". */
export function reviewLabel(comment: ReviewComment): string {
  if (comment.kind === "terminal") return `Terminal: ${comment.path}`;
  const where = comment.span ? `:${comment.span}` : "";
  return `${comment.path}${where}${comment.side === "old" ? " (removed)" : ""}`;
}

/** The language a file excerpt's fence names, from its extension. */
export function fenceLanguage(path: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : "";
}

/** A fence the excerpt cannot close early. */
function fenceFor(text: string): string {
  let fence = "```";
  while (text.includes(fence)) fence += "`";
  return fence;
}

/** The comments as the agent reads them, then the user's own words. */
export function withReviews(message: string, chips: ReviewComment[]): string {
  if (!chips.length) return message;
  const comments = chips.filter((chip) => (chip.kind ?? "review") === "review");
  const excerpts = chips
    .filter((chip) => chip.kind === "terminal" || chip.kind === "file")
    .map((chip) => {
      const fence = fenceFor(chip.excerpt);
      const head =
        chip.kind === "terminal"
          ? `Terminal excerpt (${chip.path}):`
          : `File excerpt, ${reviewLabel(chip)}:`;
      const lang = chip.kind === "file" ? fenceLanguage(chip.path) : "text";
      return [head, `${fence}${lang}`, chip.excerpt, fence, chip.comment.trim()]
        .filter(Boolean)
        .join("\n");
    });
  const parts = [...excerpts];
  if (comments.length) parts.push(reviewBlock(comments));
  const context = parts.join("\n\n");
  return message ? `${context}\n\n${message}` : context;
}

function reviewBlock(comments: ReviewComment[]): string {
  const blocks = comments.map((comment) => {
    const fence = comment.excerpt.includes("```") ? "~~~" : "```";
    return [
      `${reviewLabel(comment)}`,
      `${fence}diff`,
      comment.excerpt,
      fence,
      comment.comment.trim(),
    ]
      .filter(Boolean)
      .join("\n");
  });
  const head = comments.length === 1 ? "Review comment:" : "Review comments:";
  return `${head}\n\n${blocks.join("\n\n")}`;
}
