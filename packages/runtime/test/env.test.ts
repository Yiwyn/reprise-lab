import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyDotenvFiles, parseDotenv } from "../src/env.js";

describe(".env loading (ADR-019)", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "dotenv-test-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("parses comments, export prefixes, quoting and inline comments", () => {
    const parsed = parseDotenv(
      [
        "﻿# comment",
        "",
        "CRM_TOKEN=abc-123",
        "export API_BASE=https://crm.example.com/v1 # trailing comment",
        'QUOTED="line1\\nline2 \\"q\\" \\\\ end"',
        "SINGLE='keep $NOT_EXPANDED and # hash'",
        "BASE64=YWJj==  ",
        "EMPTY=",
        "  SPACED  =  padded value  ",
      ].join("\r\n"),
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.values).toEqual({
      CRM_TOKEN: "abc-123",
      API_BASE: "https://crm.example.com/v1",
      QUOTED: 'line1\nline2 "q" \\ end',
      SINGLE: "keep $NOT_EXPANDED and # hash",
      BASE64: "YWJj==",
      EMPTY: "",
      SPACED: "padded value",
    });
  });

  it("reports malformed lines without dropping valid ones", () => {
    const parsed = parseDotenv(
      ["NO_EQUALS", "1BAD=value", 'UNCLOSED="abc', "OK=1", "BAD_QUOTE='x' extra", 'EXTRA="x" extra'].join("\n"),
    );
    expect(parsed.values).toEqual({ OK: "1" });
    expect(parsed.errors).toHaveLength(5);
    expect(parsed.errors[0]).toContain("第 1 行");
  });

  it("applies files in order with real environment variables taking precedence", () => {
    const homeEnv = path.join(tmp, "home.env");
    const workspaceEnv = path.join(tmp, "workspace.env");
    const missing = path.join(tmp, "missing.env");
    writeFileSync(homeEnv, "SHARED=from-home\nHOME_ONLY=home\nREAL=from-home\n", "utf8");
    writeFileSync(workspaceEnv, "SHARED=from-workspace\nWORKSPACE_ONLY=ws\nREAL=from-workspace\n", "utf8");
    const env: NodeJS.ProcessEnv = { REAL: "from-process" };

    const result = applyDotenvFiles([homeEnv, missing, workspaceEnv], env);
    expect(result.loadedFiles).toEqual([homeEnv, workspaceEnv]);
    expect(env).toEqual({
      REAL: "from-process",
      SHARED: "from-workspace",
      HOME_ONLY: "home",
      WORKSPACE_ONLY: "ws",
    });
    expect(result.appliedKeys.sort()).toEqual(["HOME_ONLY", "SHARED", "WORKSPACE_ONLY"]);
    expect(result.skippedKeys).toEqual(["REAL"]);
    expect(result.errors).toEqual([]);
  });

  it("collects errors from bad files and still applies the rest", () => {
    const bad = path.join(tmp, "bad.env");
    writeFileSync(bad, "GOOD=1\nBROKEN LINE\n", "utf8");
    const env: NodeJS.ProcessEnv = {};
    const result = applyDotenvFiles([bad, path.join(tmp, "nope.env")], env);
    expect(env.GOOD).toBe("1");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(bad);
    expect(result.loadedFiles).toEqual([bad]);
  });
});
