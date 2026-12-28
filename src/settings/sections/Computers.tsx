"use no memo"; // Its countdown and "x min ago" come anew every second.

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Computer } from "@/modules/computers/summary";
import { ComputerIcon, PlusSignIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { type ReactNode, useEffect, useState } from "react";
import { AllowedRow, OneTimeCode } from "./remoteParts";
import { ago, countdown } from "./remoteShared";

export type PublicState = {
  host: string | null;
  joined: string | null;
  tunnel: "off" | "starting" | "online" | "failed";
  error: string | null;
  signedIn: boolean;
};

type Offer = { code: string; expiresMs: number; host: string; link: string };

function Note({ children }: { children: ReactNode }) {
  return <p className="text-[11.5px] text-muted-foreground">{children}</p>;
}

/**
 * The user's computers in one Anbo (round 217). The computer that shows the
 * code gets the other one into its sidebar and controls it; the other needs
 * no account and no open port.
 */
export function Computers({
  computers,
  reach,
  now,
  onChanged,
  onProblem,
}: {
  computers: Computer[];
  reach: PublicState;
  now: number;
  onChanged: () => Promise<void>;
  onProblem: (problem: string | null) => void;
}) {
  const [offer, setOffer] = useState<Offer | null>(null);
  const [joining, setJoining] = useState(false);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState<"signIn" | "code" | "join" | "drop" | null>(
    null,
  );
  const [known, setKnown] = useState(0);
  const count = computers.length;

  // A computer came in with the code: the code is spent.
  useEffect(() => {
    if (offer && count > known) setOffer(null);
  }, [offer, count, known]);
  const spent = offer !== null && offer.expiresMs <= now;
  useEffect(() => {
    if (spent) setOffer(null);
  }, [spent]);

  const run = async (
    what: NonNullable<typeof busy>,
    task: () => Promise<unknown>,
  ) => {
    setBusy(what);
    onProblem(null);
    try {
      await task();
      await onChanged();
    } catch (error) {
      onProblem(String(error));
    } finally {
      setBusy(null);
    }
  };

  const add = () =>
    run("code", async () => {
      setJoining(false);
      setKnown(count);
      setOffer(await invoke<Offer>("remote_computer_code"));
    });
  const signIn = () => run("signIn", () => invoke("remote_cloudflare_sign_in"));
  const join = () =>
    run("join", async () => {
      await invoke("remote_join", { address: link, code: "" });
      setJoining(false);
      setLink("");
    });

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium tracking-tight text-muted-foreground">
          Your other computers
        </span>
        <div className="flex gap-1.5">
          {!joining && !offer && !reach.joined ? (
            <Button size="sm" variant="ghost" onClick={() => setJoining(true)}>
              Join another Anbo
            </Button>
          ) : null}
          {offer ? null : reach.signedIn ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => void add()}
            >
              <HugeiconsIcon icon={PlusSignIcon} size={14} />
              {busy === "code" ? "Making a code…" : "Add a computer"}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => void signIn()}
            >
              {busy === "signIn"
                ? "Waiting for the browser…"
                : "Sign in to Cloudflare"}
            </Button>
          )}
        </div>
      </div>

      {offer ? (
        <div className="flex rounded-lg border border-border/60 bg-card/60 p-3">
          <OneTimeCode
            lead="On the other computer, open Anbo's Settings, then Remote access, then Join another Anbo, and paste this link there:"
            code={offer.code}
            note={`${offer.host} · good for one computer, for ${countdown(offer.expiresMs - now)} more. That computer's Anbo can then be used from here in full.`}
            copies={offer.link}
            copyLabel="Copy link"
            onCancel={() => {
              void invoke("remote_pair_cancel", { code: offer.code });
              setOffer(null);
            }}
          />
        </div>
      ) : null}

      {joining ? (
        <form
          className="flex flex-col gap-2 rounded-lg border border-border/60 bg-card/60 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (link.trim()) void join();
          }}
        >
          <p className="text-[12px]">
            Paste the link the other Anbo shows under Add a computer. It gets
            full use of this computer's Anbo: its terminals, files and agents.
          </p>
          <Input
            autoFocus
            value={link}
            onChange={(event) => setLink(event.target.value)}
            placeholder="https://…/#join=…"
            aria-label="The other Anbo's link"
            className="font-mono text-[12px]"
          />
          <div className="flex gap-2">
            <Button
              size="sm"
              type="submit"
              disabled={busy !== null || !link.trim()}
            >
              {busy === "join" ? "Joining…" : "Join"}
            </Button>
            <Button
              size="sm"
              type="button"
              variant="ghost"
              onClick={() => setJoining(false)}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : null}

      {reach.joined ? (
        <AllowedRow
          icon={ComputerIcon}
          label={`${reach.joined} uses this computer`}
          detail={`At ${reach.host ?? ""}. Its sidebar lists this Anbo's workspaces and agents.`}
          onRevoke={() => void run("drop", () => invoke("remote_address_drop"))}
          revokeLabel="Leave"
        />
      ) : null}

      {computers.map((computer) => (
        <AllowedRow
          key={computer.id}
          icon={ComputerIcon}
          label={
            <>
              {computer.name}
              {computer.online ? (
                <span className="rounded-full bg-emerald-500/15 px-1.5 text-[10px] font-normal text-emerald-600 dark:text-emerald-400">
                  online
                </span>
              ) : null}
            </>
          }
          detail={[
            computer.host,
            computer.version ? `Anbo ${computer.version}` : null,
            computer.online
              ? null
              : (computer.error ??
                (computer.lastSeenMs
                  ? `last there ${ago(computer.lastSeenMs, now)}`
                  : "connecting")),
          ]
            .filter(Boolean)
            .join(" · ")}
          onRevoke={() =>
            void run("drop", () =>
              invoke("remote_computer_remove", { id: computer.id }),
            )
          }
          revokeLabel="Remove"
        />
      ))}

      {count === 0 && !offer && !joining && !reach.joined ? (
        <Note>
          {reach.signedIn
            ? "Add your other computers to see and use their workspaces and agents here, whatever network they are on."
            : "To add computers from any network, sign in to a Cloudflare account that has a domain. Only this computer needs it."}
        </Note>
      ) : null}
    </div>
  );
}
