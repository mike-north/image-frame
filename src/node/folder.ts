import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Where this computer keeps what programs remember: in the user's own profile, and not synced. */
export function dataFolder(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  const { IMAGE_FRAME_FOLDER: own, LOCALAPPDATA, XDG_DATA_HOME } = env;
  if (own) {
    if (!isAbsolute(own)) throw new Error("IMAGE_FRAME_FOLDER must be a full path.");
    return own;
  }
  if (platform === "darwin") return join(home, "Library", "Application Support", "image-frame");
  if (platform === "win32") {
    return join(LOCALAPPDATA || join(home, "AppData", "Local"), "image-frame");
  }
  const base = XDG_DATA_HOME && isAbsolute(XDG_DATA_HOME) ? XDG_DATA_HOME : null;
  return join(base ?? join(home, ".local", "share"), "image-frame");
}
