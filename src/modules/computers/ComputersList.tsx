import { joinBeat } from "@/lib/beat";
import { cn } from "@/lib/utils";
import { AgentIcon } from "@/modules/agents/lib/agentIcon";
import {
  displayAgent,
  displayAgentInstance,
} from "@/modules/agents/lib/format";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ComputerIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { goAway, useAway } from "./away";
import {
  type AgentState,
  type Computer,
  readSummary,
  type SummaryAgent,
  waitingAt,
} from "./summary";

const readComputer = (computer: Computer): Computer => ({
  ...computer,
  summary: readSummary(computer.summary),
});

const STATE_LABEL: Record<AgentState, string> = {
  working: "Working",
  attention: "Needs you",
  ready: "Ready",
  stopped: "Not running",
};

const DOT: Record<AgentState, string> = {
  working: "bg-amber-500 shadow-[0_0_0_3px] shadow-amber-500/20 anbo-beat",
  attention: "bg-primary",
  ready: "bg-emerald-500",
  stopped: "border border-muted-foreground/50",
};

function AgentLine({
  agent,
  away,
  onOpen,
}: {
  agent: SummaryAgent;
  /** The computer is out of reach: this is how it was. */
  away: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={away}
      className="grid w-full cursor-pointer grid-cols-[8px_minmax(0,1fr)_auto] items-center gap-x-2 rounded-md py-1 pr-2 pl-6 text-left outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent"
    >
      <span
        ref={!away && agent.state === "working" ? joinBeat : undefined}
        aria-hidden
        className={cn(
          "size-2 shrink-0 rounded-full",
          DOT[away ? "stopped" : agent.state],
        )}
      />
      <span className="truncate text-body font-medium text-foreground">
        {displayAgentInstance(agent.agent, agent.name)}
      </span>
      <span className="flex items-center gap-1 text-note text-muted-foreground">
        <AgentIcon agent={agent.agent} size={12} className="shrink-0" />
        {displayAgent(agent.agent)}
      </span>
      <span
        className={cn(
          "col-span-2 col-start-2 truncate text-chrome",
          !away && agent.state === "attention"
            ? "font-medium text-primary"
            : "text-muted-foreground",
        )}
        title={agent.title ?? undefined}
      >
        {away ? "Out of reach" : STATE_LABEL[agent.state]}
        {agent.title ? ` · ${agent.title}` : ""}
      </span>
    </button>
  );
}

function ComputerGroup({ computer }: { computer: Computer }) {
  const [open, setOpen] = useState(true);
  const here = useAway((s) => s.away?.id === computer.id);
  const waiting = waitingAt(computer);
  const spaces = computer.summary?.spaces ?? [];
  return (
    <section aria-label={computer.name} className="mt-2">
      <div
        className={cn(
          "flex h-7 items-center gap-1 rounded-md pr-1.5 pl-1",
          here && "bg-foreground/[0.07]",
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          aria-label={open ? "Fold" : "Unfold"}
          onClick={() => setOpen(!open)}
          className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
        >
          <HugeiconsIcon
            icon={open ? ArrowDown01Icon : ArrowRight01Icon}
            size={11}
          />
        </button>
        <button
          type="button"
          disabled={!computer.online}
          onClick={() => goAway(computer.id, computer.name, null)}
          title={
            computer.online
              ? `Open Anbo on ${computer.name}`
              : (computer.error ?? "Connecting…")
          }
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left disabled:cursor-default"
        >
          <HugeiconsIcon
            icon={ComputerIcon}
            size={13}
            className="shrink-0 text-muted-foreground"
          />
          <span className="truncate text-body font-medium">
            {computer.name}
          </span>
          <span
            className={cn(
              "ml-auto flex shrink-0 items-center gap-1 text-note",
              computer.online
                ? "text-muted-foreground"
                : "text-muted-foreground/70",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "size-1.5 rounded-full",
                computer.online ? "bg-emerald-500" : "bg-muted-foreground/40",
              )}
            />
            {computer.online ? "Online" : "Offline"}
          </span>
        </button>
        {waiting > 0 ? (
          <span
            title={`${waiting} waiting for you`}
            className="flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-none tabular-nums text-primary-foreground"
          >
            {waiting > 9 ? "9+" : waiting}
          </span>
        ) : null}
      </div>
      {open
        ? spaces.map((space) => (
            <div key={space.id}>
              <button
                type="button"
                disabled={!computer.online}
                onClick={() =>
                  goAway(computer.id, computer.name, { spaceId: space.id })
                }
                className="flex h-6 w-full cursor-pointer items-center rounded-md px-6 text-left text-note text-muted-foreground hover:text-foreground disabled:cursor-default disabled:hover:text-muted-foreground"
              >
                <span className="truncate">{space.name}</span>
              </button>
              {space.agents.map((agent) => (
                <AgentLine
                  key={agent.leafId}
                  agent={agent}
                  away={!computer.online}
                  onOpen={() =>
                    goAway(computer.id, computer.name, {
                      spaceId: space.id,
                      tabId: agent.tabId,
                      leafId: agent.leafId,
                    })
                  }
                />
              ))}
            </div>
          ))
        : null}
    </section>
  );
}

/**
 * The user's other computers under this one's agents (round 217): what each
 * holds, by a small line Rust keeps to it. Nothing at all while there are
 * none.
 */
export default function ComputersList() {
  const [computers, setComputers] = useState<Computer[]>([]);
  useEffect(() => {
    let live = true;
    let told = false;
    const stop = listen<{ computers: Computer[] }>(
      "anbo://computers",
      (event) => {
        told = true;
        if (live) setComputers(event.payload.computers.map(readComputer));
      },
    );
    void stop
      .then(() => invoke<Computer[]>("remote_computers"))
      .then((list) => live && !told && setComputers(list.map(readComputer)))
      .catch(() => {});
    return () => {
      live = false;
      void stop.then((unlisten) => unlisten());
    };
  }, []);
  return computers.map((computer) => (
    <ComputerGroup key={computer.id} computer={computer} />
  ));
}
