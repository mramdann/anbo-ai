import { useThreadMeta } from "@/modules/agents/lib/threadMeta";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import { onRemoteAppChange, remoteApp } from "@/modules/remote/appHooks";
import { useSpaces } from "@/modules/spaces/lib/useSpaces";
import { invoke } from "@tauri-apps/api/core";
import { summarize } from "./summary";

/**
 * Tells the computers that watch this one what it holds (round 217). Loaded
 * and running only while one watches; a burst of changes is one message, and
 * an unchanged summary is none.
 */
const SETTLE_MS = 300;

let stops: Array<() => void> = [];
let timer: number | undefined;
let last = "";

function tell(): void {
  timer = undefined;
  const app = remoteApp();
  if (!app) return;
  const { meta, autoTitles } = useThreadMeta.getState();
  const summary = summarize(
    app.tabs(),
    useSpaces.getState().spaces,
    useAgentStore.getState().sessions,
    meta,
    autoTitles,
  );
  const text = JSON.stringify(summary);
  if (text === last) return;
  last = text;
  void invoke("remote_publish", { summary }).catch(() => {
    last = "";
  });
}

function soon(): void {
  timer ??= window.setTimeout(tell, SETTLE_MS);
}

export function watchersChanged(count: number): void {
  if (count > 0 && stops.length === 0) {
    last = "";
    void useThreadMeta.getState().hydrate();
    stops = [
      onRemoteAppChange(soon),
      useAgentStore.subscribe(soon),
      useSpaces.subscribe(soon),
      useThreadMeta.subscribe(soon),
    ];
    tell();
  } else if (count === 0) {
    for (const stop of stops.splice(0)) stop();
    window.clearTimeout(timer);
    timer = undefined;
  }
}
