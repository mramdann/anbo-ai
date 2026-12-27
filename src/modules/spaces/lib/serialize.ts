import { basename } from "@/lib/path";
import {
  type AgentTabIdentity,
  allocateAgentTabNames,
  normalizeAgentTabIdentity,
} from "@/modules/agents/lib/agentTabName";
import {
  type AgentWorktree,
  normalizeAgentWorktree,
} from "@/modules/agents/lib/agentWorktree";
import {
  type AgentResumeState,
  collectAgentResumeLeaves,
  createAgentRestoreFallback,
  normalizePersistedAgentResume,
  type PersistedAgentResume,
} from "@/modules/agents/lib/resume";
import {
  type ExternalBrowser,
  savedExternalBrowser,
} from "@/modules/browser/external/model";
import { isTabLayoutKey, tabLayoutKey } from "@/modules/tabs/lib/tabLayoutKey";
import type {
  BrowserTab,
  EditorTab,
  MarkdownTab,
  Tab,
  TerminalTab,
} from "@/modules/tabs/lib/useTabs";
import { paneName, restorePaneName } from "@/modules/terminal/lib/livePtys";
import {
  adoptLeafAgentResume,
  isLeaf,
  type PaneNode,
  type SplitDir,
} from "@/modules/terminal/lib/panes";

type SerializedNode =
  | {
      kind: "leaf";
      cwd?: string;
      active?: boolean;
      agentResume?: PersistedAgentResume;
      /** Names the pane's terminal to the page after one that died. */
      pane?: string;
    }
  | { kind: "split"; dir: SplitDir; children: SerializedNode[] };

/** The panel layout matches tabs through this key across launches. */
type SerializedTabKey = { key?: string };

export type SerializedTab = SerializedTabKey &
  (
    | {
        kind: "terminal";
        tree: SerializedNode;
        blocks?: boolean;
        customTitle?: string;
        agent?: AgentTabIdentity;
        worktree?: AgentWorktree;
      }
    | { kind: "editor"; path: string }
    | { kind: "browser"; url: string; external?: ExternalBrowser }
    | { kind: "markdown"; path: string }
  );

function titleFromUrl(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url || "Browser";
  }
}

/** A leaf's agent resume as it is written to disk. */
function savedAgentResume(
  resume: AgentResumeState | undefined,
): PersistedAgentResume | undefined {
  const candidate =
    resume?.armed === false && !resume.relaunchOnRestore
      ? { agent: resume.agent, command: resume.command }
      : resume;
  return normalizePersistedAgentResume(candidate);
}

/** A saved agent resume as a restore brings it back: one with a session or a
 *  relaunch starts its CLI again once its tab is warm. */
function restoredAgentResume(saved: unknown): AgentResumeState | undefined {
  const agentResume = normalizePersistedAgentResume(saved);
  if (!agentResume) return undefined;
  const resumeOnStart = Boolean(
    agentResume.sessionId || agentResume.relaunchOnRestore,
  );
  return {
    ...agentResume,
    armed: resumeOnStart,
    ...(resumeOnStart && { resumeOnStart: true }),
  };
}

function reopenedTree(node: PaneNode): PaneNode {
  if (isLeaf(node)) {
    const agentResume = restoredAgentResume(savedAgentResume(node.agentResume));
    const { agentResume: _left, ...leaf } = node;
    return agentResume ? { ...leaf, agentResume } : leaf;
  }
  return { ...node, children: node.children.map(reopenedTree) };
}

/**
 * A terminal tab as quitting and starting Anbo again brings it back: cold,
 * every agent set to resume its session once the tab is warm, and an agent
 * tab whose CLI was never seen relaunched the way a restore relaunches it.
 * Same ids, so agents and tools that hold them keep reaching it.
 */
export function reopenedTerminalTab(tab: TerminalTab): TerminalTab {
  const paneTree = reopenedTree(tab.paneTree);
  const fallback = tab.agent
    ? createAgentRestoreFallback(tab.agent.launcherId)
    : undefined;
  const restored = fallback
    ? adoptLeafAgentResume(paneTree, tab.activeLeafId, fallback)
    : paneTree;
  return {
    ...tab,
    cold: true,
    paneTree: restored,
    agentEnded: agentStaysEnded(tab.agent, restored),
  };
}

/** An agent tab whose panes bring no agent back is a terminal again: its agent
 *  had ended, or its CLI cannot be resumed. */
function agentStaysEnded(
  agent: AgentTabIdentity | undefined,
  tree: PaneNode,
): true | undefined {
  if (!agent) return undefined;
  return collectAgentResumeLeaves(tree).some(
    ({ resume }) => resume.resumeOnStart,
  )
    ? undefined
    : true;
}

function serializeNode(node: PaneNode, activeLeafId: number): SerializedNode {
  if (isLeaf(node)) {
    const agentResume = savedAgentResume(node.agentResume);
    return {
      kind: "leaf",
      ...(node.cwd !== undefined && { cwd: node.cwd }),
      ...(node.id === activeLeafId && { active: true }),
      ...(agentResume && { agentResume }),
      pane: paneName(node.id),
    };
  }
  return {
    kind: "split",
    dir: node.dir,
    children: node.children.map((c) => serializeNode(c, activeLeafId)),
  };
}

export function isSerializableTab(tab: Tab): boolean {
  switch (tab.kind) {
    case "terminal":
      return !tab.private;
    case "editor":
    case "browser":
    case "markdown":
      return true;
    default:
      return false;
  }
}

function serializeTab(tab: Tab): SerializedTab | null {
  if (!isSerializableTab(tab)) return null;
  switch (tab.kind) {
    case "terminal":
      return {
        kind: "terminal",
        key: tabLayoutKey(tab),
        tree: serializeNode(tab.paneTree, tab.activeLeafId),
        ...(tab.blocks && { blocks: true }),
        ...(tab.customTitle !== undefined && { customTitle: tab.customTitle }),
        ...(tab.agent && { agent: tab.agent }),
        ...(tab.worktree && { worktree: tab.worktree }),
      };
    case "editor":
      return { kind: "editor", key: tabLayoutKey(tab), path: tab.path };
    case "browser":
      return {
        kind: "browser",
        key: tabLayoutKey(tab),
        url: tab.url,
        ...(tab.external && {
          external: savedExternalBrowser(tab.external) ?? {
            browser: "chrome",
            profileId: "",
            name: "Reconnect profile",
          },
        }),
      };
    case "markdown":
      return { kind: "markdown", key: tabLayoutKey(tab), path: tab.path };
    default:
      return null;
  }
}

export function serializeTabs(tabs: Tab[]): SerializedTab[] {
  const out: SerializedTab[] = [];
  for (const tab of tabs) {
    const s = serializeTab(tab);
    if (s) out.push(s);
  }
  return out;
}

type HydratedTree = {
  tree: PaneNode;
  activeLeafId: number;
  firstLeafCwd?: string;
};

function hydrateNode(
  node: SerializedNode,
  allocId: () => number,
  acc: { activeLeafId: number | null },
): PaneNode {
  if (node.kind === "leaf") {
    const id = allocId();
    const agentResume = restoredAgentResume(node.agentResume);
    if (node.active && acc.activeLeafId === null) acc.activeLeafId = id;
    restorePaneName(id, node.pane);
    return {
      kind: "leaf",
      id,
      ...(node.cwd !== undefined && { cwd: node.cwd }),
      ...(agentResume && { agentResume }),
    };
  }
  const children = node.children.map((c) => hydrateNode(c, allocId, acc));
  if (children.length === 0) return { kind: "leaf", id: allocId() };
  if (children.length === 1) return children[0];
  return { kind: "split", id: allocId(), dir: node.dir, children };
}

function hydrateTree(
  tree: SerializedNode,
  allocId: () => number,
): HydratedTree {
  const acc: { activeLeafId: number | null } = { activeLeafId: null };
  const paneTree = hydrateNode(tree, allocId, acc);
  const leaves = collectLeaves(paneTree);
  const activeLeafId = acc.activeLeafId ?? leaves[0]?.id ?? allocId();
  const firstLeafCwd =
    leaves.find((l) => l.id === activeLeafId)?.cwd ?? leaves[0]?.cwd;
  return { tree: paneTree, activeLeafId, firstLeafCwd };
}

function collectLeaves(node: PaneNode): Array<{ id: number; cwd?: string }> {
  if (isLeaf(node)) return [{ id: node.id, cwd: node.cwd }];
  return node.children.flatMap(collectLeaves);
}

function hydrateTab(
  s: SerializedTab,
  spaceId: string,
  allocId: () => number,
): Tab | null {
  // Backward compat: older builds persisted browser tabs as kind "preview".
  if ((s.kind as string) === "preview") {
    s = { ...s, kind: "browser" } as SerializedTab;
  }
  switch (s.kind) {
    case "terminal": {
      const { tree, activeLeafId, firstLeafCwd } = hydrateTree(s.tree, allocId);
      const agent = normalizeAgentTabIdentity(s.agent);
      const worktree = normalizeAgentWorktree(s.worktree);
      const fallback = agent
        ? createAgentRestoreFallback(agent.launcherId)
        : undefined;
      const paneTree = fallback
        ? adoptLeafAgentResume(tree, activeLeafId, fallback)
        : tree;
      const title =
        s.customTitle ??
        agent?.name ??
        (firstLeafCwd ? basename(firstLeafCwd) : s.blocks ? "blocks" : "shell");
      return {
        id: allocId(),
        kind: "terminal",
        spaceId,
        cold: true,
        title,
        cwd: firstLeafCwd,
        paneTree,
        activeLeafId,
        ...(s.blocks && { blocks: true }),
        ...(s.customTitle !== undefined && { customTitle: s.customTitle }),
        ...(agent && { agent }),
        ...(agentStaysEnded(agent, paneTree) && { agentEnded: true }),
        ...(worktree && { worktree }),
      } satisfies TerminalTab;
    }
    case "editor":
      return {
        id: allocId(),
        kind: "editor",
        spaceId,
        cold: true,
        title: basename(s.path),
        path: s.path,
        dirty: false,
        preview: false,
      } satisfies EditorTab;
    case "browser":
      return {
        id: allocId(),
        kind: "browser",
        spaceId,
        cold: true,
        title: titleFromUrl(s.url),
        url: s.url,
        ...(s.external && {
          external: savedExternalBrowser(s.external) ?? {
            browser: "chrome",
            profileId: "",
            name: "Reconnect profile",
          },
          loading: false,
        }),
      } satisfies BrowserTab;
    case "markdown":
      return {
        id: allocId(),
        kind: "markdown",
        spaceId,
        cold: true,
        title: basename(s.path),
        path: s.path,
      } satisfies MarkdownTab;
    default:
      return null;
  }
}

export function freshTerminalTab(
  spaceId: string,
  cwd: string | null,
  allocId: () => number,
): TerminalTab {
  const leafId = allocId();
  return {
    id: allocId(),
    kind: "terminal",
    spaceId,
    cold: true,
    title: cwd ? basename(cwd) : "shell",
    cwd: cwd ?? undefined,
    paneTree: { kind: "leaf", id: leafId, ...(cwd && { cwd }) },
    activeLeafId: leafId,
  };
}

export function hydrateTabs(
  serialized: SerializedTab[],
  spaceId: string,
  allocId: () => number,
): Tab[] {
  if (!Array.isArray(serialized)) return [];
  const out: Tab[] = [];
  const agentNames = new Set<string>();
  const layoutKeys = new Set<string>();
  for (const s of serialized) {
    try {
      let tab = hydrateTab(s, spaceId, allocId);
      // A key seen twice would match two tabs to one panel; the second tab
      // takes this launch's key instead.
      if (tab && isTabLayoutKey(s.key) && !layoutKeys.has(s.key)) {
        layoutKeys.add(s.key);
        tab = { ...tab, layoutKey: s.key };
      }
      if (tab?.kind === "terminal" && tab.agent) {
        const agent = tab.agent;
        const key = agent.name.toLocaleLowerCase();
        let finalName = agent.name;
        if (agentNames.has(key)) {
          const [name] = allocateAgentTabNames(agent, 1, agentNames);
          finalName = name;
          tab = {
            ...tab,
            title: tab.customTitle ?? name,
            agent: { ...agent, name },
          };
        }
        agentNames.add(finalName.toLocaleLowerCase());
      }
      if (tab) out.push(tab);
    } catch {
      // Skip corrupted entries rather than failing the whole restore.
    }
  }
  return out;
}
