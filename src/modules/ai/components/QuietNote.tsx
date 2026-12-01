import { useChatStore } from "../store/chatStore";

/**
 * The line under a run that has heard nothing from its provider for a minute
 * or more (`lib/quiet.ts`). It stands still, and it ends nothing: a slow
 * model answers in the end, and Stop is where it always is.
 */
export function QuietNote() {
  const minutes = useChatStore((s) => s.agentMeta.quietMinutes);
  if (minutes === null) return null;
  return (
    <div
      data-ai-quiet
      role="status"
      className="flex items-start gap-2 text-xs text-muted-foreground"
    >
      <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500" />
      <span>
        No data from the model for {minutes} min. It may still answer; Stop
        ends the wait.
      </span>
    </div>
  );
}
