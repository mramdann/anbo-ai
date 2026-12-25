"use client";

import { passesEvery } from "@/lib/beat";
import { cn } from "@/lib/utils";
import type { CSSProperties, ElementType } from "react";
import { createElement, memo, useMemo } from "react";

/** The light crosses the text once in this long and rests in between: one
 *  that never stopped drew the window at the display rate for as long as an
 *  agent worked (round 212). */
const crossing = passesEvery(4_800);

export interface TextShimmerProps {
  children: string;
  as?: ElementType;
  className?: string;
  duration?: number;
  spread?: number;
}

const ShimmerComponent = ({
  children,
  as: Component = "p",
  className,
  duration = 1.4,
  spread = 2,
}: TextShimmerProps) => {
  const dynamicSpread = useMemo(
    () => (children?.length ?? 0) * spread,
    [children, spread]
  );

  return createElement(
    Component,
    {
      ref: crossing,
      className: cn(
        "anbo-shimmer relative inline-block bg-clip-text text-transparent",
        className
      ),
      style: {
        "--shimmer-spread": `${dynamicSpread}px`,
        "--shimmer-duration": `${duration}s`,
      } as CSSProperties,
    },
    children
  );
};

export const Shimmer = memo(ShimmerComponent);
