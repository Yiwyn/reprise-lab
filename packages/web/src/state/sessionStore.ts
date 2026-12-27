import { create } from "zustand";
import type { SessionEvent, SessionSnapshot } from "@reprise-lab/protocol";
import {
  applySessionEvent,
  initialSessionState,
  stateFromSnapshot,
  type ConnectionStatus,
  type SessionViewState,
} from "./reducer";

interface SessionStore extends SessionViewState {
  loadSnapshot(snapshot: SessionSnapshot, connection?: ConnectionStatus): void;
  applyEvent(event: SessionEvent): void;
  setConnection(connection: ConnectionStatus): void;
  clearError(): void;
  reset(): void;
}

export const useSessionStore = create<SessionStore>((set) => ({
  ...initialSessionState,
  loadSnapshot: (snapshot, connection) =>
    set((state) => stateFromSnapshot(snapshot, connection ?? state.connection)),
  applyEvent: (event) => set((state) => applySessionEvent(state, event)),
  setConnection: (connection) => set({ connection }),
  clearError: () => set({ lastError: null }),
  reset: () => set((state) => ({ ...initialSessionState, connection: state.connection })),
}));
