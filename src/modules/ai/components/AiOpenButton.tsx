import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import { useShortcutLabel } from "@/modules/shortcuts";

/** The status bar's switch for the AI panel. */
export function AiOpenButton({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}) {
  const shortcut = useShortcutLabel("ai.toggle");
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={open}
      className={cn(
        "flex h-6 items-center gap-1.5 rounded-md border border-border/60 bg-card px-2 text-xs",
        "text-muted-foreground transition-colors hover:border-border hover:bg-accent hover:text-foreground",
        open && "border-border bg-accent text-foreground",
      )}
      title={open ? "Close AI agent" : "Open AI agent"}
    >
      <span>AI agent</span>
      {shortcut ? <Kbd className="h-4 min-w-4 px-1">{shortcut}</Kbd> : null}
    </button>
  );
}
