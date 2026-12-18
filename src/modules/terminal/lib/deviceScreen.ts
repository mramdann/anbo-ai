import { usePreferencesStore } from "@/modules/settings/preferences";
import { ptyReceived } from "./pty-bridge";
import { getLiveSlotForLeaf } from "./rendererPool";
import { leafKeptScreen } from "./useTerminalSession";

/** Scrollback a device gets with a terminal's screen. */
const DEVICE_SCREEN_LINES = 3000;

export type DeviceScreen = {
  text: string;
  since: Uint8Array;
  offset: number;
  cols: number;
  rows: number;
};

/**
 * A terminal as a paired device first shows it (round 186): the screen as
 * Anbo's window holds it and how far the PTY's output had come then, so the
 * device takes the output after it by the PTY's offsets. Output reaches the
 * buffer as it comes (deliverPtyBytes), so a write marked now is parsed just
 * after everything before the offset. Loaded by the remote host only.
 */
export function captureLeafScreen(
  leafId: number,
): Promise<DeviceScreen | null> {
  const kept = leafKeptScreen(leafId);
  if (!kept) return Promise.resolve(null);
  const offset = ptyReceived(kept.ptyId) ?? 0;
  const slot = getLiveSlotForLeaf(leafId);
  if (!slot) {
    return Promise.resolve({
      text: kept.snapshot ?? "",
      since: kept.since(),
      offset,
      cols: kept.cols > 0 ? kept.cols : 80,
      rows: kept.rows > 0 ? kept.rows : 24,
    });
  }
  return new Promise((resolve) => {
    slot.term.write("", () => {
      let text = "";
      try {
        text = slot.serializeAddon.serialize({
          scrollback: Math.min(
            DEVICE_SCREEN_LINES,
            usePreferencesStore.getState().terminalScrollback,
          ),
        });
      } catch (error) {
        console.warn("[anbo] serialize for a device failed:", error);
      }
      resolve({
        text,
        since: new Uint8Array(),
        offset,
        cols: slot.term.cols,
        rows: slot.term.rows,
      });
    });
  });
}
