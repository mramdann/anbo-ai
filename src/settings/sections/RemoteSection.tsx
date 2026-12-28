import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { qrMatrix, qrPath } from "@/lib/qr";
import type { Computer } from "@/modules/computers/summary";
import { QrCodeIcon, SmartPhone01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SectionHeader } from "../components/SectionHeader";
import { SettingRow } from "../components/SettingRow";
import { Computers, type PublicState } from "./Computers";
import { OutsideAgents } from "./OutsideAgents";
import { AllowedRow, Choice, CopyIcon, OneTimeCode } from "./remoteParts";
import { ago, countdown } from "./remoteShared";

type RemoteSettings = {
  enabled: boolean;
  lan: boolean;
  tailscale: boolean;
  public: boolean;
};
type RemoteUrl = {
  kind: "public" | "tailscale" | "lan" | "local";
  url: string;
};
type Device = {
  id: string;
  label: string;
  createdMs: number;
  lastSeenMs: number;
  userAgent: string | null;
  address: string | null;
};
type Client = { clientId: string; deviceId: string; label: string };
type Status = {
  settings: RemoteSettings;
  running: boolean;
  port: number | null;
  urls: RemoteUrl[];
  tailscale: {
    installed: boolean;
    running: boolean;
    dnsName: string | null;
    ip: string | null;
    serving: boolean;
    error: string | null;
  };
  devices: Device[];
  clients: Client[];
  error: string | null;
  public: PublicState;
  computers: Computer[];
};
type Pairing = { code: string; expiresMs: number; links: RemoteUrl[] };

const KIND_LABEL: Record<RemoteUrl["kind"], string> = {
  public: "Anywhere",
  tailscale: "Tailscale",
  lan: "This network",
  local: "This computer",
};

/** "Chrome on Android", from a user agent, for the device list. */
export function describeAgent(agent: string | null): string {
  if (!agent) return "Another Anbo";
  const os = /Android/.test(agent)
    ? "Android"
    : /iPhone|iPad|iPod/.test(agent)
      ? "iOS"
      : /Windows/.test(agent)
        ? "Windows"
        : /Mac OS X|Macintosh/.test(agent)
          ? "macOS"
          : /Linux/.test(agent)
            ? "Linux"
            : null;
  const browser = /Edg\//.test(agent)
    ? "Edge"
    : /SamsungBrowser/.test(agent)
      ? "Samsung Internet"
      : /Firefox\//.test(agent)
        ? "Firefox"
        : /Chrome\//.test(agent)
          ? "Chrome"
          : /Safari\//.test(agent)
            ? "Safari"
            : "Browser";
  return os ? `${browser} on ${os}` : browser;
}

/** What the public address does now, in words. */
export function describeReach(
  settings: { public: boolean; enabled: boolean },
  reach: PublicState | undefined,
): string {
  if (!reach?.host && !reach?.signedIn)
    return "An address of this computer's own, for any network. It needs a Cloudflare account with a domain: sign in below.";
  if (!settings.public || !settings.enabled)
    return "Reach Anbo from any network by an address of this computer's own, through Cloudflare. Only paired devices get in.";
  if (reach.tunnel === "online") return `Online at ${reach.host}.`;
  if (reach.tunnel === "failed")
    return `Not connected: ${reach.error ?? "no reason given"}. Trying again by itself.`;
  return "Connecting…";
}

function Qr({ text }: { text: string }) {
  const { size, d } = useMemo(() => qrPath(qrMatrix(text, "M")), [text]);
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      className="size-44 rounded-md bg-white"
      shapeRendering="crispEdges"
      role="img"
      aria-label="QR code for the pairing link"
    >
      <path d={d} fill="#000" />
    </svg>
  );
}

export function RemoteSection() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [linkKind, setLinkKind] = useState<RemoteUrl["kind"] | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const devicesAtPair = useRef<number>(0);

  const refresh = useCallback(async () => {
    try {
      setStatus(await invoke<Status>("remote_status"));
    } catch (error) {
      setProblem(String(error));
    }
  }, []);

  useEffect(() => {
    void refresh();
    let timer: number | undefined;
    const soon = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), 150);
    };
    const stops = [
      listen("anbo://remote-status", soon),
      listen("anbo://remote-clients", soon),
      listen("anbo://computers", soon),
    ];
    return () => {
      window.clearTimeout(timer);
      for (const stop of stops) void stop.then((fn) => fn());
    };
  }, [refresh]);

  // The countdown, and "x min ago", tick while the section is open.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  // A new device came in with the code: the code is spent.
  useEffect(() => {
    if (pairing && (status?.devices.length ?? 0) > devicesAtPair.current) {
      setPairing(null);
    }
  }, [status?.devices.length, pairing]);

  useEffect(() => {
    if (pairing && pairing.expiresMs <= now) setPairing(null);
  }, [pairing, now]);

  const configure = async (next: RemoteSettings) => {
    setBusy(true);
    setProblem(null);
    try {
      setStatus(await invoke<Status>("remote_configure", { settings: next }));
      if (!next.enabled) setPairing(null);
    } catch (error) {
      setProblem(String(error));
    } finally {
      setBusy(false);
    }
  };

  const pair = async () => {
    setProblem(null);
    try {
      devicesAtPair.current = status?.devices.length ?? 0;
      const started = await invoke<Pairing>("remote_pair_start", {});
      setPairing(started);
      setLinkKind(started.links[0]?.kind ?? null);
    } catch (error) {
      setProblem(String(error));
    }
  };

  const cancelPairing = () => {
    if (pairing) void invoke("remote_pair_cancel", { code: pairing.code });
    setPairing(null);
  };

  const revoke = async (id: string) => {
    try {
      await invoke("remote_revoke", { deviceId: id });
      await refresh();
    } catch (error) {
      setProblem(String(error));
    }
  };

  const settings = status?.settings ?? {
    enabled: false,
    lan: false,
    tailscale: false,
    public: false,
  };
  const reach = status?.public;
  const ts = status?.tailscale;
  const connected = new Set(status?.clients.map((c) => c.deviceId));
  const link =
    pairing?.links.find((l) => l.kind === linkKind) ?? pairing?.links[0];
  const left = pairing ? Math.max(0, pairing.expiresMs - now) : 0;

  return (
    <div className="flex flex-col gap-6">
      <SectionHeader
        title="Remote access"
        description="Use Anbo from a phone or another computer, and let agents elsewhere use its tools."
      />

      <div className="flex flex-col gap-2">
        <SettingRow
          title="Remote access"
          description={
            status?.running
              ? `On, at port ${status.port}. Only paired devices get in.`
              : "Off. Nothing listens until you turn it on."
          }
        >
          <Switch
            aria-label="Remote access"
            checked={settings.enabled}
            disabled={busy || !status}
            onCheckedChange={(enabled) =>
              void configure({
                ...settings,
                enabled,
                // The first time: Tailscale if it is there to use.
                tailscale:
                  settings.tailscale ||
                  (enabled && !settings.lan && !!ts?.installed && !!ts.running),
              })
            }
          />
        </SettingRow>
        <SettingRow
          title="Through Tailscale"
          description={
            !ts?.installed
              ? "Tailscale is not installed on this computer."
              : !ts.running
                ? "Tailscale is installed but not connected."
                : ts.serving
                  ? "Your tailnet's devices reach Anbo here, encrypted by Tailscale. No firewall prompt."
                  : "Your tailnet's devices reach Anbo here, from anywhere, encrypted by Tailscale."
          }
        >
          <Switch
            aria-label="Through Tailscale"
            checked={settings.tailscale}
            disabled={busy || !ts?.installed}
            onCheckedChange={(tailscale) =>
              void configure({ ...settings, tailscale })
            }
          />
        </SettingRow>
        <SettingRow
          title="From anywhere"
          description={describeReach(settings, reach)}
        >
          <Switch
            aria-label="From anywhere"
            checked={settings.public}
            disabled={busy || !reach || !(reach.host || reach.signedIn)}
            onCheckedChange={(on) =>
              void configure({
                ...settings,
                enabled: settings.enabled || on,
                public: on,
              })
            }
          />
        </SettingRow>
        <SettingRow
          title="On this network"
          description="Devices on the same Wi-Fi or cable network reach Anbo too. Plain HTTP: use it only on a network you trust. Windows asks once to let it through its firewall."
        >
          <Switch
            aria-label="On this network"
            checked={settings.lan}
            disabled={busy}
            onCheckedChange={(lan) => void configure({ ...settings, lan })}
          />
        </SettingRow>
      </div>

      {(problem || status?.error) && (
        <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11.5px] text-destructive">
          {problem ?? status?.error}
        </p>
      )}

      {status?.running && (
        <div className="flex flex-col gap-2">
          <span className="text-[11px] font-medium tracking-tight text-muted-foreground">
            Addresses
          </span>
          <div className="flex flex-col gap-1">
            {status.urls.map((u) => (
              <div
                key={u.url}
                className="flex items-center gap-2 rounded-md border border-border/60 bg-card/60 px-3 py-1.5"
              >
                <span className="w-24 shrink-0 text-[11px] text-muted-foreground">
                  {KIND_LABEL[u.kind]}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                  {u.url}
                </span>
                <CopyIcon text={u.url} />
              </div>
            ))}
          </div>
        </div>
      )}

      {status?.running && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium tracking-tight text-muted-foreground">
              Devices
            </span>
            {!pairing && (
              <Button size="sm" variant="outline" onClick={() => void pair()}>
                <HugeiconsIcon icon={QrCodeIcon} size={14} />
                Pair a device
              </Button>
            )}
          </div>

          {pairing && link && (
            <div className="flex gap-4 rounded-lg border border-border/60 bg-card/60 p-3">
              <Qr text={link.url} />
              <OneTimeCode
                lead="Scan the code with the device's camera, or open the address there and type this code:"
                code={pairing.code}
                note={`Good for one device, for ${countdown(left)} more.`}
                copies={link.url}
                copyLabel="Copy link"
                onCancel={cancelPairing}
              >
                {pairing.links.length > 1 && (
                  <div className="flex flex-wrap gap-1">
                    {pairing.links.map((l) => (
                      <Choice
                        key={l.url}
                        chosen={l === link}
                        onChoose={() => setLinkKind(l.kind)}
                      >
                        {KIND_LABEL[l.kind]}
                      </Choice>
                    ))}
                  </div>
                )}
              </OneTimeCode>
            </div>
          )}

          {status.devices.length === 0 && !pairing && (
            <p className="text-[11.5px] text-muted-foreground">
              No device is paired yet.
            </p>
          )}
          {status.devices.map((d) => (
            <AllowedRow
              key={d.id}
              icon={SmartPhone01Icon}
              label={
                <>
                  {d.label}
                  {connected.has(d.id) && (
                    <span className="rounded-full bg-emerald-500/15 px-1.5 text-[10px] font-normal text-emerald-600 dark:text-emerald-400">
                      connected
                    </span>
                  )}
                </>
              }
              detail={`${describeAgent(d.userAgent)}${d.address ? ` · ${d.address}` : ""} · last used ${ago(d.lastSeenMs, now)}`}
              onRevoke={() => void revoke(d.id)}
            />
          ))}
        </div>
      )}

      {status && (
        <Computers
          computers={status.computers}
          reach={status.public}
          now={now}
          onChanged={refresh}
          onProblem={setProblem}
        />
      )}

      <OutsideAgents now={now} />
    </div>
  );
}
