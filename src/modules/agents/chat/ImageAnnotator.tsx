import { cn } from "@/lib/utils";
import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  Eraser01Icon,
  PencilEdit01Icon,
  SquareIcon,
  TextIcon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

/**
 * Drawing on an image before it is sent (round 178), as T3's composer has
 * it: pen, arrow, box and text in a few colours, an eraser that takes away
 * what it touches, and undo. Saved as a new PNG at the image's own size.
 */

type Point = { x: number; y: number };
type Tool = "pen" | "arrow" | "box" | "text" | "eraser";
type Mark =
  | { kind: "pen"; color: string; points: Point[] }
  | { kind: "arrow"; color: string; from: Point; to: Point }
  | { kind: "box"; color: string; from: Point; to: Point }
  | { kind: "text"; color: string; at: Point; text: string };

const COLORS = [
  "#ef4444",
  "#f59e0b",
  "#22c55e",
  "#3b82f6",
  "#ffffff",
  "#111111",
];
const TOOLS: {
  tool: Tool;
  label: string;
  key: string;
  icon: typeof TextIcon;
}[] = [
  { tool: "pen", label: "Pen", key: "D", icon: PencilEdit01Icon },
  { tool: "arrow", label: "Arrow", key: "A", icon: ArrowUpRight01Icon },
  { tool: "box", label: "Box", key: "R", icon: SquareIcon },
  { tool: "text", label: "Text", key: "T", icon: TextIcon },
  { tool: "eraser", label: "Eraser", key: "E", icon: Eraser01Icon },
];

/** Marks are kept in the image's own pixels; `unit` is a line's width. */
function draw(context: CanvasRenderingContext2D, marks: Mark[], unit: number) {
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const mark of marks) {
    context.strokeStyle = mark.color;
    context.fillStyle = mark.color;
    context.lineWidth = unit;
    if (mark.kind === "pen") {
      context.beginPath();
      for (const [at, point] of mark.points.entries()) {
        if (at) context.lineTo(point.x, point.y);
        else context.moveTo(point.x, point.y);
      }
      if (mark.points.length === 1)
        context.lineTo(mark.points[0].x + 0.1, mark.points[0].y);
      context.stroke();
    } else if (mark.kind === "box") {
      context.strokeRect(
        Math.min(mark.from.x, mark.to.x),
        Math.min(mark.from.y, mark.to.y),
        Math.abs(mark.to.x - mark.from.x),
        Math.abs(mark.to.y - mark.from.y),
      );
    } else if (mark.kind === "arrow") {
      const angle = Math.atan2(
        mark.to.y - mark.from.y,
        mark.to.x - mark.from.x,
      );
      const head = unit * 4;
      context.beginPath();
      context.moveTo(mark.from.x, mark.from.y);
      context.lineTo(mark.to.x, mark.to.y);
      context.stroke();
      context.beginPath();
      context.moveTo(mark.to.x, mark.to.y);
      context.lineTo(
        mark.to.x - head * Math.cos(angle - Math.PI / 7),
        mark.to.y - head * Math.sin(angle - Math.PI / 7),
      );
      context.lineTo(
        mark.to.x - head * Math.cos(angle + Math.PI / 7),
        mark.to.y - head * Math.sin(angle + Math.PI / 7),
      );
      context.closePath();
      context.fill();
    } else {
      context.font = `600 ${unit * 7}px system-ui, sans-serif`;
      context.textBaseline = "top";
      context.lineWidth = unit * 1.2;
      context.strokeStyle = mark.color === "#111111" ? "#ffffff" : "#000000";
      context.strokeText(mark.text, mark.at.x, mark.at.y);
      context.fillText(mark.text, mark.at.x, mark.at.y);
    }
  }
}

function nearSegment(point: Point, a: Point, b: Point, reach: number) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const t = length
    ? Math.max(
        0,
        Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length),
      )
    : 0;
  return (
    Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy)) <= reach
  );
}

/** Whether the eraser at `point` touches the mark. */
export function touches(mark: Mark, point: Point, reach: number): boolean {
  if (mark.kind === "pen")
    return mark.points.some((p, at) =>
      nearSegment(point, mark.points[Math.max(0, at - 1)], p, reach),
    );
  if (mark.kind === "arrow")
    return nearSegment(point, mark.from, mark.to, reach);
  if (mark.kind === "box") {
    const corners = [
      mark.from,
      { x: mark.to.x, y: mark.from.y },
      mark.to,
      { x: mark.from.x, y: mark.to.y },
    ];
    return corners.some((corner, at) =>
      nearSegment(point, corner, corners[(at + 1) % 4], reach),
    );
  }
  const width = mark.text.length * reach * 2;
  return (
    point.x >= mark.at.x - reach &&
    point.x <= mark.at.x + width &&
    point.y >= mark.at.y - reach &&
    point.y <= mark.at.y + reach * 4
  );
}

export function ImageAnnotator({
  url,
  name,
  onSave,
  onClose,
}: {
  url: string;
  name: string;
  onSave: (png: Blob) => Promise<void>;
  onClose: () => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [image, setImage] = useState<ImageBitmap | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [tool, setTool] = useState<Tool>("pen");
  const [color, setColor] = useState(COLORS[0]);
  const [typing, setTyping] = useState<{ at: Point; text: string } | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  const drawing = useRef<Mark | null>(null);
  const [, redraw] = useState(0);

  useEffect(() => {
    let live = true;
    fetch(url)
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.blob();
      })
      .then((blob) => createImageBitmap(blob))
      .then((bitmap) => {
        if (live) setImage(bitmap);
        else bitmap.close();
      })
      .catch((error) => live && setFailed(String(error)));
    return () => {
      live = false;
    };
  }, [url]);

  const unit = image
    ? Math.max(2, Math.round(Math.max(image.width, image.height) / 400))
    : 3;

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element || !image) return;
    element.width = image.width;
    element.height = image.height;
    const context = element.getContext("2d");
    if (!context) return;
    context.drawImage(image, 0, 0);
    draw(context, drawing.current ? [...marks, drawing.current] : marks, unit);
    if (typing)
      draw(
        context,
        [{ kind: "text", color, at: typing.at, text: `${typing.text}|` }],
        unit,
      );
  });

  const pointOf = (event: { clientX: number; clientY: number }): Point => {
    const element = canvas.current;
    if (!element) return { x: 0, y: 0 };
    const box = element.getBoundingClientRect();
    return {
      x: ((event.clientX - box.left) / box.width) * element.width,
      y: ((event.clientY - box.top) / box.height) * element.height,
    };
  };

  const finishText = () => {
    if (typing?.text.trim())
      setMarks((list) => [
        ...list,
        { kind: "text", color, at: typing.at, text: typing.text },
      ]);
    setTyping(null);
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (typing) {
        if (event.key === "Escape") setTyping(null);
        else if (event.key === "Enter") finishText();
        else if (event.key === "Backspace")
          setTyping((t) => (t ? { ...t, text: t.text.slice(0, -1) } : t));
        else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey)
          setTyping((t) => (t ? { ...t, text: t.text + event.key } : t));
        else return;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        setMarks((list) => list.slice(0, -1));
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const picked = TOOLS.find((t) => t.key === event.key.toUpperCase());
      if (picked) {
        event.preventDefault();
        setTool(picked.tool);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const save = () => {
    const element = canvas.current;
    if (!element || saving) return;
    finishText();
    setSaving(true);
    requestAnimationFrame(() =>
      element.toBlob((blob) => {
        if (!blob) {
          setSaving(false);
          setFailed("The drawing could not be saved");
          return;
        }
        void onSave(blob).then(
          () => onClose(),
          (error) => {
            setSaving(false);
            setFailed(String(error));
          },
        );
      }, "image/png"),
    );
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Draw on ${name}`}
      className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-2 bg-black/70 p-6"
    >
      <div className="flex items-center gap-1 rounded-lg border border-border bg-popover p-1 text-chrome shadow-lg">
        {TOOLS.map((item) => (
          <button
            key={item.tool}
            type="button"
            title={`${item.label} (${item.key})`}
            aria-pressed={tool === item.tool}
            onClick={() => setTool(item.tool)}
            className={cn(
              "grid size-7 place-items-center rounded-md hover:bg-accent",
              tool === item.tool && "bg-accent text-foreground",
            )}
          >
            <HugeiconsIcon icon={item.icon} size={15} />
          </button>
        ))}
        <span className="mx-1 h-5 w-px bg-border" />
        {COLORS.map((value) => (
          <button
            key={value}
            type="button"
            aria-label={`Colour ${value}`}
            aria-pressed={color === value}
            onClick={() => setColor(value)}
            className={cn(
              "size-5 rounded-full border border-border/70",
              color === value &&
                "ring-2 ring-primary ring-offset-1 ring-offset-popover",
            )}
            style={{ background: value }}
          />
        ))}
        <span className="mx-1 h-5 w-px bg-border" />
        <button
          type="button"
          title="Undo (Ctrl+Z)"
          disabled={!marks.length}
          onClick={() => setMarks((list) => list.slice(0, -1))}
          className="grid size-7 place-items-center rounded-md hover:bg-accent disabled:opacity-40"
        >
          <HugeiconsIcon icon={Undo02Icon} size={15} />
        </button>
        <button
          type="button"
          onClick={save}
          disabled={!image || saving || (!marks.length && !typing)}
          className="ml-1 rounded-md bg-primary px-2.5 py-1 text-primary-foreground disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save"}
        </button>
        <button
          type="button"
          aria-label="Close without saving"
          onClick={onClose}
          className="grid size-7 place-items-center rounded-md hover:bg-accent"
        >
          <HugeiconsIcon icon={Cancel01Icon} size={14} />
        </button>
      </div>
      {failed ? (
        <p className="rounded-md bg-popover px-3 py-1.5 text-chrome text-destructive">
          {failed}
        </p>
      ) : null}
      {image ? (
        <canvas
          ref={canvas}
          className={cn(
            "max-h-[calc(100vh-8rem)] max-w-full rounded-md object-contain shadow-2xl",
            tool === "text" ? "cursor-text" : "cursor-crosshair",
          )}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            const point = pointOf(event);
            if (tool === "text") {
              finishText();
              setTyping({ at: point, text: "" });
              return;
            }
            event.currentTarget.setPointerCapture(event.pointerId);
            if (tool === "eraser") {
              setMarks((list) =>
                list.filter((mark) => !touches(mark, point, unit * 4)),
              );
              drawing.current = null;
              return;
            }
            drawing.current =
              tool === "pen"
                ? { kind: "pen", color, points: [point] }
                : tool === "arrow"
                  ? { kind: "arrow", color, from: point, to: point }
                  : { kind: "box", color, from: point, to: point };
            redraw((n) => n + 1);
          }}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const point = pointOf(event);
            if (tool === "eraser") {
              setMarks((list) =>
                list.filter((mark) => !touches(mark, point, unit * 4)),
              );
              return;
            }
            const mark = drawing.current;
            if (!mark) return;
            if (mark.kind === "pen") mark.points.push(point);
            else if (mark.kind !== "text") mark.to = point;
            redraw((n) => n + 1);
          }}
          onPointerUp={() => {
            const mark = drawing.current;
            drawing.current = null;
            if (mark) setMarks((list) => [...list, mark]);
          }}
        />
      ) : failed ? null : (
        <p className="text-chrome text-white/80">Opening the image…</p>
      )}
    </div>,
    document.body,
  );
}
