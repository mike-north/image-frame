import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { version } from "../package.json";
import { asRelayError } from "./errors.ts";
import type { FrameDetails } from "./queue.ts";
import type { CommandInput, Relay, SendInput, SetupLink } from "./relay.ts";
import {
  command,
  commandAnswer,
  currentPicture,
  frame,
  frameDetails,
  frameList,
  picture,
  sending,
  setupLink,
  task,
} from "./shapes.ts";

/** Below the time after which apps give up on a tool. */
const MAX_WAIT_SECONDS = 50;

const INSTRUCTIONS = `This is the owner's personal relay to the picture frames at home. It delivers finished pictures and does nothing else: it never resizes, crops or recolours one.

- send_picture returns at once with a task. The relay sends it when the frame has rested, and one frame rests several minutes between pictures. Nothing can skip that.
- Only the newest waiting picture for a frame is kept, so send the one that is meant to stay.
- A link is opened only when the picture is sent, so it must work until then. Look at sends_at.
- Use wait_for_task to follow a task. "probably_showing" means that the frames' maker reports the picture as current. A frame with an empty battery can still show the old one, so only a look at the wall proves it.
- If the relay isn't set up, call create_setup_link and give the link to the owner. Never ask for a token or secret in the chat.
- The relay keeps no earlier pictures, and the command previous may show one that never hung there. To bring a picture back, ask the owner for it and use send_picture.
- Times are in UTC. Say so with every clock time you give, unless you know the owner's time zone and convert it.
- Don't promise to check again later or to tell the owner when it's done, unless your app can really do that.`;

const frameId = z.string().describe("From list_frames");
const READ = { readOnlyHint: true, openWorldHint: false } as const;

/** Runs a tool, here or in the process that has the relay. Rejects with a `RelayError`. */
export type CallTool = (name: ToolName, input: unknown) => Promise<Record<string, unknown>>;

/** What each tool does. The inputs were checked against the shapes below. */
const ACTIONS = {
  list_frames: (relay: Relay) => relay.listFrames(),
  send_picture: (relay: Relay, input: SendInput) => relay.send(input),
  send_command: (relay: Relay, input: CommandInput) => relay.sendCommand(input),
  wait_for_task: (relay: Relay, input: { task_id: string; max_seconds: number }) =>
    relay.queue.wait(input.task_id, input.max_seconds * 1000),
  cancel_task: (relay: Relay, input: { task_id: string }) => relay.queue.cancel(input.task_id),
  get_current_picture: (relay: Relay, input: { frame_id: string }) =>
    relay.queue.currentPicture(input.frame_id),
  describe_frame: (relay: Relay, input: { frame_id: string } & FrameDetails) => {
    const { frame_id, ...details } = input;
    return relay.queue.describe(frame_id, details);
  },
};
export type ToolName = keyof typeof ACTIONS | "create_setup_link";

export const isTool = (name: unknown): name is ToolName =>
  name === "create_setup_link" || (typeof name === "string" && Object.hasOwn(ACTIONS, name));

/** Calls tools on a relay in this process. */
export function callTools(relay: Relay, createSetupLink: () => Promise<SetupLink>): CallTool {
  return async (name, input) => {
    await relay.mustBeReady();
    const answer = await (name === "create_setup_link"
      ? createSetupLink()
      : ACTIONS[name](relay, input as never));
    relay.mustBeStored();
    return { ...answer };
  };
}

export function createMcp(relay: Relay) {
  return createMcpHandler(({ requestInfo }) => {
    const origin = requestInfo ? new URL(requestInfo.url).origin : "";
    return createServer(callTools(relay, () => relay.createSetupLink(origin)));
  });
}

/** `more` tells AI apps what is special about where the relay runs. */
export function createServer(call: CallTool, more = ""): McpServer {
  const server = new McpServer(
    { name: "image-frame-relay", title: "Image Frame Relay", version },
    { instructions: more ? `${INSTRUCTIONS}\n${more}` : INSTRUCTIONS },
  );

  const add = (
    name: ToolName,
    about: {
      title: string;
      description: string;
      input: z.ZodObject;
      output: z.ZodObject;
      annotations: Record<string, boolean>;
    },
  ) => {
    server.registerTool(
      name,
      {
        title: about.title,
        description: about.description,
        inputSchema: about.input,
        outputSchema: about.output,
        annotations: about.annotations,
      },
      async (input: unknown) => {
        try {
          const data = about.output.parse(await call(name, input));
          return {
            structuredContent: data as Record<string, unknown>,
            // Everything is in the text too, because some apps show the model nothing else.
            content: [{ type: "text" as const, text: JSON.stringify(data) }],
          };
        } catch (error) {
          const { message, nextStep, code } = asRelayError(error);
          return {
            isError: true,
            content: [{ type: "text" as const, text: `${message} ${nextStep} (${code})` }],
          };
        }
      },
    );
  };

  add("list_frames", {
    title: "List frames",
    description:
      "Lists the picture frames with their room, size, battery, whether they need a firmware update, when each last changed, when each can take a new picture, and the calls left today.",
    input: z.object({}),
    output: frameList,
    annotations: READ,
  });
  add("send_picture", {
    title: "Send a picture",
    description:
      "Queues a finished picture for one frame and returns a task at once. Give image_url or image_base64. It is passed on unchanged when the frame has rested. A picture still waiting for that frame is replaced.",
    input: z.object({
      frame_id: frameId,
      ...picture,
      ...sending,
    }),
    output: task,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  });
  add("send_command", {
    title: "Send another command",
    description:
      "Rarely needed. Sends a frame a command of its maker's own API, other than a picture, such as next. It is passed on as given, also when the relay doesn't know it, so look the command up in the maker's documentation. It goes out at once or not at all: a resting frame refuses it until next_send_at, and the frame rests after it. Commands that delete or reset are refused.",
    input: command.extend({ frame_id: frameId }),
    output: commandAnswer,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  });
  add("wait_for_task", {
    title: "Wait for a task",
    description:
      "Answers as soon as a task is finished, or after the given time with where it stands. Look at sends_at first: a resting frame can take minutes. Use 0 seconds to only look.",
    input: z.object({
      task_id: z.string(),
      max_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(MAX_WAIT_SECONDS),
    }),
    output: task,
    annotations: READ,
  });
  add("cancel_task", {
    title: "Cancel a task",
    description: "Cancels a picture that hasn't been sent yet.",
    input: z.object({ task_id: z.string() }),
    output: task,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  });
  add("get_current_picture", {
    title: "Get the current picture",
    description:
      "Gets a temporary link to the picture that the frame's maker believes is showing. It is the maker's own copy, and anyone with the link can open it until it expires.",
    input: z.object({ frame_id: frameId }),
    output: currentPicture,
    annotations: { readOnlyHint: true, openWorldHint: true },
  });
  add("describe_frame", {
    title: "Describe a frame",
    description:
      "Notes what the maker's API doesn't say about a frame: its room, and the size of picture it takes. The relay only passes these on, so that senders can prepare the right picture. Null forgets a value.",
    input: frameDetails.extend({ frame_id: frameId }),
    output: frame,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  });
  add("create_setup_link", {
    title: "Create a setup link",
    description:
      "Makes a link that works once, for 15 minutes. The owner opens it to connect the relay to the frames' maker, or to replace the credentials. Give it only to the owner.",
    input: z.object({}),
    output: setupLink,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  });
  return server;
}
