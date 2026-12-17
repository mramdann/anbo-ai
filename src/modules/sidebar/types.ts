export type SidebarViewId = "agents" | "explorer" | "source-control";

export function isSidebarView(value: unknown): value is SidebarViewId {
  return (
    value === "agents" || value === "explorer" || value === "source-control"
  );
}
