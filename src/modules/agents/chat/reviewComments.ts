import { create } from "zustand";

/**
 * Review comments on diff lines (round 177), as T3 collects them: each one a
 * chip in the thread's message box until the message goes, then written into
 * it ahead of what the user typed.
 */

export type ReviewComment = {
  id: string;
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
  const where = comment.span ? `:${comment.span}` : "";
  return `${comment.path}${where}${comment.side === "old" ? " (removed)" : ""}`;
}

/** The comments as the agent reads them, then the user's own words. */
export function withReviews(
  message: string,
  comments: ReviewComment[],
): string {
  if (!comments.length) return message;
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
  const review = `${head}\n\n${blocks.join("\n\n")}`;
  return message ? `${review}\n\n${message}` : review;
}
