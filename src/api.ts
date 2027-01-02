import { z } from "zod";
import { CallLimitError } from "./calls.ts";
import { asRelayError, RelayError } from "./errors.ts";
import type { KeyRights, Relay } from "./relay.ts";
import { command, frameDetails, picture, restSending } from "./shapes.ts";

export const MAX_WAIT_SECONDS = 50;

const sendJson = z.object({ ...picture, ...restSending });

/** The REST API, for programs. The caller has already been checked. */
export async function handleApi(
  relay: Relay,
  request: Request,
  rights: KeyRights,
): Promise<Response> {
  try {
    await relay.mustBeReady();
    const response = await route(relay, request, rights);
    relay.mustBeStored();
    return response;
  } catch (error) {
    const known = withReason(asRelayError(error));
    return Response.json({ error: known.toBody() }, { status: known.httpStatus });
  }
}

/** A frame that can't be reached because the day's calls are used up isn't resting. */
function withReason(error: RelayError): RelayError {
  if (error.code !== "resting" || !(error.cause instanceof CallLimitError)) return error;
  return new RelayError("limit_reached", error.cause.message, error.nextStep);
}

/** All that a key for pictures may do. Whatever isn't here is refused, also what is added later. */
const FOR_PICTURES = [
  /^GET frames$/,
  /^GET frames\/[^/]+$/,
  /^GET frames\/[^/]+\/current-picture$/,
  /^POST frames\/[^/]+\/pictures$/,
  /^(GET|DELETE) tasks\/[^/]+$/,
];

async function route(relay: Relay, request: Request, rights: KeyRights): Promise<Response> {
  const url = new URL(request.url);
  const address = url.pathname.replace(/^\/api\/v1\//, "");
  const asked = `${request.method} ${address}`;
  if (rights !== "everything" && !FOR_PICTURES.some((allowed) => allowed.test(asked))) {
    throw new RelayError(
      "not_allowed",
      "This API key may only look at frames and send pictures.",
      "The owner can make a key that may do everything, on the relay's owner page.",
    );
  }
  const path = address.split("/");
  const [collection, id = "", action] = path.map(decode);
  const is = (method: string, name: string, length: number) =>
    request.method === method && collection === name && path.length === length;

  if (is("GET", "frames", 1)) return Response.json(await relay.listFrames());
  if (is("GET", "frames", 2)) {
    await relay.queue.refresh([id]);
    return Response.json(relay.queue.frame(id));
  }
  if (is("PATCH", "frames", 2)) {
    return Response.json(relay.queue.describe(id, parse(frameDetails, await json(request))));
  }
  if (is("GET", "frames", 3) && action === "current-picture") {
    return Response.json(await relay.queue.currentPicture(id));
  }
  if (is("POST", "frames", 3) && action === "pictures") {
    const { send_before, ...input } = parse(sendJson, await json(request));
    const task = await relay.send({
      frame_id: id,
      ...input,
      ...(send_before && { send_before: Date.parse(send_before) }),
    });
    return Response.json(task, {
      status: 202,
      headers: { Location: `/api/v1/tasks/${task.task_id}` },
    });
  }
  if (is("POST", "frames", 3) && action === "commands") {
    const input = parse(command, await json(request));
    return Response.json(await relay.sendCommand({ frame_id: id, ...input }));
  }
  if (is("GET", "tasks", 2)) {
    const seconds = Number(url.searchParams.get("wait") ?? 0);
    const wait = Math.min(Math.max(seconds || 0, 0), MAX_WAIT_SECONDS);
    return Response.json(await relay.queue.wait(id, wait * 1000));
  }
  if (is("DELETE", "tasks", 2)) return Response.json(relay.queue.cancel(id));
  if (is("POST", "setup-links", 1)) {
    return Response.json(await relay.createSetupLink(url.origin), { status: 201 });
  }
  return Response.json(
    {
      error: {
        code: "not_found",
        message: "There is nothing at this address.",
        next_step: "See guides/rest.md in the relay's repository.",
      },
    },
    { status: 404 },
  );
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

async function json(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw invalid("The request's body is not JSON.");
  }
}

function parse<Shape extends z.ZodType>(shape: Shape, value: unknown): z.infer<Shape> {
  const result = shape.safeParse(value);
  if (!result.success) throw invalid(z.prettifyError(result.error));
  return result.data;
}

const invalid = (message: string) =>
  new RelayError("invalid_input", message, "See guides/rest.md in the relay's repository.");
