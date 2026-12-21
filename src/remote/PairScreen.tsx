import { Button } from "@/components/ui/button";
import { useEffect, useState } from "react";
import { pair } from "./connection";

/** The code from a pairing link's fragment, which no server ever sees. */
function codeFromLink(): string {
  const match = /(?:^|[#&])pair=([A-Za-z0-9-]+)/.exec(window.location.hash);
  return match?.[1] ?? "";
}

function deviceLabel(): string {
  const agent = navigator.userAgent;
  if (/Android/.test(agent)) return "Android phone";
  if (/iPhone/.test(agent)) return "iPhone";
  if (/iPad/.test(agent)) return "iPad";
  if (/Windows/.test(agent)) return "Windows computer";
  if (/Mac OS X|Macintosh/.test(agent)) return "Mac";
  if (/Linux/.test(agent)) return "Linux computer";
  return "Device";
}

export function PairScreen({ onPaired }: { onPaired: () => void }) {
  const [code, setCode] = useState(codeFromLink);
  const [label, setLabel] = useState(deviceLabel);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const submit = async (given = code) => {
    if (!given.trim()) return;
    setBusy(true);
    setProblem(null);
    try {
      await pair(given, label);
      // The code is spent: keep it out of the address bar and history.
      history.replaceState(null, "", window.location.pathname);
      onPaired();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  // A pairing link carries its code: pair at once.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on open
  useEffect(() => {
    if (codeFromLink()) void submit(codeFromLink());
  }, []);

  // A new link opened in this same tab only changes the address.
  useEffect(() => {
    const again = () => {
      const next = codeFromLink();
      if (!next) return;
      setCode(next);
      void submit(next);
    };
    window.addEventListener("hashchange", again);
    return () => window.removeEventListener("hashchange", again);
  });

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background p-6 text-foreground">
      <form
        className="flex w-full max-w-sm flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="flex items-center gap-2">
          <img src="/logo.svg" alt="" className="size-7" />
          <h1 className="text-lg font-semibold tracking-tight">
            Connect to Anbo
          </h1>
        </div>
        <p className="text-sm text-muted-foreground">
          In Anbo on your computer, open Settings, Remote, then Pair a device.
          Scan its code, or type the code it shows here.
        </p>
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="text-muted-foreground">Code</span>
          <input
            value={code}
            onChange={(event) => setCode(event.target.value)}
            autoComplete="one-time-code"
            autoCapitalize="characters"
            spellCheck={false}
            placeholder="XXXX-XXXX-XXXX"
            className="h-11 rounded-md border border-border bg-card px-3 font-mono text-base tracking-widest outline-none focus:border-foreground/50"
          />
        </label>
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="text-muted-foreground">Name this device</span>
          <input
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            maxLength={60}
            className="h-11 rounded-md border border-border bg-card px-3 text-base outline-none focus:border-foreground/50"
          />
        </label>
        {problem && (
          <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive">
            {problem}
          </p>
        )}
        <Button type="submit" size="lg" disabled={busy || !code.trim()}>
          {busy ? "Connecting…" : "Connect"}
        </Button>
      </form>
    </div>
  );
}
