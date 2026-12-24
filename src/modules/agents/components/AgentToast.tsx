import { shortcutLabel } from "@/modules/shortcuts";
import { toast } from "sonner";
import { AgentIcon } from "../lib/agentIcon";
import type { AttentionSoundId } from "../lib/attentionSound";
import { displayAgent } from "../lib/format";

type AgentToastArgs = {
  agent: string;
  title: string;
  body?: string;
  workspace?: string;
  /** The alert sound picked in Settings; the default chirp when absent. */
  sound?: AttentionSoundId;
  /** The agent's pane: one alert each, until endAgentToast. */
  leafId?: number;
  onActivate: () => void;
};

const TOAST_MS = 30_000;
const shown = new Map<number, string | number>();

/** The agent works again or came into view: its alert has nothing to say. */
export function endAgentToast(leafId: number): void {
  const id = shown.get(leafId);
  if (id === undefined) return;
  shown.delete(leafId);
  toast.dismiss(id);
}

export function showAgentToast({
  agent,
  title,
  body,
  workspace,
  sound,
  leafId,
  onActivate,
}: AgentToastArgs) {
  const hint = shortcutLabel("agent.focusAttention");
  const detail = [displayAgent(agent), workspace, body]
    .filter(Boolean)
    .join(" · ");
  void import("../lib/attentionSoundPlayer")
    .then(({ playAttentionSound }) => playAttentionSound(sound))
    .catch(() => {});
  if (leafId) endAgentToast(leafId);
  const id = toast(title, {
    description: detail ? (
      hint ? (
        <span className="flex items-center gap-1.5">
          <span className="min-w-0 truncate">{detail}</span>
          <kbd className="ml-auto shrink-0 rounded border border-border/60 bg-muted/60 px-1 py-px text-[10px] font-medium text-muted-foreground">
            {hint}
          </kbd>
        </span>
      ) : (
        detail
      )
    ) : undefined,
    icon: <AgentIcon agent={agent} size={18} />,
    action: {
      label: "Open",
      onClick: () => onActivate(),
    },
    // The alert stands for thirty seconds, and Open jumps to the agent, so
    // without this there is no way to put the alert away and stay put.
    closeButton: true,
    // Sonner pins the close button to the text-direction start, which is the
    // left corner in LTR. A dismiss control belongs on the trailing side.
    // The start value has to be auto, not unset: custom properties inherit, so
    // unset here would just pick the 0 that Sonner sets on the html element.
    style: {
      "--toast-close-button-start": "auto",
      "--toast-close-button-end": "0",
      "--toast-close-button-transform": "translate(35%, -35%)",
    } as React.CSSProperties,
    duration: TOAST_MS,
  });
  if (leafId) shown.set(leafId, id);
  // Sonner's countdown stops while a page is in the background, so a paired
  // page the user came back to stood full of old alerts (round 205).
  if (__ANBO_REMOTE__) setTimeout(() => toast.dismiss(id), TOAST_MS);
}
