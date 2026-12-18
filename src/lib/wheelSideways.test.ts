import { describe, expect, it, vi } from "vitest";
import { scrollSidewaysOnWheel, sidewaysWheelDelta } from "./wheelSideways";

type Listener = (event: WheelEvent) => void;

function fakeStrip(scrollWidth: number, clientWidth: number) {
  const listeners = new Map<string, { fn: Listener; options: unknown }>();
  const strip = {
    scrollWidth,
    clientWidth,
    scrollLeft: 0,
    addEventListener: (type: string, fn: Listener, options: unknown) => {
      listeners.set(type, { fn, options });
    },
    removeEventListener: (type: string, fn: Listener) => {
      if (listeners.get(type)?.fn === fn) listeners.delete(type);
    },
  };
  const wheel = (init: Partial<WheelEvent>) => {
    const event = {
      deltaX: 0,
      deltaY: 0,
      deltaMode: 0,
      ctrlKey: false,
      preventDefault: vi.fn(),
      ...init,
    } as unknown as WheelEvent;
    listeners.get("wheel")?.fn(event);
    return event;
  };
  return { strip, listeners, wheel };
}

describe("sidewaysWheelDelta", () => {
  it("turns an up-and-down wheel into a sideways move", () => {
    expect(
      sidewaysWheelDelta({ deltaX: 0, deltaY: 100, deltaMode: 0 }, 300),
    ).toBe(100);
    expect(
      sidewaysWheelDelta({ deltaX: 0, deltaY: -3, deltaMode: 1 }, 300),
    ).toBe(-120);
    expect(
      sidewaysWheelDelta({ deltaX: 0, deltaY: 1, deltaMode: 2 }, 300),
    ).toBe(300);
  });

  it("leaves a sideways turn to the browser", () => {
    expect(
      sidewaysWheelDelta({ deltaX: 40, deltaY: 10, deltaMode: 0 }, 300),
    ).toBe(0);
    expect(
      sidewaysWheelDelta({ deltaX: 0, deltaY: 0, deltaMode: 0 }, 300),
    ).toBe(0);
  });
});

describe("scrollSidewaysOnWheel", () => {
  it("scrolls a strip wider than its box and keeps within its ends", () => {
    const { strip, listeners, wheel } = fakeStrip(1000, 300);
    const stop = scrollSidewaysOnWheel(strip as unknown as HTMLElement);
    expect(listeners.get("wheel")?.options).toEqual({ passive: false });

    const down = wheel({ deltaY: 100 });
    expect(strip.scrollLeft).toBe(100);
    expect(down.preventDefault).toHaveBeenCalled();

    wheel({ deltaY: 5000 });
    expect(strip.scrollLeft).toBe(700);
    const atEnd = wheel({ deltaY: 100 });
    expect(strip.scrollLeft).toBe(700);
    expect(atEnd.preventDefault).not.toHaveBeenCalled();

    wheel({ deltaY: -5000 });
    expect(strip.scrollLeft).toBe(0);

    stop();
    expect(listeners.has("wheel")).toBe(false);
  });

  it("does nothing for a strip that fits, for a zoom, or a sideways swipe", () => {
    const fits = fakeStrip(300, 300);
    scrollSidewaysOnWheel(fits.strip as unknown as HTMLElement);
    expect(fits.wheel({ deltaY: 100 }).preventDefault).not.toHaveBeenCalled();
    expect(fits.strip.scrollLeft).toBe(0);

    const wide = fakeStrip(1000, 300);
    scrollSidewaysOnWheel(wide.strip as unknown as HTMLElement);
    wide.wheel({ deltaY: 100, ctrlKey: true });
    wide.wheel({ deltaX: 80, deltaY: 10 });
    expect(wide.strip.scrollLeft).toBe(0);
  });
});
