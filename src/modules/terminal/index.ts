export {
  clearAgentActivity,
  setAgentActivity,
  tabAgentStatus,
  useAgentActivityStore,
} from "./lib/agentActivity";
export {
  collectRetainedTerminalLeafIds,
  selectBackgroundTerminalTabs,
} from "./lib/liveTerminals";
export { findLeafCwd, hasLeaf, leafIds, type PaneBounds } from "./lib/panes";
export {
  refitVisibleTerminalSlots,
  searchAddonForLeaf,
} from "./lib/rendererPool";
export {
  type TerminalPathDropTarget,
  useTerminalFileDrop,
} from "./lib/useTerminalFileDrop";
export {
  clearFocusedTerminal,
  disposeSession,
  disposeSessionsOutside,
  focusLeafInput,
  leafForegroundProcesses,
  leafHasForegroundProcess,
  leafIdForPty,
  makeRoomToType,
  navigateFocusedBlocks,
  ptyIdForLeaf,
  prepareTerminalAutomationSession,
  readTerminalBuffer,
  readTerminalLayout,
  readPromptGhost,
  readTerminalScreen,
  getTerminalSessionState,
  retryShellStart,
  setTerminalCapacityHandler,
  subscribeTerminalInput,
  type TerminalCapacityReport,
  terminalAutomationRefusal,
  terminalHasLiveBuffer,
  writeToReadySession,
  writeToSession,
} from "./lib/useTerminalSession";
export { setTerminalAutomationHandler } from "./lib/terminalAutomationBridge";
export type { TerminalPaneHandle } from "./TerminalPane";
export { TerminalStack } from "./TerminalStack";
