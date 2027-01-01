import type { ApiError, ErrorCode } from "@reprise-lab/protocol";

/** M8: structured error details surfaced to API clients (docs/m8/04-product.md W01). */
export interface RuntimeErrorDetails {
  reasonCode?: string;
  nextAction?: string;
  currentRevision?: number;
  retryable?: boolean;
}

export class RuntimeError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details: RuntimeErrorDetails = {},
  ) {
    super(message);
    this.name = "RuntimeError";
  }
}

export function toErrorPayload(err: unknown): ApiError {
  if (err instanceof RuntimeError) {
    return {
      code: err.code,
      message: err.message,
      ...(err.details.reasonCode !== undefined ? { reasonCode: err.details.reasonCode } : {}),
      ...(err.details.nextAction !== undefined ? { nextAction: err.details.nextAction } : {}),
      ...(err.details.currentRevision !== undefined ? { currentRevision: err.details.currentRevision } : {}),
      ...(err.details.retryable !== undefined ? { retryable: err.details.retryable } : {}),
    };
  }
  if (err instanceof Error) return { code: "INTERNAL", message: err.message };
  return { code: "INTERNAL", message: String(err) };
}
