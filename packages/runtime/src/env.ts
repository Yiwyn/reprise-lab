// .env loading for the server process (ADR-019).
// Loads KEY=VALUE pairs from $AGENT_HOME/.env and $AGENT_WORKSPACE/.env into process.env so
// MCP `${VAR}` interpolation and skill bash commands can read secrets without exposing them via APIs.
import { existsSync, readFileSync } from "node:fs";

export interface DotenvParseResult {
  values: Record<string, string>;
  errors: string[];
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseDoubleQuoted(raw: string): { value?: string; error?: string } {
  let out = "";
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\") {
      const next = raw[i + 1];
      if (next === "n") {
        out += "\n";
        i++;
      } else if (next === "r") {
        out += "\r";
        i++;
      } else if (next === "t") {
        out += "\t";
        i++;
      } else if (next === '"' || next === "\\") {
        out += next;
        i++;
      } else {
        out += ch;
      }
    } else if (ch === '"') {
      const rest = raw.slice(i + 1).trim();
      if (rest && !rest.startsWith("#")) return { error: "引号后存在多余内容" };
      return { value: out };
    } else {
      out += ch;
    }
  }
  return { error: "双引号未闭合" };
}

/**
 * Parse a .env document. Supported syntax:
 * - blank lines and `#` comments
 * - optional `export ` prefix
 * - `KEY=VALUE`; double-quoted values support \n \r \t \" \\; single-quoted values are literal
 * - unquoted values end at an inline comment (` #...`) and are trimmed
 * Variable references inside values are NOT expanded (kept literal).
 */
export function parseDotenv(content: string): DotenvParseResult {
  const values: Record<string, string> = {};
  const errors: string[] = [];
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    let line = lines[index]!.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) {
      errors.push(`第 ${index + 1} 行缺少 KEY=VALUE`);
      continue;
    }
    const key = line.slice(0, eq).trim();
    if (!KEY_RE.test(key)) {
      errors.push(`第 ${index + 1} 行变量名不合法：${key}`);
      continue;
    }
    let raw = line.slice(eq + 1).trim();
    if (raw.startsWith('"')) {
      const parsed = parseDoubleQuoted(raw);
      if (parsed.error !== undefined) {
        errors.push(`第 ${index + 1} 行 ${parsed.error}`);
        continue;
      }
      values[key] = parsed.value ?? "";
    } else if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1);
      if (end === -1) {
        errors.push(`第 ${index + 1} 行单引号未闭合`);
        continue;
      }
      const rest = raw.slice(end + 1).trim();
      if (rest && !rest.startsWith("#")) {
        errors.push(`第 ${index + 1} 行引号后存在多余内容`);
        continue;
      }
      values[key] = raw.slice(1, end);
    } else {
      const commentAt = raw.search(/\s#/);
      if (commentAt >= 0) raw = raw.slice(0, commentAt).trim();
      values[key] = raw;
    }
  }
  return { values, errors };
}

export interface DotenvLoadResult {
  /** Existing files that were read, in load order. */
  loadedFiles: string[];
  /** Keys copied into env from the files. */
  appliedKeys: string[];
  /** Keys present in the files but skipped because the process environment already defines them. */
  skippedKeys: string[];
  errors: string[];
}

/**
 * Apply .env files to `env` (defaults to process.env). Later files override earlier files, while
 * variables already present in the real environment always win. Values are never logged or returned
 * to clients; only key names and counts are reported.
 */
export function applyDotenvFiles(files: string[], env: NodeJS.ProcessEnv = process.env): DotenvLoadResult {
  const merged = new Map<string, string>();
  const loadedFiles: string[] = [];
  const errors: string[] = [];
  for (const file of files) {
    if (!file || !existsSync(file)) continue;
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch (err) {
      errors.push(`${file}：${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const parsed = parseDotenv(content);
    loadedFiles.push(file);
    for (const error of parsed.errors) errors.push(`${file}：${error}`);
    for (const [key, value] of Object.entries(parsed.values)) merged.set(key, value);
  }
  const appliedKeys: string[] = [];
  const skippedKeys: string[] = [];
  for (const [key, value] of merged) {
    if (env[key] !== undefined) {
      skippedKeys.push(key);
      continue;
    }
    env[key] = value;
    appliedKeys.push(key);
  }
  return { loadedFiles, appliedKeys, skippedKeys, errors };
}
