import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { cn } from "@/lib/utils";
import { usePreferencesStore } from "@/modules/settings/preferences";
import type { SearchAddon } from "@xterm/addon-search";
import { Fragment, lazy, Suspense } from "react";
import { useTerminalDropStore } from "./lib/dropStore";
import { showsThread, threadAgent, useLeafView } from "./lib/leafView";
import { firstLeafSlotId, type PaneNode } from "./lib/panes";
import { TerminalPane, type TerminalPaneHandle } from "./TerminalPane";

/** The chat view loads with its markdown renderer only when first opened. */
const AgentChatView = lazy(() => import("@/modules/agents/chat/AgentChatView"));

type LeafBundle = {
  setRef: (h: TerminalPaneHandle | null) => void;
  onSearchReady: (leafId: number, addon: SearchAddon) => void;
  onCwd: (leafId: number, cwd: string) => void;
  onExit: (leafId: number, code: number) => void;
};

type Props = {
  node: PaneNode;
  /** The tab's space, folder, privacy and name: an agent's chat view needs
   *  them. */
  spaceId: string;
  tabCwd?: string;
  tabPrivate?: boolean;
  tabName?: string;
  tabVisible: boolean;
  activeLeafId: number;
  blocks: boolean;
  onFocusLeaf: (leafId: number) => void;
  getBundle: (leafId: number) => LeafBundle;
};

export function PaneTreeView(props: Props) {
  const { node } = props;
  if (node.kind === "leaf") return <PaneLeaf {...props} />;

  return (
    <ResizablePanelGroup
      orientation={node.dir === "row" ? "horizontal" : "vertical"}
    >
      {node.children.map((child, i) => {
        const slotId = firstLeafSlotId(child);
        return (
          <Fragment key={slotId}>
            {i > 0 && <ResizableHandle />}
            <ResizablePanel id={`pane-slot-${slotId}`} minSize="10%">
              <PaneTreeView {...props} node={child} />
            </ResizablePanel>
          </Fragment>
        );
      })}
    </ResizablePanelGroup>
  );
}

function PaneLeaf(props: Props) {
  const {
    node,
    spaceId,
    tabCwd,
    tabPrivate,
    tabName,
    tabVisible,
    activeLeafId,
    blocks,
    onFocusLeaf,
    getBundle,
  } = props;
  const mode = usePreferencesStore((s) => s.agentView);
  const inTerminal = useLeafView((s) => !!s.terminalLeaves[node.id]);
  const showTerminal = useLeafView((s) => s.showTerminal);
  if (node.kind !== "leaf") return null;
  const focused = node.id === activeLeafId;
  const b = getBundle(node.id);
  const resume = node.agentResume;
  const thread =
    showsThread(mode, resume, !!tabPrivate, inTerminal) && threadAgent(resume);
  // Threads is on but this agent was taken back to its terminal.
  const peeking = inTerminal && showsThread(mode, resume, !!tabPrivate, false);
  return (
    <div
      onMouseDownCapture={() => {
        if (!focused) onFocusLeaf(node.id);
      }}
      // Catches focus from Tab, programmatic focus, or any path that
      // skips mousedown — keeps activeLeafId in sync with DOM focus.
      onFocus={() => {
        if (!focused) onFocusLeaf(node.id);
      }}
      data-pane-leaf={node.id}
      className="relative flex h-full w-full flex-col"
    >
      {/* The terminal keeps its place in the tree in both modes, so its
          session stays bound; the thread covers it. */}
      {thread ? (
        <Suspense fallback={null}>
          <AgentChatView
            leafId={node.id}
            spaceId={spaceId}
            agent={resume.agent}
            sessionId={resume.sessionId ?? resume.pastSessionId ?? null}
            forkedFrom={resume.forkedFrom ?? null}
            accountDir={resume.accountDir ?? null}
            tabName={tabName}
            cwd={node.cwd ?? tabCwd ?? null}
            visible={tabVisible}
            className="absolute inset-0 z-10"
          />
        </Suspense>
      ) : null}
      {peeking ? (
        // A bar above the terminal, not over it, so no terminal text is hidden.
        <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-border/60 border-b bg-muted/30 px-3 text-chrome text-muted-foreground">
          <span className="truncate">Terminal of this agent</span>
          <button
            type="button"
            onClick={() => showTerminal(node.id, false)}
            className="h-5 shrink-0 rounded-md px-2 font-medium text-foreground hover:bg-accent"
          >
            Back to thread
          </button>
        </div>
      ) : null}
      <div
        // Not drawn under a thread either: xterm rests while its element is
        // skipped and draws itself whole when it shows. A busy agent's covered
        // terminal cost the GPU a third of a core (round 212). The element
        // around it keeps its size, so the shell's rows and columns follow.
        className={cn(
          "relative min-h-0 w-full flex-1",
          thread && "invisible [&_.xterm]:[content-visibility:hidden]",
        )}
        aria-hidden={thread || undefined}
      >
        <TerminalPane
          leafId={node.id}
          visible={tabVisible}
          focused={focused}
          covered={!!thread}
          initialCwd={node.cwd}
          blocks={blocks}
          ref={b.setRef}
          onSearchReady={b.onSearchReady}
          onCwd={b.onCwd}
          onExit={b.onExit}
        />
      </div>
      <DropOverlay leafId={node.id} thread={thread} />
    </div>
  );
}

function DropOverlay({ leafId, thread }: { leafId: number; thread: boolean }) {
  const active = useTerminalDropStore((s) => s.targetLeafId === leafId);
  if (!active) return null;
  return (
    <div className="pointer-events-none absolute inset-2 grid place-items-center rounded-lg border border-primary/45 bg-background/70 text-xs font-medium text-foreground shadow-lg backdrop-blur-sm">
      {thread ? "Attach to your message" : "Drop file path here"}
    </div>
  );
}
