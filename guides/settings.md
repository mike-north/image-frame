# Settings, and where everything is kept

On Cloudflare, settings are in your relay's **Variables and Secrets**. [Its guide](cloudflare.md) names the two that you
may need, `OWNER_PASSPHRASE` and `DEMO_FRAMES`.

## On your own computer

**A picture can only be sent while an AI app that uses the relay is open.** One that still waits when you
close the last app is kept, and sent the next time one starts. If you use several apps, they share one
relay, with the same frames and limits. When the app that runs it closes, another one goes on.

**What is kept, and where.** The relay keeps everything in one folder of your user account:

| Computer | Folder |
| --- | --- |
| Mac | `~/Library/Application Support/image-frame` |
| Windows | `%LOCALAPPDATA%\image-frame` |
| Linux | `~/.local/share/image-frame` |

Your frames' credentials are in it, sealed. On a Mac, the key that opens them is in your keychain. On
Windows and Linux it is in the same folder, which only your user account can read. So don't share or sync that
folder, and treat a backup of it like a password. On any of them, a program that you run yourself could get at
the credentials.

The guide says [what a backup is good for, and how to bring it back](own-computer.md#back-it-up-and-bring-it-back).

| Setting | What it does |
| --- | --- |
| `IMAGE_FRAME_FOLDER` | Another folder, as a full path. It must be on this computer's own disk. Choose one that only you can read, above all on Windows, where the relay can't see to that. Don't use one that a relay in Docker uses |
| `DEMO_FRAMES` | `true` uses made-up frames, and keeps them apart from your real ones |
| `VERSION_CHECK` | `off` never looks up versions. See [Looking up versions](upgrading.md#looking-up-versions) |

They are environment variables. In Claude Desktop's file, they go in `"env": { }` beside `"args"`. Write a Windows
folder with forward slashes there, such as `"C:/Users/you/frames"`, because a single backslash breaks the file. In
Claude Code, put `--env NAME=value` right after `image-frame`, before the `--`.

## With Docker

Programs on the same computer can use `http://localhost:8787`. To let others at home use REST, publish the
port as `"8787:8787"`. A key then crosses your network unencrypted. The owner page and sign-in only work
over https or on the computer itself.

| Setting | What it does |
| --- | --- |
| `OWNER_PASSPHRASE_FILE` | A file with the passphrase. `OWNER_PASSPHRASE` takes the passphrase itself |
| `PUBLIC_URL` | The https address that people and apps use. Set it before you sign in apps, because they are signed in to that address |
| `BEHIND_PROXY` | `true` if everything reaches the relay through your proxy or tunnel. Wrong passphrases are then counted for each visitor, by the last address in `X-Forwarded-For`. Without it, strangers who try wrong ones lock you out too. Leave it off when there is no proxy, because callers could then fake their address |
| `VERSION_CHECK` | `off` turns off the look-up of newer versions, which is on by default. Then you aren't told about new versions, and a dangerous version can't be stopped on your relay. Turn it off where your network blocks the look-up too, because requests could otherwise wait for it for up to 3 seconds |
| `DEMO_FRAMES` | `true` uses made-up frames in place of your real ones |

**Everything the relay keeps is in `/data`**: the frames, signed-in apps, keys and waiting pictures. Stopping
it at any moment is safe. A waiting picture is sent when it runs again. Only one relay can use a folder at a
time.

**Whoever can read `/data` can get your frames' credentials**, because the key that opens them is stored
there too. Treat a backup of it like a password.

The guide says [what a backup is good for, and how to bring it back](docker.md#back-it-up-and-bring-it-back).
