/** Where the user is, as Anbo's foreground watch tells it (dock.rs `Front`):
 * in Anbo's window or the page its dock shows (`page`), or elsewhere. */
export type WindowFront = { front: boolean; seq: number; page?: boolean };

/** Keeps the newest word on where the user is. A reply to an ask can arrive
 * after an event newer than it, so the watch's change count decides.
 * `onPage` hears each time their input goes into the page the dock shows: a
 * click inside that page reaches no document of Anbo's, and this is all that
 * says the user is on it. */
export function createWindowFront(
  onChange: () => void,
  request: () => Promise<WindowFront>,
  onPage: () => void = () => {},
) {
  let front = false;
  let page = false;
  let seq = -1;
  const note = (next: WindowFront) => {
    if (next.seq < seq) return;
    seq = next.seq;
    const onto = next.page === true && !page;
    page = next.page === true;
    if (onto) onPage();
    if (next.front === front) return;
    front = next.front;
    onChange();
  };
  return {
    current: () => front,
    /** Whether their input is in the page the dock shows, by the last word. */
    onPage: () => page,
    note,
    /** Where the user is now, or the last word when Windows cannot be asked. */
    ask: () =>
      request().then(
        (next) => {
          note(next);
          return front;
        },
        () => front,
      ),
  };
}
