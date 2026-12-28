/** Dispatched on window when the session list changes outside the sidebar (e.g. restoring an archived session in settings). */
export const SESSION_LIST_CHANGED_EVENT = "reprise-lab:sessions-changed";

export function notifySessionListChanged(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SESSION_LIST_CHANGED_EVENT));
}
