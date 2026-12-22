import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  type FileRef,
  localFileRef,
  openFileRef,
} from "@/modules/agents/chat/threadFiles";
import { openLink } from "@/modules/browser/openLink";
import { useState } from "react";
import { toast } from "sonner";
import type { LinkSafetyModalProps } from "streamdown";

type LinkTarget =
  | { kind: "address"; url: string }
  | { kind: "file"; file: FileRef };

// What openLink can hand on: a tab takes the first two, the system the rest.
const OPENABLE = /^(https?|mailto|tel):/i;
const FULL_PATH = /^([A-Za-z]:[\\/]|[\\/~])/;

/**
 * What a link in a message or a Markdown file leads to: an address, or a file
 * whose relative path starts from `folder`. Null for what Anbo cannot open,
 * such as an anchor in the text or a relative path with no folder to go by.
 */
export function linkTarget(
  url: string,
  folder: string | null,
): LinkTarget | null {
  if (OPENABLE.test(url)) return { kind: "address", url };
  const file = localFileRef(url, folder);
  return file && FULL_PATH.test(file.path) ? { kind: "file", file } : null;
}

export function LinkDialog({
  url,
  isOpen,
  onClose,
  onConfirm,
  folder,
}: LinkSafetyModalProps & { folder: string | null }) {
  const [copied, setCopied] = useState(false);
  const target = linkTarget(url, folder);

  const open = () => {
    if (target?.kind === "file") {
      void openFileRef(target.file);
    } else if (__ANBO_REMOTE__) {
      // A page in a real browser: Streamdown's own window.open works there.
      onConfirm();
    } else {
      openLink(url).catch((error) => toast.error(String(error)));
    }
  };

  return (
    <AlertDialog open={isOpen} onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {target?.kind === "file"
              ? "Open this file?"
              : target
                ? "Open this link?"
                : "Anbo can't open this link"}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="max-h-32 w-full select-text overflow-y-auto break-all rounded-md bg-muted p-3 text-left font-mono text-xs">
              {target?.kind === "file" ? target.file.path : url}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button
            variant="ghost"
            className="sm:mr-auto"
            onClick={() =>
              navigator.clipboard.writeText(url).then(
                () => setCopied(true),
                (error) => toast.error(String(error)),
              )
            }
          >
            {copied ? "Copied" : "Copy"}
          </Button>
          <AlertDialogCancel>{target ? "Cancel" : "Close"}</AlertDialogCancel>
          {target ? (
            <AlertDialogAction onClick={open}>
              {target.kind === "file" ? "Open file" : "Open link"}
            </AlertDialogAction>
          ) : null}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
