import { describe, expect, it } from "vitest";
import {
  type ReviewComment,
  reviewLabel,
  useReviewComments,
  withReviews,
} from "./reviewComments";

const comment = (extra: Partial<ReviewComment> = {}): ReviewComment => ({
  id: "1",
  path: "src/app.ts",
  span: "2-3",
  side: "new",
  excerpt: "+const b = 3;\n+const c = 4;",
  comment: "Make these constants.",
  ...extra,
});

describe("review comments", () => {
  it("goes ahead of the message, with its lines", () => {
    expect(withReviews("Thanks!", [comment()])).toBe(
      "Review comment:\n\nsrc/app.ts:2-3\n```diff\n+const b = 3;\n+const c = 4;\n```\nMake these constants.\n\nThanks!",
    );
    expect(withReviews("Only this", [])).toBe("Only this");
  });

  it("stands alone without a message, and fences around backticks", () => {
    const sent = withReviews("", [
      comment({ excerpt: "+```js", comment: "" }),
      comment({ path: "b.md", span: "4", side: "old", excerpt: "-x" }),
    ]);
    expect(sent.startsWith("Review comments:")).toBe(true);
    expect(sent).toContain("~~~diff\n+```js\n~~~");
    expect(sent).toContain("b.md:4 (removed)");
    expect(sent.endsWith("Make these constants.")).toBe(true);
  });

  it("names its place", () => {
    expect(reviewLabel(comment({ span: "" }))).toBe("src/app.ts");
  });

  it("keeps each thread's comments apart", () => {
    const store = useReviewComments.getState();
    store.add(1, comment());
    store.add(2, comment({ path: "other.ts" }));
    const first = useReviewComments.getState().comments[1];
    expect(first).toHaveLength(1);
    store.remove(1, first[0].id);
    expect(useReviewComments.getState().comments[1]).toEqual([]);
    store.clear(2);
    expect(useReviewComments.getState().comments[2]).toBeUndefined();
  });
});
