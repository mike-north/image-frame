export type RelayErrorCode =
  | "invalid_input"
  | "not_set_up"
  | "frame_not_found"
  | "task_not_found"
  | "too_late"
  | "resting"
  | "file_too_large"
  | "limit_reached"
  | "backend_failed"
  | "stopped"
  | "not_ready"
  | "not_allowed"
  | "internal";

export const HTTP_STATUS: Record<RelayErrorCode, number> = {
  invalid_input: 400,
  not_set_up: 409,
  frame_not_found: 404,
  task_not_found: 404,
  too_late: 409,
  resting: 409,
  file_too_large: 413,
  limit_reached: 429,
  backend_failed: 502,
  stopped: 503,
  not_ready: 503,
  not_allowed: 403,
  internal: 500,
};

/** A failure that is safe to show, with what to do about it. */
export class RelayError extends Error {
  override readonly name = "RelayError";
  readonly code: RelayErrorCode;
  readonly nextStep: string;

  constructor(code: RelayErrorCode, message: string, nextStep: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.nextStep = nextStep;
  }

  get httpStatus(): number {
    return HTTP_STATUS[this.code];
  }

  toBody() {
    return { code: this.code, message: this.message, next_step: this.nextStep };
  }
}

/** Anything unexpected is logged and hidden, so that no detail of it leaks. */
export function asRelayError(error: unknown): RelayError {
  if (error instanceof RelayError) return error;
  console.error("Unexpected failure", error);
  return new RelayError("internal", "Something went wrong in the relay.", "Try again later.");
}
