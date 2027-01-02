import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** Where the relay keeps its data: in the user's own profile, outside the folders that are usually synced. */
export function dataFolder(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  home = homedir(),
): string {
  const { IMAGE_FRAME_FOLDER: own, XDG_DATA_HOME } = env;
  if (own) {
    if (!isAbsolute(own)) throw new Error("IMAGE_FRAME_FOLDER must be a full path.");
    return own;
  }
  if (platform === "darwin") return join(home, "Library", "Application Support", "image-frame");
  // Not in AppData: Claude Desktop's Windows package gets a copy of its own there, and so does what it
  // starts. Its relay and one that is started from a terminal would then not find each other.
  if (platform === "win32") return join(home, ".image-frame");
  const base = XDG_DATA_HOME && isAbsolute(XDG_DATA_HOME) ? XDG_DATA_HOME : null;
  return join(base ?? join(home, ".local", "share"), "image-frame");
}
