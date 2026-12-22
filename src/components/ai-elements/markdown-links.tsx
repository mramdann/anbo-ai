import { lazy, Suspense } from "react";
import type { LinkSafetyConfig } from "streamdown";

const LinkDialog = lazy(() =>
  import("./link-dialog").then((module) => ({ default: module.LinkDialog })),
);

/**
 * Asks before a Markdown link opens, as Streamdown does, but with Anbo's own
 * dialog: Streamdown's ends in window.open, and the app window opens nothing
 * for that. `folder` is where a relative path in the text starts from; it is
 * asked when a link is pressed.
 */
export function askBeforeOpening(
  folder: () => string | null,
): LinkSafetyConfig {
  return {
    enabled: true,
    renderModal: (props) =>
      props.isOpen ? (
        <Suspense fallback={null}>
          <LinkDialog {...props} folder={folder()} />
        </Suspense>
      ) : null,
  };
}
