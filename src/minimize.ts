import type { DockviewApi, IDockviewPanel } from "dockview-react";

/**
 * Minimized pods stay mounted: the grid hides them and gives their space to
 * the rest, so the session, scrollback and unsaved edits are all exactly
 * where they were. The flag lives in the pod's params, and so is saved with
 * the layout along with the grid's own record of what is hidden.
 */
export const isMinimized = (panel: IDockviewPanel) =>
  !!(panel.params as { minimized?: boolean } | undefined)?.minimized;

/** The pods on screen, in grid order. */
export const visiblePods = (api: DockviewApi) => api.panels.filter((p) => !isMinimized(p));

export function minimizePod(api: DockviewApi, id: string) {
  const panel = api.getPanel(id);
  if (!panel || isMinimized(panel)) return;
  // Hiding works on a whole group; a pod stacked with others leaves it first.
  if (panel.group.panels.length > 1)
    panel.api.moveTo({ group: panel.group, position: "right" });
  panel.api.updateParameters({ minimized: true });
  panel.group.api.setVisible(false);
  keepActiveVisible(api);
}

export function restorePod(api: DockviewApi, id: string) {
  const panel = api.getPanel(id);
  if (!panel || !isMinimized(panel)) return;
  panel.api.updateParameters({ minimized: false });
  // Also leaves a maximized pod, which would otherwise cover this one.
  panel.group.api.setVisible(true);
  panel.api.setActive();
}

/**
 * Closing or hiding a pod can leave the focus on one that is out of sight,
 * where typing would go to a session nobody is looking at.
 */
export function keepActiveVisible(api: DockviewApi) {
  if (!api.activePanel || !isMinimized(api.activePanel)) return;
  const next = visiblePods(api)[0];
  if (next) next.api.setActive();
  else (document.activeElement as HTMLElement | null)?.blur();
}
