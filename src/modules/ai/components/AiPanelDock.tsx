import { useCallback, useLayoutEffect, useRef } from "react";
import {
  clampPanelWidth,
  draggedPanelWidth,
  loadPanelWidth,
  PANEL_DEFAULT_WIDTH,
  PANEL_KEY_STEP,
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
  PANEL_WIDTH_VAR,
  savePanelWidth,
} from "../lib/panelWidth";
import type { AiPanelProps } from "./AiPanel";
import { AiPanel } from "./lazy";

/**
 * The AI panel's place at the right of the workspace. It is mounted only while
 * the panel is open, and its content is a chunk of its own. The width goes
 * straight to the DOM, so an answer streaming in the panel re-renders nothing
 * here and a drag re-renders nothing at all.
 */
export function AiPanelDock(props: AiPanelProps) {
  const ref = useRef<HTMLElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  // What the user chose, and what fits right now: a narrow window takes from
  // the second only, so the panel is as wide as chosen again once it can be.
  const chosen = useRef(PANEL_DEFAULT_WIDTH);
  const shown = useRef(0);
  const frame = useRef(0);

  const rowWidth = () =>
    ref.current?.parentElement?.clientWidth ?? window.innerWidth;

  const show = useCallback((width: number) => {
    shown.current = width;
    if (ref.current) ref.current.style.width = `${width}px`;
    handleRef.current?.setAttribute("aria-valuenow", String(width));
    document.documentElement.style.setProperty(PANEL_WIDTH_VAR, `${width}px`);
  }, []);

  const choose = useCallback(
    (width: number) => {
      chosen.current = width;
      show(width);
      savePanelWidth(width);
    },
    [show],
  );

  useLayoutEffect(() => {
    chosen.current = loadPanelWidth();
    const fit = () => show(clampPanelWidth(chosen.current, rowWidth()));
    fit();
    window.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("resize", fit);
      if (frame.current) cancelAnimationFrame(frame.current);
      document.documentElement.style.removeProperty(PANEL_WIDTH_VAR);
    };
  }, [show]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const el = ref.current;
    if (!el) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const start = shown.current;
    // Content zoom: the pointer moves in screen pixels, the panel in zoomed ones.
    const scale =
      el.offsetWidth > 0 ? el.getBoundingClientRect().width / el.offsetWidth : 1;
    let next = start;
    handle.setPointerCapture(pointerId);
    document.body.style.userSelect = "none";

    const onMove = (ev: PointerEvent) => {
      next = draggedPanelWidth(start, ev.clientX - startX, scale, rowWidth());
      if (frame.current) return;
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        show(next);
      });
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      handle.releasePointerCapture(pointerId);
      document.body.style.userSelect = "";
      choose(next);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const step = e.key === "ArrowLeft" ? PANEL_KEY_STEP : -PANEL_KEY_STEP;
    choose(clampPanelWidth(shown.current + step, rowWidth()));
  };

  return (
    <aside
      ref={ref}
      data-ai-panel
      aria-label="AI agent"
      className="no-scrollbar-deep flex h-full min-h-0 shrink-0 bg-card text-[12px]"
    >
      {/* biome-ignore lint/a11y/useSemanticElements: a draggable separator, as the sidebar's */}
      <div
        ref={handleRef}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize AI panel"
        aria-valuemin={PANEL_MIN_WIDTH}
        aria-valuemax={PANEL_MAX_WIDTH}
        aria-valuenow={PANEL_DEFAULT_WIDTH}
        tabIndex={0}
        data-slot="resizable-handle"
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        // Above the panel's own layers: the plan review (z-10) lay over the
        // half of the grip that reaches into the panel, its middle included.
        className="relative z-20 flex w-px shrink-0 cursor-col-resize touch-none items-center justify-center bg-border ring-offset-background after:absolute after:inset-y-0 after:left-1/2 after:w-1 after:-translate-x-1/2 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-hidden"
      >
        <div className="z-10 flex h-6 w-1 shrink-0 rounded-lg bg-border" />
      </div>
      <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <AiPanel {...props} />
      </div>
    </aside>
  );
}
