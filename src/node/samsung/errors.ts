import type { BackendFailure } from "../../backends/backend.ts";

/** Its message is for people, so it holds no address and no token. */
export class TvError extends Error {
  override readonly name = "TvError";
  readonly failure: BackendFailure;
  /** The TV's own number for the problem, if it gave one. */
  readonly tvCode: number | null;
  constructor(
    failure: BackendFailure,
    message: string,
    details: { code?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: details.cause });
    this.failure = failure;
    this.tvCode = details.code ?? null;
  }
}

/** The TV doesn't accept the token, or there is none yet. */
export class NotAllowedError extends TvError {
  constructor() {
    super(
      "retry",
      "The TV doesn't let the relay in. Connect it again with a new setup link, and choose Allow on the TV.",
    );
  }
}

export class UnreachableError extends TvError {
  constructor(cause?: unknown) {
    super(
      "retry",
      "The TV can't be reached. It may be off, or it may have a new address at home.",
      { cause },
    );
  }
}
