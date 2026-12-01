/**
 * The unsent command a leaf keeps when its input lets go of it: the editor's
 * own text while the editor is there. When it is gone already (the whole bar
 * unmounts as another kind of tab comes in front, and the editor is cleaned
 * up before the leaf's own cleanup runs), what was last typed into it. Read
 * as empty then, a half-typed command was lost at every such switch.
 */
export function draftOnLeave(
  editorText: string | undefined,
  lastTyped: string,
): string {
  return editorText ?? lastTyped;
}
