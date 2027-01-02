/**
 * Drives a browser with Safari's engine, over the protocol that all of them speak (W3C WebDriver):
 * Safari on a Mac, Safari on a simulated iPhone, and WebKitGTK on Linux.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 4466;
const KINDS = {
  safari: { command: "safaridriver", wants: { browserName: "Safari" } },
  iphone: {
    command: "safaridriver",
    wants: {
      browserName: "Safari",
      platformName: "iOS",
      "safari:useSimulator": true,
      "safari:deviceType": "iPhone",
    },
  },
  webkitgtk: {
    command: "WebKitWebDriver",
    wants: {
      "webkitgtk:browserOptions": {
        binary: process.env.MINIBROWSER ?? "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser",
        args: ["--automation"],
      },
    },
  },
} as const;
export type Kind = keyof typeof KINDS;

interface Started {
  sessionId: string;
  capabilities: Record<string, unknown>;
}

/** Taps what is on top at the middle of an element, if that is the element itself. */
const TAP = `
const element = document.querySelector(arguments[0]);
if (!element) return false;
element.scrollIntoView({ block: "center", behavior: "instant" });
const { left, top, width, height } = element.getBoundingClientRect();
const onTop = document.elementFromPoint(left + width / 2, top + height / 2);
if (!onTop || !element.contains(onTop)) return false;
setTimeout(() => onTop.click());
return true;`;

const FILL = `
const field = document.querySelector(arguments[0]);
field.focus();
field.value = arguments[1];
field.dispatchEvent(new Event("input", { bubbles: true }));`;

export class Browser {
  /** What the browser says it is. */
  about = "";
  #kind: Kind | undefined;
  #driver: ChildProcess | undefined;
  #session = "";

  /** `still` names a folder for the settings of a system that asks for less motion, on Linux only. */
  async open(kind: Kind, still?: string): Promise<void> {
    if (!(kind in KINDS))
      throw new Error(`BROWSER must be one of: ${Object.keys(KINDS).join(", ")}`);
    this.#kind = kind;
    const { command, wants } = KINDS[kind];
    // The pages are on this computer, so a proxy would only be in the way.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/_proxy$/i.test(name)),
    );
    if (still) {
      mkdirSync(join(still, "gtk-3.0"), { recursive: true });
      const settings = "[Settings]\ngtk-enable-animations=false\n";
      writeFileSync(join(still, "gtk-3.0/settings.ini"), settings);
      env.XDG_CONFIG_HOME = still;
    }
    this.#driver = spawn(command, [`--port=${PORT}`], { env, stdio: "inherit" });
    this.#driver.on("error", (error) => console.error(`${command} didn't start.`, error.message));
    for (const end = Date.now() + 20_000; ; await sleep(200)) {
      if (await fetch(`http://localhost:${PORT}/status`).catch(() => null)) break;
      if (Date.now() > end) throw new Error(`${command} doesn't answer.`);
    }
    const { sessionId, capabilities } = await this.#start(wants, kind === "iphone" ? 4 : 1);
    this.#session = `/session/${sessionId}`;
    const { browserName, browserVersion, platformName } = capabilities;
    this.about = `${browserName} ${browserVersion} on ${platformName}`;
  }

  /** A simulated iPhone that has just started is often too slow for the driver's own patience. */
  async #start(wants: object, tries: number): Promise<Started> {
    try {
      return await this.#ask("POST", "/session", { capabilities: { alwaysMatch: wants } });
    } catch (error) {
      if (tries <= 1) throw error;
      console.log("Once more, because the browser didn't start.", String(error));
      return this.#start(wants, tries - 1);
    }
  }

  async close(): Promise<void> {
    if (this.#session) await this.#ask("DELETE", this.#session).catch(() => {});
    this.#driver?.kill();
  }

  goTo = (url: string) => this.#ask("POST", `${this.#session}/url`, { url });
  address = () => this.#ask<string>("GET", `${this.#session}/url`);
  title = () => this.#ask<string>("GET", `${this.#session}/title`);
  text = () => this.run<string>("return document.body.innerText");

  /** Runs the body of a function in the page. */
  run = <T>(script: string, ...args: unknown[]) =>
    this.#ask<T>("POST", `${this.#session}/execute/sync`, { script, args });

  /** The same for one that calls its last argument when it is done. */
  runUntilDone = <T>(script: string, ...args: unknown[]) =>
    this.#ask<T>("POST", `${this.#session}/execute/async`, { script, args });

  async type(selector: string, text: string): Promise<void> {
    // The same goes for the driver's keys as for its taps, see below.
    if (this.#kind === "iphone") await this.run(FILL, selector, text);
    else await this.#ask("POST", `${await this.#find(selector)}/value`, { text });
    // Safari says that it has typed a little before the field has it all.
    for (const end = Date.now() + 5_000; ; await sleep(50)) {
      const typed = await this.run("return document.querySelector(arguments[0]).value", selector);
      if (typed === text) return;
      if (Date.now() > end) throw new Error(`${selector} has "${typed}" in place of "${text}".`);
    }
  }

  /** Fails if something covers the element. */
  async click(selector: string): Promise<void> {
    // The driver's own taps on a simulated iPhone say that they worked, but reach no page.
    if (this.#kind === "iphone") {
      const isReached = await this.run<boolean>(TAP, selector);
      if (!isReached) throw new Error(`Something covers ${selector}, or it isn't there.`);
      return;
    }
    await this.#ask("POST", `${await this.#find(selector)}/click`, {});
  }

  /** Presses keys without choosing an element, so they go where the focus is. */
  async press(text: string): Promise<void> {
    const actions = [...text].flatMap((value) => [
      { type: "keyDown", value },
      { type: "keyUp", value },
    ]);
    const keyboard = { type: "key", id: "keyboard", actions };
    await this.#ask("POST", `${this.#session}/actions`, { actions: [keyboard] });
  }

  /** Waits until the page says this, and answers all of its text. */
  async reads(words: RegExp): Promise<string> {
    let text = "";
    for (const end = Date.now() + 15_000; Date.now() < end; await sleep(150)) {
      // Between two pages there is nothing to ask.
      text = await this.text().catch(() => "");
      if (words.test(text)) return text;
    }
    throw new Error(`The page never said ${words}. It says: ${text}`);
  }

  async picture(): Promise<Buffer> {
    return Buffer.from(await this.#ask<string>("GET", `${this.#session}/screenshot`), "base64");
  }

  async #find(selector: string): Promise<string> {
    const found = await this.#ask<Record<string, string>>("POST", `${this.#session}/element`, {
      using: "css selector",
      value: selector,
    });
    return `${this.#session}/element/${Object.values(found)[0]}`;
  }

  async #ask<T>(method: string, path: string, body?: object): Promise<T> {
    const response = await fetch(`http://localhost:${PORT}${path}`, {
      method,
      ...(body && { body: JSON.stringify(body) }),
      // Starting a simulated iPhone takes minutes.
      signal: AbortSignal.timeout(path === "/session" ? 300_000 : 60_000),
    });
    const { value } = (await response.json()) as {
      value: T & { error?: string; message?: string };
    };
    if (!response.ok) throw new Error(`${method} ${path}: ${value.error} ${value.message}`);
    return value;
  }
}
