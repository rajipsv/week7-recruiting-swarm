/**
 * Machine-readable API error codes and their default HTTP status.
 * Client-safe: no Next.js imports, so components can import ErrorCode too.
 */
export const ERROR_STATUS = {
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  VALIDATION_FAILED: 400,
  INVALID_FILE: 400,
  FILE_TOO_LARGE: 413,
  INVALID_STAGE: 409,
  CONFLICT: 409,
  WORKFLOW_NOT_WAITING: 409,
  ALREADY_BOOKED: 409,
  SLOT_TAKEN: 409,
  CALENDAR_UNAVAILABLE: 503,
  SLOT_NOT_OFFERED: 400,
  LINK_EXPIRED: 410,
  INVALID_SIGNATURE: 401,
  NOT_CONFIGURED: 503,
  QUOTA_EXCEEDED: 402,
  WORKFLOW_START_FAILED: 500,
  INTERNAL: 500,
} as const satisfies Record<string, number>;

export type ErrorCode = keyof typeof ERROR_STATUS;

export type ApiResponse<T> =
  | { success: true; data: T }
  | { success: false; error: string; code: ErrorCode; details?: unknown };
