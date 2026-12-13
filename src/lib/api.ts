import { NextResponse } from "next/server";
import { ERROR_STATUS, type ApiResponse, type ErrorCode } from "@/lib/api-response";
import { logError, logEvent } from "@/lib/log";
import { QuotaExceededError } from "@/lib/quota";

export const ok = <T>(data: T, status = 200) =>
  NextResponse.json<ApiResponse<T>>({ success: true, data }, { status });

/** Error response. Status defaults to ERROR_STATUS[code]; `details` is optional structured context. */
export const fail = (code: ErrorCode, error: string, opts: { status?: number; details?: unknown } = {}) =>
  NextResponse.json<ApiResponse<never>>(
    opts.details === undefined ? { success: false, error, code } : { success: false, error, code, details: opts.details },
    { status: opts.status ?? ERROR_STATUS[code] },
  );

/**
 * Wraps a route handler so an unexpected throw becomes a 500 INTERNAL envelope
 * (logged, message not leaked) instead of Next's HTML error page. A QuotaExceededError becomes 402 QUOTA_EXCEEDED.
 */
export function withErrors<A extends unknown[]>(handler: (...args: A) => Promise<Response>) {
  return async (...args: A): Promise<Response> => {
    try {
      return await handler(...args);
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        logEvent("api", "quota_exceeded", { ...err.details });
        return fail("QUOTA_EXCEEDED", "Monthly token limit reached. Upgrade to Pro to keep going.", { details: err.details });
      }
      const req = args[0];
      logError("api", "unhandled", err, { url: req instanceof Request ? req.url : undefined });
      return fail("INTERNAL", "Something went wrong");
    }
  };
}
