import { cn } from "@/lib/utils";
import { useShortcutLabel } from "@/modules/shortcuts";
import { AiMagicIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { busyLabel } from "../lib/quiet";
import { useChatStore } from "../store/chatStore";
import { BusySpinner } from "./BusySpinner";

/**
 * The title bar's switch for the built-in AI agent's panel. While the agent
 * works, the spinner stands in for the icon and the tooltip says what it
 * does; a failed run leaves a red dot until the panel is opened.
 */
export function AiOpenButton({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}) {
  const shortcut = useShortcutLabel("ai.toggle");
  const meta = useChatStore((s) => s.agentMeta);
  const busy = meta.status === "thinking" || meta.status === "streaming";
  const failed = meta.status === "error";
  const name = open ? "Close AI agent" : "Open AI agent";
  const state = busy
    ? busyLabel(meta.step, meta.quietMinutes)
    : failed
      ? (meta.error ?? "Error")
      : null;
  const title = [name, shortcut, state].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={open}
      aria-label={name}
      title={title}
      className={cn(
        "relative flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
        open && "bg-accent text-foreground",
      )}
    >
      {busy ? (
        <BusySpinner className="size-3.5" />
      ) : (
        <HugeiconsIcon icon={AiMagicIcon} size={15} strokeWidth={1.75} />
      )}
      {failed ? (
        <span className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-destructive" />
      ) : null}
    </button>
  );
}
