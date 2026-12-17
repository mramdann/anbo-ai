import { usePreferencesStore } from "@/modules/settings/preferences";
import { invoke } from "@tauri-apps/api/core";
import { useEffect } from "react";
import { useAgentStore } from "../store/agentStore";

/**
 * Asks Windows to stay awake while any agent is in the middle of a turn, when
 * the user turned that on in Settings.
 */
export function useKeepAwake(): void {
  const wanted = usePreferencesStore((s) => s.keepAwake);
  const working = useAgentStore((s) =>
    Object.values(s.sessions).some(
      (session) =>
        session.status === "working" && session.phase !== "attention",
    ),
  );
  const on = wanted && working;
  useEffect(() => {
    void invoke("anbo_keep_awake", { on }).catch(() => {});
  }, [on]);
  useEffect(
    () => () => {
      void invoke("anbo_keep_awake", { on: false }).catch(() => {});
    },
    [],
  );
}
