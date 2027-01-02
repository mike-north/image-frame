import type { BackendReason } from "./backends/backend.ts";
import type { FrameView, TaskError, TaskState } from "./queue.ts";
import type { VersionInfo } from "./version.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Percent. Below it, a frame may soon stop taking pictures. */
const LOW_BATTERY = 20;
/** A maker that is silent for longer than this needs a look by the owner. */
const LONG_TROUBLE_MS = HOUR;
/** How long a picture that failed is worth a word. */
const OLD_NEWS_MS = 7 * DAY;

/** Problems with a maker as a whole, and not with one frame or picture. */
export const MAKER_TROUBLES = [
  "not_authorized",
  "rate_limited",
  "no_answer",
] as const satisfies readonly BackendReason[];
export type MakerTrouble = (typeof MAKER_TROUBLES)[number];

export type CheckedFrame = Pick<
  FrameView,
  | "name"
  | "maker"
  | "online"
  | "offline_since"
  | "offline_is_normal"
  | "checks_failing_since"
  | "checked_at"
  | "battery"
  | "needs_update"
  | "next_send_at"
  | "last_changed_at"
> & {
  /** Left out by versions that made no report yet. */
  model?: string;
  firmware?: string | null;
  task: Pick<
    NonNullable<FrameView["task"]>,
    "state" | "message" | "error_code" | "sends_at" | "sent_at" | "finished_at"
  > | null;
};

/** Since when a maker answers with the same problem. `frame` is null for the list of all frames. */
export interface Trouble {
  reason: MakerTrouble;
  since: number;
  last_at: number;
  frame: string | null;
  /** The place of that frame in the list of frames. Older versions leave it out. */
  place?: number | null;
}

/** A picture that failed, that the maker never reported as showing, or that was refused so far. */
export interface PastError {
  /** Its place in the list of frames. Null if the frame is gone. */
  frame: number | null;
  state: TaskState;
  code: TaskError | null;
  /** Tries that may have reached the frame. */
  attempts: number;
  /** When it ended, or since when it is refused. */
  at: number;
}

/** What the relay knows about itself, without asking anyone. It holds no keys and no device ids. */
export interface Checkup {
  now: number;
  version: VersionInfo;
  /** How to get a newer version. Null if there is nothing to do. */
  advice: string | null;
  /** Whether this version has a known problem. */
  has_problem: boolean;
  /** What to do about the maker's credentials, if this version may have let them leak. */
  new_keys: string;
  makers: {
    id: string;
    title: string;
    frames: number;
    /** Why it may refuse the credentials, and what to do. */
    when_refused: string | null;
    /** One for each frame that it concerns. */
    troubles: Trouble[];
    calls_per_day: number;
    /** When a picture can be sent again, if the day's calls are used up. */
    calls_free_at: number | null;
  }[];
  frames: CheckedFrame[];
  /** When an AI app last asked for something. Null if the relay hasn't noted that yet. */
  mcp_used_at: number | null;
  keys: { name: string; used_at: number | null }[];
  // Only for the report. A relay of an older version, asked by a newer one, leaves these out.
  /** Where the relay runs, and on what. */
  runs_on?: string;
  /** The newest first. */
  errors?: PastError[];
}

export interface Finding {
  /** It needs the owner, it is good to know, or it works. */
  kind: "todo" | "note" | "works";
  title: string;
  text: string;
  link?: { text: string; url: string };
}

/** What differs between the places where the relay runs. */
export interface Place {
  /** How to connect a maker, as a sentence. */
  connect: string;
  /** How to let in the first app, as a sentence. Left out where an app is always there. */
  addApp?: string;
  /** The names of the apps that are signed in. Null if they couldn't be read. */
  apps?: string[] | null;
  /** The relay isn't running now, and runs again once an app starts it. */
  sleeps?: boolean;
}

const count = (number: number, unit: string) =>
  number === 1 ? `${unit === "hour" ? "an" : "a"} ${unit}` : `${number} ${unit}s`;

/** Pages don't know the owner's time zone, so they say how long it is. */
export function duration(ms: number): string {
  if (ms < 50 * MINUTE) return count(Math.max(1, Math.round(ms / MINUTE)), "minute");
  return ms < 2 * DAY
    ? count(Math.max(1, Math.round(ms / HOUR)), "hour")
    : count(Math.round(ms / DAY), "day");
}

/** What the owner should know, with what needs the owner first. */
export function findings(checkup: Checkup, place: Place): Finding[] {
  // Nothing else can be done before that, and what is known of the frames gets old.
  if (checkup.version.stopped) return [versionFinding(checkup), ...keptPictures(checkup)];
  const all = [
    versionFinding(checkup),
    ...makerFindings(checkup, place),
    ...checkup.frames.flatMap((frame) => frameFindings(frame, checkup, place)),
    ...appFindings(checkup, place),
  ];
  const order = ["todo", "note", "works"];
  return all.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

function keptPictures({ frames }: Checkup): Finding[] {
  const waiting = frames.filter(({ task }) => task?.state === "waiting");
  if (waiting.length === 0) return [];
  return [
    {
      kind: "note",
      title:
        waiting.length === 1 ? "A picture is waiting" : `${waiting.length} pictures are waiting`,
      text: `They are for: ${waiting.map(({ name }) => name).join(", ")}. The relay keeps them, and sends them after the upgrade, unless an app set a time that is over by then.`,
    },
  ];
}

function versionFinding({ version, has_problem, new_keys, ...rest }: Checkup): Finding {
  const { version: own, latest_version, upgrade_url, stopped } = version;
  // The address is in the link already.
  const advice = rest.advice?.replace(` at ${upgrade_url} `, "") ?? null;
  const link = upgrade_url && { link: { text: "How to upgrade", url: upgrade_url } };
  if (stopped) {
    return {
      kind: "todo",
      title: "This version was stopped",
      text: `${stopped} ${advice ?? ""}`.trim(),
      ...link,
    };
  }
  if (has_problem) {
    return {
      kind: "todo",
      title: "This version has a known problem",
      text: `You have version ${own}. ${advice ?? ""} ${new_keys}`.trim(),
      ...link,
    };
  }
  if (advice) {
    return {
      kind: "note",
      title: `Version ${latest_version} is out`,
      text: `You have version ${own}, which still works. ${advice}`,
      ...link,
    };
  }
  return {
    kind: "works",
    title: `Version ${own}`,
    text: latest_version
      ? "No newer version is out."
      : "The relay doesn't know whether a newer version is out. It looks once an hour at most, unless that is turned off.",
  };
}

function makerFindings({ makers, now }: Checkup, { connect }: Place): Finding[] {
  if (makers.length === 0) {
    return [
      {
        kind: "todo",
        title: "No frames are connected",
        text: `The relay can't show anything until it knows your frames. ${connect}`,
      },
    ];
  }
  return makers.flatMap((maker) => {
    const { title, frames, calls_per_day, calls_free_at } = maker;
    const found = troublesOf(maker).map((trouble) => troubleFinding(trouble, maker, connect, now));
    if (calls_free_at !== null) {
      found.push({
        kind: "note",
        title: `Today's calls to ${title} are used up`,
        text: `The relay makes at most ${calls_per_day} calls in 24 hours. It can send pictures again in about ${duration(calls_free_at - now)}, and does so by itself. If this happens often, an app asks or sends too often.`,
      });
    }
    if (frames === 0) {
      found.push({
        kind: "todo",
        title: `${title} is connected, but shows no frames`,
        text: "Check in the maker's app that each frame is in this account, and that it may be used by other services. SwitchBot calls that Cloud Service. Then ask your AI app to list your frames. The relay looks for new ones once an hour at most.",
      });
    }
    return found.length > 0
      ? found
      : [
          {
            kind: "works" as const,
            title: `${title} is connected`,
            text: `It has ${frames === 1 ? "1 frame" : `${frames} frames`}.`,
          },
        ];
  });
}

type Maker = Checkup["makers"][number];
/** `names` is null if it concerns all frames of the maker. */
type MakerWide = Pick<Trouble, "reason" | "since" | "last_at"> & { names: string[] | null };

/** The same trouble with several frames is one trouble. */
function troublesOf({ troubles, frames }: Maker): MakerWide[] {
  return MAKER_TROUBLES.flatMap((reason) => {
    const same = troubles.filter((each) => each.reason === reason);
    if (same.length === 0) return [];
    const names = same.flatMap(({ frame }) => frame ?? []);
    return {
      reason,
      since: Math.min(...same.map(({ since }) => since)),
      last_at: Math.max(...same.map(({ last_at }) => last_at)),
      names: names.length < same.length || names.length >= frames ? null : names,
    };
  });
}

function troubleFinding(
  { reason, since, last_at, names }: MakerWide,
  { title, when_refused }: Maker,
  connect: string,
  now: number,
): Finding {
  const where = names ? ` for ${names.join(", ")}` : "";
  const again = last_at - since > 2 * MINUTE;
  const when = again
    ? `It started ${ago(since, now)}, and last happened ${ago(last_at, now)}.`
    : `That was ${ago(last_at, now)}.`;
  if (reason === "not_authorized") {
    const why = when_refused ?? "Its key was probably replaced or withdrawn, so connect again.";
    return {
      kind: "todo",
      title: `${title} refuses the relay${where}`,
      text: `${when} Until it ends, no new picture gets there. ${why} ${connect}`,
    };
  }
  return {
    kind: last_at - since > LONG_TROUBLE_MS ? "todo" : "note",
    title:
      reason === "rate_limited"
        ? `${title} asked the relay to slow down${where}`
        : `${title} didn't answer${where}`,
    text: `${when} ${ASKS_AGAIN} If it goes on, check your internet connection, and whether ${title} works in its own app.`,
  };
}

const ASKS_AGAIN =
  "The relay asks again before it sends a picture, and when an app lists your frames.";

const ago = (time: number, now: number) => `${duration(now - time)} ago`;

function frameFindings(
  frame: CheckedFrame,
  { now, makers }: Checkup,
  { sleeps = false }: Place,
): Finding[] {
  const { name, battery, task } = frame;
  const found: Finding[] = [];
  const checked = frame.checked_at && ago(Date.parse(frame.checked_at), now);
  const since = (time: string) => ago(Date.parse(time), now);
  const maker = makers.find(({ id }) => id === frame.maker);
  const hasTrouble =
    maker !== undefined &&
    troublesOf(maker).some(({ names }) => names === null || names.includes(name));

  if (frame.offline_since && !frame.offline_is_normal) {
    found.push({
      kind: "todo",
      title: `${name} is offline`,
      text: `The relay first saw that ${since(frame.offline_since)}. Its maker last answered ${checked}. Charge the frame, and check that it is near your Wi-Fi. Then ask your AI app to list your frames, so that the relay looks again.`,
    });
  } else if (frame.checks_failing_since && !hasTrouble) {
    found.push({
      kind: "note",
      title: `The relay can't check ${name}`,
      text: `It started ${since(frame.checks_failing_since)}. ${ASKS_AGAIN} If it goes on, check that the frame still works in its maker's own app.`,
    });
  }
  if (battery !== null && battery <= LOW_BATTERY) {
    found.push({
      kind: "todo",
      title: `${name} needs charging`,
      text: `Its battery was at ${battery}% ${checked}. An empty frame keeps its old picture, and takes no new one.`,
    });
  }
  if (frame.needs_update) {
    found.push({
      kind: "note",
      title: `${name} has older software than your other frames`,
      text: "You can update it in its maker's app.",
    });
  }
  const picture = pictureFinding(frame, now, sleeps);
  if (picture) found.push(picture);
  if (found.length > 0 || hasTrouble) return found;

  const nextAt = Date.parse(frame.next_send_at);
  const callsAt = maker?.calls_free_at ?? null;
  const state = !checked
    ? "The relay hasn't heard about it yet. That takes a few minutes after connecting."
    : frame.offline_since
      ? `It was off ${checked}, which is normal for this kind. Turn it on before you send a picture.`
      : `${frame.online ? "It was online" : "Its maker answered"} ${checked}${battery === null ? "" : `, with its battery at ${battery}%`}.`;
  const next =
    !checked || frame.offline_since || busy(task)
      ? ""
      : nextAt <= now
        ? " It can take a new picture now."
        : nextAt === callsAt
          ? " It can take a new picture once the relay has calls again."
          : ` It is resting, and can take a new picture in about ${duration(nextAt - now)}. Nothing can skip that.`;
  return [{ kind: "works", title: name, text: `${state}${next}` }];
}

const busy = (task: CheckedFrame["task"]) => task?.state === "sending" || task?.state === "sent";

function pictureFinding(
  { name, task, last_changed_at }: CheckedFrame,
  now: number,
  sleeps: boolean,
): Finding | null {
  if (task?.state === "waiting") {
    const isDue = task.sends_at !== null && Date.parse(task.sends_at) <= now;
    return {
      kind: "note",
      title: `A picture is waiting for ${name}`,
      text:
        sleeps && isDue
          ? "It is sent once an AI app starts the relay, unless an app set a time that is over by then."
          : task.message,
    };
  }
  if (busy(task)) {
    return sleeps
      ? {
          kind: "note",
          title: `A picture for ${name} was under way`,
          text: "The relay stopped before it knew whether the picture arrived. It finds out once an AI app starts it.",
        }
      : { kind: "note", title: `${name} is getting a picture`, text: task?.message ?? "" };
  }
  if (task?.state !== "failed" && task?.state !== "unconfirmed") return null;
  const ended = Date.parse(task.finished_at ?? "");
  const isOld = now - ended > OLD_NEWS_MS;
  const changedSince = last_changed_at !== null && Date.parse(last_changed_at) > ended;
  if (isOld || changedSince) return null;
  if (task.error_code === "expired") {
    return {
      kind: "note",
      title: `The last picture for ${name} came too late`,
      text: `That was ${ago(ended, now)}. ${task.message} The app that sent it had set that time.`,
    };
  }
  return task.state === "failed"
    ? {
        kind: "todo",
        title: `The last picture for ${name} wasn't shown`,
        text: `That was ${ago(ended, now)}. ${task.message} When that is solved, send the picture again from your app.`,
      }
    : {
        kind: "todo",
        title: `Look at ${name}`,
        text: `A picture was sent ${ago(Date.parse(task.sent_at ?? "") || ended, now)}, but it isn't sure that it is showing. ${task.message}`,
      };
}

function appFindings({ mcp_used_at, keys, now }: Checkup, { addApp, apps }: Place): Finding[] {
  const found: Finding[] = [];
  if (addApp && apps?.length === 0 && keys.length === 0) {
    return [{ kind: "todo", title: "No app is connected", text: addApp }];
  }
  if (apps && apps.length > 0) {
    found.push({
      kind: "works",
      title: "Signed-in apps",
      text: `${apps.join(", ")}. ${
        mcp_used_at === null
          ? "The relay hasn't noted a request from an AI app yet."
          : `An AI app last used the relay ${ago(mcp_used_at, now)}.`
      }`,
    });
  }
  if (keys.length > 0) {
    found.push({
      kind: "works",
      title: keys.length === 1 ? "1 API key" : `${keys.length} API keys`,
      text: keys
        .map(
          ({ name, used_at }) =>
            `${name}: ${used_at === null ? "no use noted yet" : `last used ${ago(used_at, now)}`}.`,
        )
        .join(" "),
    });
  }
  return found;
}
