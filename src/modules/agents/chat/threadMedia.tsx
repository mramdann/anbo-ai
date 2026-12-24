import { cn } from "@/lib/utils";
import {
  Cancel01Icon,
  File01Icon,
  FileEditIcon,
  MusicNote01Icon,
  PencilEdit01Icon,
  Video01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import { Lightbox, localImage } from "./ThreadRows";
import { fileName, mediaKindOf, mediaUrl, openFileRef } from "./threadFiles";

type Loaded = { url: string | null; error: string | null };

/** A media file's address on the asset protocol, once Rust let it through. */
export function useMediaUrl(path: string): Loaded {
  const [loaded, setLoaded] = useState<Loaded>({ url: null, error: null });
  useEffect(() => {
    let live = true;
    setLoaded({ url: null, error: null });
    mediaUrl(path).then(
      (url) => live && setLoaded({ url, error: null }),
      (error) => live && setLoaded({ url: null, error: String(error) }),
    );
    return () => {
      live = false;
    };
  }, [path]);
  return loaded;
}

/** A file named in the thread, as a chip that opens it in the editor. */
export function FileChip({
  path,
  name,
  note,
  className,
}: {
  path: string;
  name?: string;
  note?: string | null;
  className?: string;
}) {
  const kind = mediaKindOf(path);
  const icon =
    kind === "video"
      ? Video01Icon
      : kind === "audio"
        ? MusicNote01Icon
        : File01Icon;
  return (
    <button
      type="button"
      title={note ? `${path} (${note})` : `Open ${path}`}
      onClick={() => void openFileRef({ path, line: null })}
      className={cn(
        "inline-flex max-w-64 items-center gap-1 rounded-md border border-border/60 bg-card/50 px-1.5 py-0.5 align-middle text-chrome text-muted-foreground hover:bg-accent hover:text-foreground",
        className,
      )}
    >
      <HugeiconsIcon icon={icon} size={12} className="shrink-0" />
      <span className="truncate">{name || fileName(path)}</span>
      {note ? (
        <span className="shrink-0 text-muted-foreground/70">· {note}</span>
      ) : null}
    </button>
  );
}

function OpenInEditor({ path }: { path: string }) {
  return (
    <button
      type="button"
      onClick={() => void openFileRef({ path, line: null })}
      title={`Open ${path} in the editor`}
      className="inline-flex min-w-0 items-center gap-1 text-note text-muted-foreground hover:text-foreground"
    >
      <HugeiconsIcon icon={FileEditIcon} size={11} className="shrink-0" />
      <span className="truncate">{fileName(path)}</span>
    </button>
  );
}

/**
 * An image, a video or a sound file shown in place: in a reply, where the
 * agent wrote it as an image, or in a message the user sent with it. A file
 * the page may not show (gone, or outside the folders Anbo has open) stays a
 * chip, which says why; a `quiet` one, which the text names already, shows
 * nothing then, nor while it loads. All of it is inline, a player as wide as
 * the row: a line break after a block would leave an empty row.
 */
export function LocalMedia({
  path,
  name,
  small = false,
  quiet = false,
}: {
  path: string;
  name?: string;
  small?: boolean;
  quiet?: boolean;
}) {
  const kind = mediaKindOf(path) ?? "image";
  const { url, error } = useMediaUrl(path);
  const [open, setOpen] = useState(false);
  if (error) {
    if (quiet) return null;
    return <FileChip path={path} name={name} note="cannot show it here" />;
  }
  const frame = small ? "max-h-60 max-w-xs" : "max-h-80 max-w-full";
  if (!url) {
    if (quiet) return null;
    return (
      <span
        className={cn(
          "my-1 inline-block max-w-full animate-pulse rounded-md bg-muted/40 align-top",
          kind === "audio" ? "h-9 w-64" : "h-32 w-48",
        )}
      />
    );
  }
  if (kind === "video") {
    return (
      <span className="my-1 inline-flex w-full flex-col items-start gap-0.5 align-top">
        {/* biome-ignore lint/a11y/useMediaCaption: the agent's or the user's own file, with no captions to offer */}
        <video
          src={url}
          controls
          preload="metadata"
          className={cn("rounded-md border border-border/60 bg-black", frame)}
        />
        <OpenInEditor path={path} />
      </span>
    );
  }
  if (kind === "audio") {
    return (
      <span className="my-1 inline-flex w-full flex-wrap items-center gap-2 align-top">
        {/* biome-ignore lint/a11y/useMediaCaption: as above */}
        <audio
          src={url}
          controls
          preload="metadata"
          className="h-9 max-w-full"
        />
        <OpenInEditor path={path} />
      </span>
    );
  }
  return (
    <span className="my-1 inline-block max-w-full align-top">
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={`Open ${name || fileName(path)}`}
        className="block max-w-full rounded-md"
      >
        <img
          src={url}
          alt={name ?? ""}
          loading="lazy"
          className={cn(
            "rounded-md border border-border/60 object-contain",
            frame,
          )}
        />
      </button>
      {open ? (
        <Lightbox
          ids={[localImage(path)]}
          at={0}
          onAt={() => {}}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </span>
  );
}

/**
 * An image waiting in the message box, as T3 shows one: a thumbnail that
 * opens large, with its remove button on hover. One the page may not show
 * stays the chip it is given.
 */
const ImageAnnotator = lazy(() =>
  import("./ImageAnnotator").then((m) => ({ default: m.ImageAnnotator })),
);

export function AttachmentThumb({
  path,
  name,
  onRemove,
  onDrawn,
  fallback,
}: {
  path: string;
  name: string;
  onRemove: () => void;
  /** The drawing saved over the image, as a new PNG to put in its place. */
  onDrawn?: (png: Blob) => Promise<void>;
  fallback: ReactNode;
}) {
  const { url, error } = useMediaUrl(path);
  const [open, setOpen] = useState(false);
  const [drawing, setDrawing] = useState(false);
  if (error) return fallback;
  return (
    <span className="group/thumb relative inline-block size-12 shrink-0">
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={`${name} (click to see it large)`}
        className="block size-full overflow-hidden rounded-md border border-border/60 bg-muted/40 hover:border-border"
      >
        {url ? (
          <img src={url} alt="" className="size-full object-cover" />
        ) : null}
      </button>
      <button
        type="button"
        aria-label={`Remove ${name}`}
        onClick={onRemove}
        className="-top-1.5 -right-1.5 absolute grid size-4 place-items-center rounded-full border border-border bg-popover text-muted-foreground opacity-0 shadow-sm hover:text-foreground focus-visible:opacity-100 group-hover/thumb:opacity-100"
      >
        <HugeiconsIcon icon={Cancel01Icon} size={9} />
      </button>
      {onDrawn && url ? (
        <button
          type="button"
          aria-label={`Draw on ${name}`}
          title="Draw on it"
          onClick={() => setDrawing(true)}
          className="-bottom-1.5 -right-1.5 absolute grid size-4 place-items-center rounded-full border border-border bg-popover text-muted-foreground opacity-0 shadow-sm hover:text-foreground focus-visible:opacity-100 group-hover/thumb:opacity-100"
        >
          <HugeiconsIcon icon={PencilEdit01Icon} size={9} />
        </button>
      ) : null}
      {drawing && url && onDrawn ? (
        <Suspense fallback={null}>
          <ImageAnnotator
            url={url}
            name={name}
            onSave={onDrawn}
            onClose={() => setDrawing(false)}
          />
        </Suspense>
      ) : null}
      {open ? (
        <Lightbox
          ids={[localImage(path)]}
          at={0}
          onAt={() => {}}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </span>
  );
}
