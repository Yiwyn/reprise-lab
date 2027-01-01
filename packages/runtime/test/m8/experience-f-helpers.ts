// Shared helpers for the M8.3 F-agent tests (C03 experiments/receipts, C04 policy/exposure).
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface TestHome {
  home: string;
  cleanup: () => void;
}

/** Temporary $AGENT_HOME (synthetic data only). Call cleanup() in afterEach. */
export function makeAgentHome(prefix = "reprise-m8f-"): TestHome {
  const home = mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    home,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

export interface TestClock {
  now: () => number;
  set: (value: number) => void;
  advance: (ms: number) => void;
}

export function makeClock(start: number): TestClock {
  let current = start;
  return {
    now: () => current,
    set: (value: number) => {
      current = value;
    },
    advance: (ms: number) => {
      current += ms;
    },
  };
}
