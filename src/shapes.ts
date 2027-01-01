import { z } from "zod";
import { TASK_ERRORS, TASK_STATES } from "./queue.ts";

const requestId = z
  .string()
  .min(1)
  .max(200)
  .describe("Any text of your own. Repeating a call with the same one never sends twice.");

/** What comes with a picture, however it is sent. */
export const sending = {
  reference: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("What you call this picture. It comes back with the task and the frame."),
  request_id: requestId.optional(),
};

const makerFields = z.record(z.string(), z.unknown());

/** The picture itself, for everything that takes JSON. */
export const picture = {
  image_url: z
    .string()
    .optional()
    .describe(
      "Direct https link to a finished JPEG or PNG. The frames' maker opens it when the picture is sent, so it must still work at sends_at.",
    ),
  image_base64: z
    .string()
    .optional()
    .describe("Or the file itself as base64. It is passed on exactly as given."),
  maker_fields: makerFields
    .optional()
    .describe(
      "Rarely needed. More fields for the maker's own request, by the maker's names, for something its API offers beyond the picture. They are passed on untouched, and the relay doesn't check that the maker knows them.",
    ),
};

const pixels = z.number().int().min(1).max(20_000).nullable().optional();

export const frameDetails = z.object({
  room: z.string().trim().min(1).max(100).nullable().optional().describe("Such as Dining room."),
  width: pixels.describe("Width in pixels of the pictures it takes."),
  height: pixels.describe("Height in pixels of the pictures it takes."),
});

export const command = z.object({
  command: z.string().min(1).max(100).describe("The maker's own name for it, such as next."),
  parameter: z
    .unknown()
    .optional()
    .describe('What the maker wants with it, passed on untouched. Left out: "default".'),
});

export const commandAnswer = z.object({
  frame_id: z.string(),
  command: z.string(),
  maker_answer: makerFields.describe("What the maker answered. It accepted the command, no more."),
});

const time = z.string().describe("ISO 8601, UTC");

export const task = z.object({
  task_id: z.string(),
  frame_id: z.string(),
  state: z.enum(TASK_STATES),
  finished: z.boolean().describe("True once nothing more will happen."),
  message: z.string(),
  etag: z.string().describe("SHA-256 of the image_url or image_base64 text, exactly as given."),
  reference: z.string().nullable().describe("What the sender calls the picture."),
  created_at: time,
  sends_at: time.nullable().describe("While it waits: when it will probably be sent."),
  sent_at: time.nullable(),
  finished_at: time.nullable(),
});

export const frame = z.object({
  frame_id: z.string(),
  name: z.string(),
  room: z.string().nullable(),
  model: z.string(),
  width: z.number().nullable(),
  height: z.number().nullable(),
  orientation: z.enum(["portrait", "landscape", "square"]).nullable(),
  online: z.boolean().nullable(),
  battery: z.number().nullable().describe("Percent"),
  needs_update: z
    .boolean()
    .nullable()
    .describe(
      "True if its firmware is older than on another frame of the same model here. Null if there is none to compare with.",
    ),
  checked_at: time.nullable(),
  last_changed_at: time
    .nullable()
    .describe("When its picture was last seen to change. Null if not since the relay was set up."),
  last_changed_by: z.enum(["relay", "elsewhere"]).nullable(),
  next_send_at: time.describe("The earliest time at which a new picture could be sent."),
  last_sent: task
    .pick({ task_id: true, etag: true, reference: true, sent_at: true })
    .nullable()
    .describe(
      "A receipt for the last picture the relay sent. If last_changed_by is elsewhere, something else is probably showing.",
    ),
  maker_fields: makerFields.describe(
    "Whatever else the maker reports about it, by the maker's own names. The relay doesn't interpret these.",
  ),
  max_file_bytes: z.number().describe("For image_base64, counted before the encoding."),
  task: task.nullable().describe("The picture waiting or being sent, or else the last one."),
});

export const frameList = z.object({
  notice: z.string().nullable().describe("Something to tell the owner about the relay itself."),
  frames: z.array(frame),
  limits: z.array(
    z.object({
      backend: z.string(),
      calls_per_day: z.number(),
      calls_left: z.number(),
      rest_minutes: z.number(),
    }),
  ),
});

export const currentPicture = z.object({
  frame_id: z.string(),
  image_url: z.string().nullable(),
  image_url_expires_at: time.nullable(),
  last_changed_at: time.nullable(),
  last_changed_by: z.enum(["relay", "elsewhere"]).nullable(),
});

export const setupLink = z.object({ url: z.string(), expires_at: time });

// ---- Only in the REST API, because the tools are frozen

export const restSending = { ...sending, send_before: z.iso.datetime({ offset: true }).optional() };

export const restTask = task.extend({
  send_before: time.nullable(),
  error_code: z.enum(TASK_ERRORS).nullable(),
  attempts: z.number(),
});

export const restFrame = frame.extend({
  maker: z.string(),
  picture_key: z.string().nullable(),
  offline_since: time.nullable(),
  checks_failing_since: time.nullable(),
  offline_is_normal: z.boolean(),
  task: restTask.nullable(),
});

export const restFrameList = frameList.extend({ frames: z.array(restFrame) });

export const restCurrentPicture = currentPicture.extend({ picture_key: z.string().nullable() });
