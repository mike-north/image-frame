import type { BackendReason } from "./backends/backend.ts";
import type { FrameView } from "./queue.ts";
import type { VersionInfo } from "./version.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Percent. Below it, a frame may soon stop taking pictures. */
const LOW_BATTERY = 20;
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
> & { task: Pick<NonNullable<FrameView["task"]>, "state" | "message" | "finished_at"> | null };

/** What the relay knows about itself, without asking anyone. It holds no keys and no device ids. */
export interface Checkup {
  now: number;
  version: VersionInfo;
  /** How to get a newer version. Null if there is nothing to do. */
  advice: string | null;
  /** Whether this version has a known problem. */
  has_problem: boolean;
  makers: {
    id: string;
    title: string;
    frames: number;
    /** What its last answer was, if that was a problem, and since when. */
    trouble: { reason: MakerTrouble; since: number } | null;
    calls_per_day: number;
    /** When a picture can be sent again, if the day's calls are used up. */
    calls_free_at: number | null;
  }[];
  frames: CheckedFrame[];
  /** When an AI app last asked for something. Null if the relay hasn't noted that yet. */
  mcp_used_at: number | null;
  keys: { name: string; used_at: number | null }[];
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
}

const count = (number: number, unit: string) =>
  number === 1 ? `${unit === "hour" ? "an" : "a"} ${unit}` : `${number} ${unit}s`;

/** Pages don't know the owner's time zone, so they say how long it is. */
function duration(ms: number): string {
  if (ms < 1.5 * HOUR) return count(Math.max(1, Math.round(ms / MINUTE)), "minute");
  return ms < 2 * DAY ? count(Math.round(ms / HOUR), "hour") : count(Math.round(ms / DAY), "day");
}

/** What the owner should know, with what needs the owner first. */
export function findings(checkup: Checkup, place: Place): Finding[] {
  const all = [
    versionFinding(checkup),
    ...makerFindings(checkup, place),
    ...checkup.frames.flatMap((frame) => frameFindings(frame, checkup)),
    ...appFindings(checkup, place),
  ];
  const order = ["todo", "note", "works"];
  return all.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

function versionFinding({ version, has_problem, ...rest }: Checkup): Finding {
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
      text: `You have version ${own}. ${advice ?? ""}`.trim(),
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
      : "The relay couldn't find out yet whether a newer version is out.",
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
  return makers.flatMap(({ title, frames, trouble, calls_per_day, calls_free_at }) => {
    const found: Finding[] = [];
    const since = trouble && `It started ${ago(trouble.since, now)}.`;
    if (trouble?.reason === "not_authorized") {
      found.push({
        kind: "todo",
        title: `${title} refuses the relay`,
        text: `${since} Until it ends, nothing reaches these frames. Either the key was replaced or withdrawn, or something else has used up what ${title} allows in a day. If you changed the key, or it still happens tomorrow, connect again. ${connect}`,
      });
    } else if (trouble) {
      found.push({
        kind: "note",
        title:
          trouble.reason === "rate_limited"
            ? `${title} asked the relay to slow down`
            : `${title} didn't answer`,
        text: `${since} The relay asks again by itself, so there is nothing to do. If it goes on, check your internet connection and whether ${title}'s own app works.`,
      });
    }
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

const ago = (time: number, now: number) => `${duration(now - time)} ago`;

function frameFindings(frame: CheckedFrame, { now, makers, version }: Checkup): Finding[] {
  const { name, battery, task } = frame;
  const found: Finding[] = [];
  const checked = frame.checked_at && ago(Date.parse(frame.checked_at), now);
  const since = (time: string) => ago(Date.parse(time), now);
  const makerHasTrouble = makers.some(({ id, trouble }) => id === frame.maker && trouble);

  if (frame.offline_since && !frame.offline_is_normal) {
    found.push({
      kind: "todo",
      title: `${name} is offline`,
      text: `The relay first saw that ${since(frame.offline_since)}, and last asked ${checked}. Charge the frame, and check that it is near your Wi-Fi. Then ask your AI app to list your frames, so that the relay looks again.`,
    });
  } else if (frame.checks_failing_since && !makerHasTrouble) {
    found.push({
      kind: "note",
      title: `The relay can't check ${name}`,
      text: `It started ${since(frame.checks_failing_since)}. The relay tries again by itself. If it goes on, check that the frame still works in its maker's own app.`,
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
  const picture = pictureFinding(frame, now, version.stopped !== undefined);
  if (picture) found.push(picture);
  if (found.length > 0 || makerHasTrouble) return found;

  const rest = Date.parse(frame.next_send_at) - now;
  const state = !checked
    ? "The relay hasn't heard about it yet. That takes a few minutes after connecting."
    : frame.offline_since
      ? `It was off ${checked}, which is normal for this kind. Turn it on before you send a picture.`
      : `${frame.online ? "It was online" : "Its maker answered"} ${checked}${battery === null ? "" : `, with its battery at ${battery}%`}.`;
  const next =
    checked && !frame.offline_since && !version.stopped && !busy(task)
      ? rest > 0
        ? ` It is resting, and can take a new picture in about ${duration(rest)}. Nothing can skip that.`
        : " It can take a new picture now."
      : "";
  return [{ kind: "works", title: name, text: `${state}${next}` }];
}

const busy = (task: CheckedFrame["task"]) => task?.state === "sending" || task?.state === "sent";

function pictureFinding(
  { name, task, last_changed_at }: CheckedFrame,
  now: number,
  isStopped: boolean,
): Finding | null {
  if (task?.state === "waiting") {
    return {
      kind: "note",
      title: `A picture is waiting for ${name}`,
      text: isStopped ? "It is sent after the relay is upgraded." : task.message,
    };
  }
  if (busy(task)) {
    return { kind: "note", title: `${name} is getting a picture`, text: task?.message ?? "" };
  }
  if (task?.state !== "failed" && task?.state !== "unconfirmed") return null;
  const ended = Date.parse(task.finished_at ?? "");
  const isOld = now - ended > OLD_NEWS_MS;
  const changedSince = last_changed_at !== null && Date.parse(last_changed_at) > ended;
  if (isOld || changedSince) return null;
  return task.state === "failed"
    ? {
        kind: "todo",
        title: `The last picture for ${name} wasn't shown`,
        text: `That was ${ago(ended, now)}. ${task.message} When that is solved, send the picture again from your app.`,
      }
    : {
        kind: "todo",
        title: `Look at ${name}`,
        text: `A picture was sent ${ago(ended, now)}, but it isn't sure that it is showing. ${task.message}`,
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
      title: apps.length === 1 ? "1 app is signed in" : `${apps.length} apps are signed in`,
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
