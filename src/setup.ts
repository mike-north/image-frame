import { messagePage, setupPage } from "./pages.ts";
import type { SetupForm, SetupResult } from "./relay.ts";
import { SEAL_SCRIPT } from "./seal.ts";

/** What the page needs of the relay. */
interface Setup {
  setupForms(secret: string): Promise<SetupForm[] | null>;
  setUp(secret: string, backend: string, sealed: string): Promise<SetupResult>;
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

/** The page behind a setup link. */
export async function setUp(request: Request, relay: Setup, secret: string): Promise<Response> {
  const forms = await relay.setupForms(secret);
  if (!forms) {
    return messagePage(
      "This link no longer works",
      "It has been used or has expired. Ask your AI app for a new one, or make one on your relay's owner page.",
      410,
    );
  }
  // Opening the page doesn't use up the link, because chat apps open links to preview them.
  if (request.method !== "POST") return setupPage(forms);
  const form = await request.formData();
  const backend = String(form.get("backend"));
  const result = await relay.setUp(secret, backend, String(form.get("sealed") ?? ""));
  // With several forms on the page, the message has to say which one it is about.
  const title = forms.find(({ id }) => id === backend)?.title;
  const about = forms.length > 1 && title ? `${title}: ` : "";
  if (!result.ok) return setupPage(forms, `${about}${result.message}`, 422);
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
