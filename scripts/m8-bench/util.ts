// Q01 — shared helpers for the offline M8 benchmark runner.
// Pure utilities only: canonical JSON, sha256, deterministic PRNG, percentiles.

import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Canonical JSON: sorted object keys, arrays keep order, no whitespace, undefined omitted. */
export function canonicalJson(value: unknown): string {
  const encode = (node: unknown): string => {
    if (node === null || node === undefined) return "null";
    if (typeof node === "number") return Number.isFinite(node) ? JSON.stringify(node) : "null";
    if (typeof node === "string" || typeof node === "boolean") return JSON.stringify(node);
    if (Array.isArray(node)) return `[${node.map((item) => encode(item)).join(",")}]`;
    if (typeof node === "object") {
      const record = node as Record<string, unknown>;
      const keys = Object.keys(record)
        .filter((key) => record[key] !== undefined && typeof record[key] !== "function")
        .sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${encode(record[key])}`).join(",")}}`;
    }
    return "null";
  };
  return encode(value);
}

export function stableDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/** Deterministic 32-bit PRNG (mulberry32). No Math.random anywhere. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function nowMs(): number {
  return performance.now();
}

export function sortedCopy(values: readonly string[]): string[] {
  return [...values].sort();
}

export function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = sortedCopy(a);
  const sb = sortedCopy(b);
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i += 1) if (sa[i] !== sb[i]) return false;
  return true;
}

export function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

/** Nearest-rank percentile on a copy (sorted ascending). Empty input returns 0. */
export function percentile(samples: readonly number[], p: number): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function mean(samples: readonly number[]): number {
  if (samples.length === 0) return 0;
  let total = 0;
  for (const sample of samples) total += sample;
  return total / samples.length;
}

export function median(samples: readonly number[]): number {
  return percentile(samples, 50);
}

export interface LatencySummary {
  samples: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

export function summarizeLatency(samples: readonly number[]): LatencySummary {
  return {
    samples: samples.length,
    p50: round3(percentile(samples, 50)),
    p95: round3(percentile(samples, 95)),
    p99: round3(percentile(samples, 99)),
    max: round3(samples.length > 0 ? Math.max(...samples) : 0),
    mean: round3(mean(samples)),
  };
}

export function formatPercent(n: number, N: number): string {
  if (N === 0) return "N/A (0/0)";
  return `${((n / N) * 100).toFixed(1)}% (${n}/${N})`;
}
