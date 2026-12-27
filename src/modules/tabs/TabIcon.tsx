import { joinBeat, joinTurn } from "@/lib/beat";
import { AgentIcon } from "@/modules/agents/lib/agentIcon";
import {
  type AgentResumePhase,
  tabResumePhase,
  useAgentResumeStatus,
} from "@/modules/agents/store/agentResumeStatus";
import { googleFaviconUrlForPage } from "@/modules/browser/browserInput";
import { fileIconUrl } from "@/modules/explorer/lib/iconResolver";
import {
  leafIds,
  ptyIdForLeaf,
  tabAgentStatus,
  useAgentActivityStore,
} from "@/modules/terminal";
import {
  CheckmarkCircle01Icon,
  Clock01Icon,
  ComputerTerminal02Icon,
  GitCompareIcon,
  Globe02Icon,
  IncognitoIcon,
  Message02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useMemo, useState } from "react";
import { useShowsAgent } from "./lib/agentShown";
import type { Tab } from "./lib/useTabs";

function useTabAgentStatus(tab: Tab) {
  const phases = useAgentActivityStore((state) => state.phases);
  const agents = useAgentActivityStore((state) => state.agents);
  if (tab.kind !== "terminal" || tab.private) {
    return { state: null, agent: null } as const;
  }
  const ptyIds: number[] = [];
  for (const leaf of leafIds(tab.paneTree)) {
    const id = ptyIdForLeaf(leaf);
    if (id !== null) ptyIds.push(id);
  }
  return tabAgentStatus(phases, agents, ptyIds);
}

type TabIconSize = "sm" | "md";

export function TabIcon({
  tab,
  size = "md",
}: {
  tab: Tab;
  size?: TabIconSize;
}) {
  const agentStatus = useTabAgentStatus(tab);
  const asAgent = useShowsAgent(tab);
  const resumeStatusMap = useAgentResumeStatus((state) => state.status);
  const tabLeafIds = useMemo(
    () =>
      tab.kind === "terminal" && !tab.private
        ? Array.from(leafIds(tab.paneTree))
        : [],
    [tab],
  );
  const agentActive = agentStatus.state !== null;
  // A running agent owns the badge; the resume phase only shows before the
  // agent proves it is up, so a healthy resume never keeps a spinner and a
  // running-but-idle agent never flashes one.
  const resumePhase = agentActive
    ? null
    : tabResumePhase(resumeStatusMap, tabLeafIds);
  useEffect(() => {
    if (!agentActive) return;
    for (const id of tabLeafIds) useAgentResumeStatus.getState().clear(id);
  }, [agentActive, tabLeafIds]);
  const pixels = size === "sm" ? 12 : 14;
  const iconClass = size === "sm" ? "size-3" : "size-3.5";
  if (tab.kind === "editor" || tab.kind === "markdown") {
    const url =
      tab.kind === "editor" && tab.overrideLanguage
        ? fileIconUrl(`dummy.${tab.overrideLanguage}`)
        : fileIconUrl(tab.title);
    return url ? (
      <img
        src={url}
        alt=""
        className={`${iconClass} shrink-0 object-contain`}
        onError={(event) => {
          const image = event.currentTarget;
          if (image.dataset.fallback) return;
          image.dataset.fallback = "1";
          image.src = fileIconUrl("dummy.txt");
        }}
      />
    ) : null;
  }
  if (tab.kind === "browser") {
    // While the page is loading, show a spinner in place of the favicon so the
    // loading state sits right where the icon normally would.
    if (tab.loading) {
      return (
        <span
          aria-label="Loading"
          className={`${iconClass} shrink-0 animate-spin rounded-full border-[1.5px] border-current border-t-transparent`}
        />
      );
    }
    return (
      <PreviewIcon
        favicon={tab.favicon}
        fallback={googleFaviconUrlForPage(tab.url)}
        pixels={pixels}
        className={iconClass}
      />
    );
  }
  if (
    tab.kind === "ai-diff" ||
    tab.kind === "git-diff" ||
    tab.kind === "git-commit-file"
  ) {
    return <TabGlyph icon={GitCompareIcon} pixels={pixels} />;
  }
  if (tab.kind === "terminal" && tab.private) {
    return <TabGlyph icon={IncognitoIcon} pixels={pixels} />;
  }
  if (tab.kind === "git-history") {
    return <TabGlyph icon={Clock01Icon} pixels={pixels} />;
  }
  if (tab.kind === "terminal" && tab.agent && (asAgent || resumePhase)) {
    return (
      <AgentTabIcon
        agent={tab.agent.icon}
        state={agentStatus.state}
        resumePhase={resumePhase}
        pixels={pixels}
      />
    );
  }
  if (agentStatus.state === "attention") {
    return <TabGlyph icon={Message02Icon} pixels={pixels} />;
  }
  if (agentStatus.state === "finished") {
    return <TabGlyph icon={CheckmarkCircle01Icon} pixels={pixels} />;
  }
  if (agentStatus.state === "working" && agentStatus.agent) {
    return (
      <AgentIcon agent={agentStatus.agent} size={pixels} className="shrink-0" />
    );
  }
  return <TabGlyph icon={ComputerTerminal02Icon} pixels={pixels} />;
}

function PreviewIcon({
  favicon,
  fallback,
  pixels,
  className,
}: {
  favicon?: string | null;
  fallback?: string | null;
  pixels: number;
  className: string;
}) {
  // Track load failure in React state — never mutate the DOM directly from
  // onError. Removing the <img> node by hand desyncs React's DOM model and
  // throws "removeChild: node is not a child" on the next commit (the
  // blank-screen crash when a favicon 404s during agent-driven navigation).
  //
  // Try sources in order: the site's own /favicon.ico first (works for standard
  // + local sites), then Google's favicon service (catches sites whose icon
  // lives at a custom <link rel="icon"> path). Fall through to the globe glyph
  // when both fail.
  const sources = [favicon, fallback].filter(Boolean) as string[];
  const [index, setIndex] = useState(0);
  useEffect(() => {
    setIndex(0);
  }, [favicon, fallback]);
  const src = sources[index];
  if (!src) return <TabGlyph icon={Globe02Icon} pixels={pixels} />;
  return (
    <img
      key={src}
      src={src}
      alt=""
      className={`${className} shrink-0 rounded-[2px] object-contain`}
      onError={() => setIndex((idx) => idx + 1)}
    />
  );
}

function AgentTabIcon({
  agent,
  state,
  resumePhase,
  pixels,
}: {
  agent: string;
  state: "working" | "attention" | "finished" | null;
  resumePhase?: AgentResumePhase | null;
  pixels: number;
}) {
  // Working beats by the shared timer: a pulse by an animation that never ends
  // drew the whole window at the display rate for as long as an agent worked.
  const badgeClass =
    state === "working"
      ? "anbo-beat bg-primary"
      : state === "attention"
        ? "bg-amber-500"
        : state === "finished"
          ? "bg-emerald-500"
          : null;
  const ariaLabel =
    resumePhase === "resuming"
      ? "Agent resuming"
      : resumePhase === "failed"
        ? "Agent resume failed"
        : state
          ? `Agent ${state}`
          : "Agent";
  return (
    <span
      className="relative inline-flex shrink-0"
      role="img"
      aria-label={ariaLabel}
      title={ariaLabel}
    >
      <AgentIcon agent={agent} size={pixels} tone="brand" />
      {resumePhase === "resuming" ? (
        // Agents that wait for memory to resume stand like this for minutes.
        <span
          ref={joinTurn}
          className="anbo-turn absolute -right-1 -bottom-1 size-2 rounded-full border-[1.5px] border-primary border-t-transparent ring-1 ring-background"
        />
      ) : resumePhase === "failed" ? (
        <span className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-destructive ring-1 ring-background" />
      ) : badgeClass ? (
        <span
          ref={state === "working" ? joinBeat : undefined}
          className={`absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-background ${badgeClass}`}
        />
      ) : null}
    </span>
  );
}

function TabGlyph({
  icon,
  pixels,
}: {
  icon: typeof Globe02Icon;
  pixels: number;
}) {
  return (
    <HugeiconsIcon
      icon={icon}
      size={pixels}
      strokeWidth={2}
      className="shrink-0"
    />
  );
}
