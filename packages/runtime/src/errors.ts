import type { ErrorCode } from "@reprise-lab/protocol";

export class RuntimeError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RuntimeError";
  }
}

export function toErrorPayload(err: unknown): { code: ErrorCode; message: string } {
  if (err instanceof RuntimeError) return { code: err.code, message: err.message };
  if (err instanceof Error) return { code: "INTERNAL", message: err.message };
  return { code: "INTERNAL", message: String(err) };
}
