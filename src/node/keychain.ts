import { spawn } from "node:child_process";
import type { Vault } from "../host.ts";

/** By its full path, so that no other program of that name can take its place. */
const SECURITY = "/usr/bin/security";
const SERVICE = "image-frame";
const IN_KEYCHAIN = "in the keychain";
/** The Mac may ask its owner to unlock the keychain. */
const WAIT_MS = 60_000;

/**
 * Keeps the relay's private key in the Mac's keychain, so that a copy of the relay's folder, such as a
 * backup, opens nothing. Every program of the same user can still ask the keychain for it.
 */
export const keychain: Vault = {
  async put(publicKey, privateKey) {
    const text = Buffer.from(privateKey).toString("base64url");
    // Over standard input, because others can see the arguments of a program.
    await security(
      ["-i"],
      `add-generic-password -U -s ${SERVICE} -a ${publicKey} -l "Image Frame" -w ${text}\n`,
    );
    // It says nothing when a line of its input fails.
    if ((await this.get(publicKey, IN_KEYCHAIN)) !== privateKey) {
      throw new Error("The keychain didn't keep the relay's key.");
    }
    return IN_KEYCHAIN;
  },
  async get(publicKey, stored) {
    if (stored !== IN_KEYCHAIN) return stored;
    const text = await security(["find-generic-password", "-s", SERVICE, "-a", publicKey, "-w"]);
    return Buffer.from(text.trim(), "base64url").toString();
  },
};

/** For anywhere but a Mac: the key is in the database. */
export const noKeychain: Vault = {
  put: async (_, privateKey) => privateKey,
  get: async (_, stored) => {
    if (stored === IN_KEYCHAIN) throw new Error("The relay's key is in the keychain of a Mac.");
    return stored;
  },
};

function security(args: string[], input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(SECURITY, args, {
      stdio: ["pipe", "pipe", "ignore"],
      timeout: WAIT_MS,
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`The keychain refused (${code ?? "no answer"}).`));
    });
    child.stdin.end(input);
  });
}
