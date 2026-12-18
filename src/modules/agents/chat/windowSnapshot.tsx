import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { type IpcBytes, ipcBytes } from "@/lib/ipcBytes";
import { Camera01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";
import { type Attachment, saveAttachment } from "./threadInput";

/**
 * SnapShot (round 178), as T3 has it: another app's window as a picture,
 * with the text Windows reads in it, attached to a thread's message.
 */

export type SnapshotWindow = { id: number; title: string; app: string };

function fileSafe(text: string, limit = 60) {
  const clean = text
    .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

async function toPng(bytes: ArrayBuffer): Promise<Blob> {
  const view = new DataView(bytes);
  const width = view.getUint32(0, true);
  const height = view.getUint32(4, true);
  const pixels = new Uint8ClampedArray(bytes, 8, width * height * 4);
  const rgba = new Uint8ClampedArray(pixels.length);
  for (let at = 0; at < pixels.length; at += 4) {
    rgba[at] = pixels[at + 2];
    rgba[at + 1] = pixels[at + 1];
    rgba[at + 2] = pixels[at];
    rgba[at + 3] = 255;
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no canvas to draw the snapshot on");
  context.putImageData(new ImageData(rgba, width, height), 0, 0);
  return await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (blob) =>
        blob
          ? resolve(blob)
          : reject(new Error("the snapshot could not be saved")),
      "image/png",
    ),
  );
}

/** The window's picture, and its text when Windows reads any. */
export async function snapshotWindow(
  target: SnapshotWindow,
): Promise<Attachment[]> {
  const name = fileSafe(
    `${target.app ? `${target.app} - ` : ""}${target.title}`,
  );
  const [picture, text] = await Promise.all([
    invoke<IpcBytes>("anbo_snapshot_window", { id: target.id }),
    invoke<string>("anbo_snapshot_text", { id: target.id }).catch(() => ""),
  ]);
  const png = await toPng(ipcBytes(picture));
  const files = [await saveAttachment(png, `${name}.png`)];
  if (text.trim())
    files.push(
      await saveAttachment(
        new Blob(
          [`Text in the window "${target.title}" (${target.app}):\n\n${text}`],
          {
            type: "text/plain",
          },
        ),
        `${name} (text).txt`,
      ),
    );
  return files;
}

/** The message box's button: a list of windows, one taken when picked. */
export function SnapshotButton({
  onFiles,
  onError,
}: {
  onFiles: (files: Attachment[]) => void;
  onError: (message: string) => void;
}) {
  const [windows, setWindows] = useState<SnapshotWindow[] | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <DropdownMenu
      onOpenChange={(open) => {
        if (!open) return;
        setWindows(null);
        void invoke<SnapshotWindow[]>("anbo_snapshot_windows").then(
          setWindows,
          (error) => {
            setWindows([]);
            onError(String(error));
          },
        );
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Snapshot a window"
          title="Snapshot a window: its picture and text (Ctrl+Alt+Shift+S takes the window in front)"
          disabled={busy}
          className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <HugeiconsIcon icon={Camera01Icon} size={15} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="top"
        className="panel-scrollbar max-h-80 w-80 overflow-y-auto"
      >
        <DropdownMenuLabel className="text-note text-muted-foreground">
          Snapshot a window
        </DropdownMenuLabel>
        {windows === null ? (
          <DropdownMenuItem disabled>Listing windows…</DropdownMenuItem>
        ) : windows.length === 0 ? (
          <DropdownMenuItem disabled>
            No other windows are open
          </DropdownMenuItem>
        ) : (
          windows.map((item) => (
            <DropdownMenuItem
              key={item.id}
              onSelect={() => {
                setBusy(true);
                void snapshotWindow(item)
                  .then(onFiles, (error) =>
                    onError(`Snapshot failed: ${String(error)}`),
                  )
                  .finally(() => setBusy(false));
              }}
              className="flex min-w-0 flex-col items-start gap-0"
            >
              <span className="w-full truncate text-chrome">{item.title}</span>
              {item.app ? (
                <span className="text-note text-muted-foreground">
                  {item.app}
                </span>
              ) : null}
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
