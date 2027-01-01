import { BackendError } from "./backends/backend.ts";
import { messagePage, setupPage } from "./pages.ts";
import type { SetupForm, SetupResult } from "./relay.ts";
import { SEAL_SCRIPT } from "./seal.ts";

/** What the page needs of the relay. */
interface Setup {
  setupForms(secret: string): Promise<SetupForm[] | null>;
  setUp(secret: string, backend: string, sealed: string): Promise<SetupResult>;
}

/** What the page says differently where the relay runs. */
export interface SetupWords {
  /** How to get another link. */
  again?: string;
  /** Where the credentials are kept. */
  kept?: string;
}

/** The page's script, at /seal.js. */
export const sealScript = () =>
  new Response(SEAL_SCRIPT, {
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    },
  });

/**
 * The secret in a setup link, or null if it is no such link. A terminal breaks a long link over two lines,
 * and one that is copied from there has spaces in it.
 */
export const setupSecret = (pathname: string): string | null =>
  /^\/setup\/([\w-]{43})$/.exec(pathname.replaceAll("%20", ""))?.[1] ?? null;

/** The page behind a setup link. */
export async function setUp(
  request: Request,
  relay: Setup,
  secret: string,
  { again, kept }: SetupWords = {},
): Promise<Response> {
  let forms: SetupForm[] | null;
  try {
    forms = await relay.setupForms(secret);
  } catch (error) {
    if (!(error instanceof BackendError)) throw error;
    console.error("The setup page could not be made.", String(error.cause));
    return messagePage("Not yet", `${error.message} Then reload this page.`, 503);
  }
  if (!forms) {
    return messagePage(
      "This link no longer works",
      `It has been used or has expired. ${again ?? "Ask your AI app for a new one, or make one on your relay's owner page."}`,
      410,
    );
  }
  // Opening the page doesn't use up the link, because chat apps open links to preview them.
  if (request.method !== "POST") return setupPage(forms, { kept });
  const form = await request.formData();
  const backend = String(form.get("backend"));
  const result = await relay.setUp(secret, backend, String(form.get("sealed") ?? ""));
  // With several forms on the page, the message has to say which one it is about.
  const title = forms.find(({ id }) => id === backend)?.title;
  const about = forms.length > 1 && title ? `${title}: ` : "";
  if (!result.ok)
    return setupPage(forms, { message: `${about}${result.message}`, status: 422, kept });
  const others = forms.filter(({ id, frames }) => id !== backend && frames === null);
  const more =
    others.length > 0
      ? ` To add frames from ${others.map(({ title }) => title).join(" or ")} too, make another setup link.`
      : "";
  return messagePage(
    result.frames === 0 ? "Connected, but no frames found" : "Your frames are connected",
    result.frames === 0
      ? "The account has no picture frames that its maker shares with other services. Check that Cloud Service is on for each frame in the maker's app."
      : `${about}Found ${result.frames === 1 ? "1 frame" : `${result.frames} frames`}. You can close this page and go back to your app.${more}`,
  );
}
