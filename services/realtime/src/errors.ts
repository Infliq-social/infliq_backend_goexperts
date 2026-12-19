export type ErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION'
  | 'RATE_LIMITED'
  | 'BLOCKED'
  | 'PRIVACY'
  | 'BUSY'
  | 'IN_CALL'
  | 'ANSWERED_ELSEWHERE'
  | 'INVALID_STATE'
  | 'CONFLICT'
  | 'UNAVAILABLE'
  | 'INTERNAL';

const STATUS: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VALIDATION: 400,
  RATE_LIMITED: 429,
  BLOCKED: 403,
  PRIVACY: 403,
  BUSY: 409,
  IN_CALL: 409,
  ANSWERED_ELSEWHERE: 409,
  INVALID_STATE: 409,
  CONFLICT: 409,
  UNAVAILABLE: 503,
  INTERNAL: 500,
};

export class AppError extends Error {
  readonly status: number;

  constructor(readonly code: ErrorCode, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.status = STATUS[code];
  }
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  return new AppError('INTERNAL', 'Something went wrong. Try again.');
}
