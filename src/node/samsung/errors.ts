import {
  BACKEND_REASONS,
  type BackendFailure,
  type BackendReason,
} from "../../backends/backend.ts";

/** Its message is for people, so it holds no address and no token. */
export class TvError extends Error {
  override readonly name = "TvError";
  readonly reason: BackendReason;
  /** The TV's own number for the problem, if it gave one. */
  readonly tvCode: number | null;
  constructor(
    reason: BackendReason,
    message: string,
    details: { code?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: details.cause });
    this.reason = reason;
    this.tvCode = details.code ?? null;
  }

  get failure(): BackendFailure {
    return BACKEND_REASONS[this.reason];
  }
}

/** The TV doesn't accept the token, or there is none yet. */
export class NotAllowedError extends TvError {
  constructor() {
    super(
      "not_authorized",
      "The TV doesn't let the relay in. Connect it again with a new setup link, and choose Allow on the TV.",
    );
  }
}

/** Nothing at its addresses says that it is this TV. */
export class UnreachableError extends TvError {
  constructor(cause?: unknown) {
    super(
      "offline",
      "The TV can't be reached. It may be off. If it is on, look for a new address in its network settings, and connect it again with that one.",
      { cause },
    );
  }
}

/** The TV says what it is, so its address is right. */
export class NoConnectionError extends TvError {
  constructor(cause?: unknown) {
    super(
      "offline",
      "The TV is on the network, but doesn't take the relay's connection. It may be turning on or off. If this goes on, unplug the TV for a minute.",
      { cause },
    );
  }
}
