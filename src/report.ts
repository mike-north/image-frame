import { type Checkup, duration, type Trouble } from "./checkup.ts";

/** Where people ask for help. It is public, so a report holds nothing private. */
export const HELP_URL = "https://github.com/mike-north/image-frame/issues/new/choose";

const MINUTE = 60_000;
const UNKNOWN = "not known";

export interface ReportPlace {
  /** How many sign-ins of apps there are. Null if that couldn't be read, and left out where apps don't sign in. */
  signedIn?: number | null;
  /** The relay isn't running now. */
  sleeps?: boolean;
}

/**
 * What someone else needs to look into a problem, as text that the owner can post in public. It is put
 * together from numbers, the relay's own words, and codes. Nothing that a person or an app wrote gets in: no
 * names, no messages, no addresses.
 */
export function report(checkup: Checkup, { signedIn, sleeps = false }: ReportPlace): string {
  const { version, now, makers, frames, keys, mcp_used_at, runs_on, errors } = checkup;
  const when = whenFrom(now);
  const due = (time: string) => (Date.parse(time) <= now ? "now" : when(time));
  const used = Math.max(...keys.map(({ used_at }) => used_at ?? 0), 0);
  const lines = [
    `Image Frame Relay ${version.version}`,
    `Newest version: ${version.latest_version ?? UNKNOWN}`,
    ...(version.stopped ? ["This version was stopped."] : []),
    ...(checkup.has_problem ? ["This version has a known problem."] : []),
    `Runs on: ${runs_on ?? UNKNOWN}`,
    ...(sleeps ? ["Not running now. Node is the one that made this report."] : []),
    `Its clock: ${new Date(now).toISOString().slice(0, 16)}Z`,
    "",
    ...(makers.length === 0 ? ["No maker is connected."] : []),
    ...makers.flatMap(({ title, frames: count, calls_free_at, troubles }) => [
      `${title}: ${count} ${count === 1 ? "frame" : "frames"}`,
      ...(calls_free_at === null ? [] : ["- The day's calls are used up."]),
      ...troubles.map((trouble) => `- ${troubleLine(trouble, when)}`),
    ]),
    ...frames.flatMap((frame, index) => [
      `Frame ${index + 1}: ${only(frame.model, MODELS)}, firmware ${firmware(frame.firmware)}`,
      `- ${frame.online === null ? "online or not: not known" : frame.online ? "online" : "offline"}, battery ${frame.battery === null ? UNKNOWN : `${frame.battery}%`}, maker last answered ${when(frame.checked_at)}`,
      ...(frame.offline_since ? [`- offline since ${when(frame.offline_since)}`] : []),
      ...(frame.checks_failing_since
        ? [`- checks fail since ${when(frame.checks_failing_since)}`]
        : []),
      `- picture last changed ${when(frame.last_changed_at)}, next one possible ${due(frame.next_send_at)}`,
      ...(frame.task
        ? [
            `- newest picture: ${frame.task.state}${frame.task.sent_at ? `, sent ${when(frame.task.sent_at)}` : ""}${frame.task.sends_at ? `, to be sent ${due(frame.task.sends_at)}` : ""}`,
          ]
        : []),
    ]),
    "",
    errors?.length === 0
      ? "No picture failed lately."
      : "Last pictures that failed, or were refused so far:",
    ...(errors?.map(
      ({ frame, state, code, attempts, at }) =>
        `- ${frame === null ? "a frame that is gone" : `Frame ${frame + 1}`}: ${state}, ${code ?? "no code"}, tries that may have arrived: ${attempts}, ${state === "waiting" ? "since " : ""}${when(at)}`,
    ) ?? [`- ${UNKNOWN}`]),
    "",
    ...(signedIn === undefined ? [] : [`Signed-in apps: ${signedIn ?? UNKNOWN}`]),
    `Last request of an AI app: ${when(mcp_used_at)}`,
    `API keys: ${keys.length}${keys.length === 0 ? "" : `, last used ${when(used || null)}`}`,
  ];
  return lines.join("\n");
}

const troubleLine = ({ reason, since, last_at, frame, place }: Trouble, when: When) =>
  `${reason} (${frame === null ? "list of frames" : typeof place === "number" ? `Frame ${place + 1}` : "one frame"}): since ${when(since)}, last ${when(last_at)}`;

type When = (time: number | string | null) => string;

/** A time that lies ahead is said too, because a wrong clock causes problems of its own. */
const whenFrom =
  (now: number): When =>
  (time) => {
    if (time === null) return UNKNOWN;
    const at = typeof time === "string" ? Date.parse(time) : time;
    return at > now + MINUTE ? `in ${duration(at - now)}` : `${duration(now - at)} ago`;
  };

/**
 * Every model that the relay's makers are known to have. The maker's words could hold a name or an id, so
 * only these get into a report. Add those of a new maker here.
 */
const MODELS = [
  /^(SwitchBot )?AI Art Frame( \d{1,2}(\.\d)?( ?(inch|"|\u2033))?)?$/,
  // Samsung's own code, such as QE55LS03BAUXXU: the kind and size, the series, and the year and country.
  /^Samsung The Frame( [A-Z]{2}\d{2}LS03[A-Z]{1,8})?$/,
];
const FIRMWARE = /^V?\d{1,8}([.-]\d{1,4}){0,3}$/i;
const ADDRESS = /^(\d+[.-]){3}\d+$/;

const only = (text: string | null | undefined, allowed: RegExp[]): string =>
  !text ? UNKNOWN : allowed.some((each) => each.test(text)) ? text : "left out";
const firmware = (text: string | null | undefined) =>
  ADDRESS.test(text ?? "") ? "left out" : only(text, [FIRMWARE]);
