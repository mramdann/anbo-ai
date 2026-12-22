"use no memo"; // As remoteParts: drawn anew every second for the countdown.

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { AiCloud01Icon } from "@hugeicons/core-free-icons";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useState } from "react";
import { SettingRow } from "../components/SettingRow";
import { AllowedRow, Choice, CopyIcon, OneTimeCode } from "./remoteParts";
import { ago, countdown } from "./remoteShared";

type Access = "read" | "browser" | "full";
type OutsideClient = {
  id: string;
  label: string;
  host: string;
  access: Access;
  lastSeenMs: number;
  expiresMs: number;
};
type OutsideStatus = {
  enabled: boolean;
  target: string | null;
  clients: OutsideClient[];
};
/** `known`: the apps signed in when it was made. */
type Code = {
  code: string;
  expiresMs: number;
  access: Access;
  known: string[];
};

const ACCESS: Record<Access, { label: string; means: string }> = {
  read: {
    label: "Read only",
    means: "Sees your pages, terminals and agents.",
  },
  browser: {
    label: "Browser",
    means: "Also clicks and types, in the sites you are signed in to.",
  },
  full: {
    label: "Full access",
    means: "Also runs commands on this computer and starts agents.",
  },
};

/** Claude or ChatGPT in the cloud, let in through the user's own tunnel. */
export function OutsideAgents({ now }: { now: number }) {
  const [status, setStatus] = useState<OutsideStatus | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [access, setAccess] = useState<Access>("read");
  const [code, setCode] = useState<Code | null>(null);

  const run = useCallback(async (command: string, args?: object) => {
    try {
      setProblem(null);
      setStatus(await invoke<OutsideStatus>(command, { ...args }));
    } catch (error) {
      setProblem(String(error));
    }
  }, []);

  useEffect(() => {
    const refresh = () => void run("mcp_outside_status");
    refresh();
    const stops = [
      listen("anbo://mcp-outside", refresh),
      listen("anbo://mcp-status", refresh),
    ];
    // Nothing is sent when an app only calls: "last used" is read again.
    const timer = window.setInterval(() => {
      invoke<OutsideStatus>("mcp_outside_status").then(setStatus, () => {});
    }, 15_000);
    return () => {
      window.clearInterval(timer);
      for (const stop of stops) void stop.then((fn) => fn());
    };
  }, [run]);

  const clients = status?.clients ?? [];
  // Spent once an app came in with it; useless once it ran out.
  const open =
    code &&
    code.expiresMs > now &&
    clients.every((client) => code.known.includes(client.id))
      ? code
      : null;

  const newCode = async () => {
    try {
      setProblem(null);
      const made = await invoke<{ code: string; expiresMs: number }>(
        "mcp_outside_code",
        { access },
      );
      setCode({ ...made, access, known: clients.map((c) => c.id) });
    } catch (error) {
      setProblem(String(error));
    }
  };

  const cancel = () => {
    if (code) void invoke("mcp_outside_cancel", { code: code.code });
    setCode(null);
  };

  return (
    <div className="flex flex-col gap-2">
      <SettingRow
        title="Agents outside this computer"
        description={
          status?.enabled
            ? "On. An app such as Claude on the web comes through your tunnel and signs in with a code."
            : "Off. Anbo refuses what a tunnel passes on. Agents on this computer are not affected."
        }
      >
        <Switch
          aria-label="Agents outside this computer"
          checked={status?.enabled ?? false}
          disabled={!status}
          onCheckedChange={(enabled) => {
            // Off takes the open codes back.
            setCode(null);
            void run("mcp_outside_enable", { enabled });
          }}
        />
      </SettingRow>

      {problem && (
        <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11.5px] text-destructive">
          {problem}
        </p>
      )}

      {status?.enabled && (
        <>
          {status.target ? (
            <div className="flex items-center gap-2 rounded-md border border-border/60 bg-card/60 px-3 py-1.5">
              <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">
                Point an https tunnel at{" "}
                <span className="font-mono text-foreground">
                  {status.target}
                </span>
                , then give the app the tunnel's address with /mcp at the end.
              </span>
              <CopyIcon text={status.target} />
            </div>
          ) : (
            <p className="text-[11.5px] text-muted-foreground">
              Turn on Browser automation under Agents first.
            </p>
          )}

          {open ? (
            <div className="rounded-lg border border-border/60 bg-card/60 p-3">
              <OneTimeCode
                lead="Type this code on the page the app opens:"
                code={open.code}
                note={`${ACCESS[open.access].label}, for one app, for ${countdown(open.expiresMs - now)} more.`}
                copies={open.code}
                copyLabel="Copy code"
                onCancel={cancel}
              />
            </div>
          ) : (
            <div className="flex items-center gap-3 rounded-lg border border-border/60 bg-card/60 px-3 py-2">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap gap-1">
                  {(Object.keys(ACCESS) as Access[]).map((level) => (
                    <Choice
                      key={level}
                      chosen={level === access}
                      onChoose={() => setAccess(level)}
                    >
                      {ACCESS[level].label}
                    </Choice>
                  ))}
                </div>
                <span className="text-[10.5px] text-muted-foreground">
                  {ACCESS[access].means}
                </span>
              </div>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void newCode()}
              >
                New code
              </Button>
            </div>
          )}

          {clients.map((client) => (
            <AllowedRow
              key={client.id}
              icon={AiCloud01Icon}
              label={client.label}
              detail={`${client.host} · ${ACCESS[client.access].label} · last used ${ago(client.lastSeenMs, now)} · until ${new Date(client.expiresMs).toLocaleDateString()}`}
              onRevoke={() =>
                void run("mcp_outside_revoke", { clientId: client.id })
              }
            />
          ))}
        </>
      )}
    </div>
  );
}
