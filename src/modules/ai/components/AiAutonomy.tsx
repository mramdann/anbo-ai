import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { ArrowDown01Icon, Tick01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { AUTONOMY, type Autonomy } from "../lib/autonomy";
import { useChatStore } from "../store/chatStore";

const TONE: Record<Autonomy, string> = {
  ask: "text-muted-foreground",
  files: "text-amber-600 dark:text-amber-400",
  yolo: "text-destructive",
};

/** How much the conversation shown runs without asking: its own choice. */
export function AutonomyMenu() {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const level = useChatStore((s) => s.agentMeta.autonomy);
  const patch = useChatStore((s) => s.patchAgentMeta);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!sessionId}
          className={cn(
            "my-1 h-5.5 shrink-0 gap-1 rounded-md px-1.5 text-xs hover:bg-accent hover:text-foreground",
            TONE[level],
          )}
          title={`Approvals: ${AUTONOMY[level].hint}`}
        >
          {AUTONOMY[level].label}
          <HugeiconsIcon
            icon={ArrowDown01Icon}
            size={11}
            strokeWidth={2}
            className="opacity-70"
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <div className="px-2 pt-1.5 pb-1 text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          Approvals in this session
        </div>
        {(Object.keys(AUTONOMY) as Autonomy[]).map((id) => (
          <DropdownMenuItem
            key={id}
            onSelect={() => patch({ autonomy: id })}
            className={cn(
              "flex items-start gap-2 text-[12px]",
              id === level && "bg-accent/40",
            )}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className={id === "ask" ? undefined : TONE[id]}>
                {AUTONOMY[id].label}
              </span>
              <span className="text-[10.5px] text-muted-foreground">
                {AUTONOMY[id].hint}
              </span>
            </span>
            {id === level ? (
              <HugeiconsIcon
                icon={Tick01Icon}
                size={12}
                strokeWidth={2}
                className="mt-0.5 shrink-0 text-foreground"
              />
            ) : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Says, for as long as it holds, that this conversation runs things unasked. */
export function AutonomyStrip() {
  const level = useChatStore((s) => s.agentMeta.autonomy);
  const patch = useChatStore((s) => s.patchAgentMeta);
  if (level === "ask") return null;
  return (
    <div
      data-ai-autonomy={level}
      className="flex shrink-0 items-center gap-2 border-b border-border/40 bg-muted/40 px-3 py-1.5"
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          level === "yolo" ? "bg-destructive" : "bg-amber-500",
        )}
      />
      <span className="shrink-0 text-[11px] font-medium text-foreground">
        {AUTONOMY[level].label}
      </span>
      <span
        className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground"
        title={AUTONOMY[level].hint}
      >
        · {AUTONOMY[level].hint}
      </span>
      <button
        type="button"
        onClick={() => patch({ autonomy: "ask" })}
        className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        Ask again
      </button>
    </div>
  );
}
