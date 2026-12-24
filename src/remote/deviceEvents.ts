/**
 * The event plugin for a paired device's page (round 185). What the page
 * listens to, Anbo listens to for it and sends on; what the page emits stays
 * in the page, except the few changes the computer has to hear as well (a
 * setting, a key, a theme): those go to Anbo, whose echo reaches the page.
 */
import {
  remoteEventDenied,
  SCREEN_SETTINGS,
  SHARED_EMITS,
} from "@/modules/remote/commands";
import { call } from "./connection";

type Listener = { event: string; handler: number };
type Runner = (callbackId: number, payload: unknown) => void;

const listeners = new Map<number, Listener>();
let nextEventId = 1;
let run: Runner = () => {};

export function setEventRunner(runner: Runner): void {
  run = runner;
}

function hostHears(event: string): boolean {
  return !remoteEventDenied(event);
}

/** Whether an event tells of a setting each screen has for itself. */
function ofThisScreen(event: string, payload: unknown): boolean {
  return (
    event === "anbo://prefs-changed" &&
    SCREEN_SETTINGS.has((payload as { key?: unknown } | null)?.key)
  );
}

function deliverLocal(event: string, payload: unknown): void {
  for (const [id, listener] of listeners) {
    if (listener.event !== event) continue;
    run(listener.handler, { event, id, payload });
  }
}

/** An event Anbo heard for one of this page's listeners. */
export function deliverEvent(id: number, event: string, payload: unknown) {
  const listener = listeners.get(id);
  if (!listener || ofThisScreen(event, payload)) return;
  run(listener.handler, { event, id, payload });
}

/** Anbo forgets a page's listeners when it goes; a page back asks again. */
export function relistenAll(): Promise<unknown> {
  const all = [...listeners.entries()]
    .filter(([, l]) => hostHears(l.event))
    .map(([id, l]) => ({ id, event: l.event }));
  return call("event.relisten", { listeners: all }).catch(() => null);
}

export function unregisterListener(_event: string, eventId: number): void {
  listeners.delete(eventId);
}

/** A `plugin:event|…` call from the page. */
export function eventCall(
  command: string,
  args: Record<string, unknown>,
): unknown {
  const event = String(args.event ?? "");
  switch (command) {
    case "listen": {
      const id = nextEventId++;
      listeners.set(id, { event, handler: Number(args.handler) });
      if (hostHears(event)) {
        void call("event.listen", { id, event }).catch(() => {});
      }
      return id;
    }
    case "unlisten": {
      const id = Number(args.eventId);
      const had = listeners.delete(id);
      if (had || hostHears(event)) {
        void call("event.unlisten", { id }).catch(() => {});
      }
      return null;
    }
    case "emit":
    case "emit_to":
      if (SHARED_EMITS.has(event) && !ofThisScreen(event, args.payload)) {
        // Anbo's echo of it reaches this page's own listeners.
        void call("event.emit", { event, payload: args.payload }).catch(
          () => {},
        );
      } else {
        deliverLocal(event, args.payload);
      }
      return null;
    default:
      return null;
  }
}
