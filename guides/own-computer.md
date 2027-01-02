# Set up Image Frame on your own computer

Your AI app starts the relay by itself, on your Mac, Windows or Linux computer. You need no account and no
passphrase. It takes about 15 minutes, most of it waiting for the first picture.

It works for AI apps on this computer only, and sends pictures only while one of them is open.
[Other ways to run it](../README.md#set-it-up) reach further.

## What you need

- An AI app that can start an MCP server, such as Claude Desktop or Claude Code.
- [Node](https://nodejs.org) 22.19 or later. To check, run `node --version` in a terminal.
- A SwitchBot AI Art Frame that already works with the SwitchBot app, and has **Cloud Service** turned on there,
  or a [Samsung The Frame](../README.md#samsung-the-frame). No frame yet? You can try it with made-up ones.

**On Windows, the terminal to use is Command Prompt:** press the Windows key, type `cmd` and press Enter. PowerShell
refuses some of the commands here, or changes them. If you have just installed Node, open a new one.

## 1. Add it to your AI app

These steps turn on two made-up frames, Hall and Stairs, so that you can try everything first. Nothing that you
send them leaves your computer. For your own frames, leave out the part that each step names.

### Claude Desktop

1. Open **Settings**, then **Developer**, then **Edit Config**. That shows you the file
   `claude_desktop_config.json`. Open it in a text editor.
2. If the file is empty or has only `{}`, replace that with this:

   ```json
   {
     "mcpServers": {
       "image-frame": {
         "command": "npx",
         "args": ["-y", "--fetch-retries=0", "image-frame@0.4.0"],
         "env": { "DEMO_FRAMES": "true" }
       }
     }
   }
   ```

   For your own frames, use this instead:

   ```json
   {
     "mcpServers": {
       "image-frame": {
         "command": "npx",
         "args": ["-y", "--fetch-retries=0", "image-frame@0.4.0"]
       }
     }
   }
   ```

   If the file already has other things in it, keep them. Another server and Image Frame together look like this,
   with a comma between the two:

   ```json
   {
     "mcpServers": {
       "another-server": { "command": "…" },
       "image-frame": {
         "command": "npx",
         "args": ["-y", "--fetch-retries=0", "image-frame@0.4.0"],
         "env": { "DEMO_FRAMES": "true" }
       }
     }
   }
   ```

   Not sure? Paste the text of your file and the first block into a chat with Claude, and ask it to put them
   together. Take out passwords and keys of other servers first.
3. Save the file, quit Claude Desktop completely and open it again. Closing the window isn't enough.
   On Windows, right-click its icon near the clock and choose **Quit**. It may be behind the small arrow there.

### Claude Code

Run this in a terminal. Then start `claude`, in a folder that you have told it to trust, and keep it open. For
your own frames, leave out `--env DEMO_FRAMES=true`.

```sh
claude mcp add --scope user --transport stdio image-frame --env DEMO_FRAMES=true -- npx -y --fetch-retries=0 image-frame@0.4.0
```

### Other apps

Any app that can start an MCP server needs the same command: `npx -y --fetch-retries=0 image-frame@0.4.0`. For
made-up frames, set the environment variable `DEMO_FRAMES` to `true`.

Always give the exact version. Without it, npx may run one that you didn't choose. `--fetch-retries=0` lets the
relay start quickly when there is no internet.

## 2. Connect your frames

1. Ask your AI app: **"List my picture frames."** It answers with a link that works once, for 15 minutes.
2. Open the link in a browser on the same computer.
3. Fill in the two values. The page says where the SwitchBot app shows them. Made-up frames have made-up values,
   which the page shows too. If the page has several forms, fill in only the one of your frame's maker.
4. Press **Connect**. The page says how many frames it found. Go back to your AI app.

## 3. Send your first picture

Ask your AI app:

> Send https://image-frame.com/wheat.jpg to one of my frames, and tell me when it shows.

It is a painting by Van Gogh. The first picture after connecting waits for about 6 minutes, because the relay
doesn't know when the frame last changed. Then the frame takes a minute or two to draw it. Keep the app open until
then. If it stops waiting earlier, ask it again later. It says "probably showing" at the end, because only a look
at the wall can prove it.

**Done.** You can send any picture that has a link which everyone can open. A frame rests for 6 minutes between
pictures, so a second one waits for a while.

## Change from made-up frames to your own

1. In Claude Desktop, open the settings file again. In the part for `image-frame`, delete `"env": { "DEMO_FRAMES":
   "true" }` and the comma before it. Leave everything else as it is. In Claude Code, run `claude mcp remove
   --scope user image-frame`, and then the command of step 1 without `--env DEMO_FRAMES=true`.
2. Quit the app completely and open it again.
3. Do step 2 again, with the values from the SwitchBot app.

Made-up frames are kept apart from real ones, so nothing is left over.

## Back it up, and bring it back

**Most people need no backup.** If this computer dies, follow this guide again on another one, and connect your frames
again. You only lose the room and size of a frame, if you noted them, the list of earlier pictures, and one that waits.
To keep rooms and sizes, ask your AI app for a list of your frames with both, and save that.

**On a Mac, a copy of the relay's folder doesn't work on another computer.** The key that opens your frames'
credentials isn't in the folder, but in this Mac's keychain. So set up again there, without the copy.

**On Windows and Linux,** you can copy the folder:

| Computer | Folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\image-frame` |
| Linux | `~/.local/share/image-frame` |

Windows keeps the files of some apps in another place. If the folder isn't there, look for `image-frame` in
`%LOCALAPPDATA%\Packages\<the app>\LocalCache\Local`, and put it back into the same place of the new computer. We
haven't tried that. If you have set `IMAGE_FRAME_FOLDER`, it is that folder.

**Keep the copy as safe as a password.** That key is in it, so whoever has the copy can use your account at the frames'
maker. Don't put it in a shared or synced folder, unless you encrypt it first.

To make a copy:

1. Ask your AI app: **"Is a picture waiting for any of my frames?"** Wait until it is done, or cancel it. One that waits
   in the copy isn't sent when you bring it back. A copy made by version 0.4.0 would still send it, however old it is.
2. Quit every AI app that uses Image Frame completely. A copy that is made while it runs can be damaged.
3. Copy the whole folder to a safe place.

To bring it back:

1. Take Image Frame out of your AI apps on the old computer, if that still works. Never run the old relay and the
   restored one at the same time. They don't know of each other, so your frames wouldn't get their rest.
2. On the new computer, quit every AI app that uses Image Frame. If the folder is already there, give it another name.
   Don't copy into it, because the relay then can't know that its data is from earlier.
3. Copy the saved folder to its place, so that the file `relay.db` is directly in `image-frame`. On
   Linux, run `chmod 700 ~/.local/share/image-frame`, so that only you can read it.
4. Do [step 1](#1-add-it-to-your-ai-app) for your own frames, with the version that you had or a newer one.
5. Ask your AI app: **"List my picture frames."** They are there without connecting them again. If not, run
   `npx -y image-frame@0.4.0 --check` in a terminal, which says what is wrong. If the maker refuses the credentials,
   because you replaced them since the copy, do [step 2](#2-connect-your-frames) again.

Then delete copies that you don't need any more.

## If something doesn't work

| What you see | What to do |
| --- | --- |
| The app doesn't know Image Frame | Quit the app completely and open it again. In Claude Desktop, **Settings**, then **Developer**, shows whether it started, and its log. In Claude Code, type `/mcp` and choose to reconnect |
| The app says that the connection closed, or can't read its settings | Look for a missing or extra comma or bracket. Then run `npx -y image-frame@0.4.0 --check` in a terminal, which also says if Node is too old |
| "image-frame needs Node 22.19 or later" | Install a newer [Node](https://nodejs.org), and restart the app |
| "Running scripts is disabled on this system", or "unknown option '-y'" | That is PowerShell. Use Command Prompt: press the Windows key, type `cmd` and press Enter |
| "npx" isn't found | Install Node from [nodejs.org](https://nodejs.org). Some other ways to install it hide it from apps |
| "This link no longer works", or the page can't be reached | A link works once, for 15 minutes, and while the app is open. Ask the app for a new one |
| The page to connect your frames doesn't say that they are made up | Check the spelling of `DEMO_FRAMES` in the settings |
| The maker refuses the values | Copy the token and the secret key again, and check that they aren't swapped |
| "Connected, but no frames found" | In the SwitchBot app, turn on Cloud Service for each frame |
| Anything else | Run `npx -y image-frame@0.4.0 --check` in a terminal. It says what is wrong, and what to do. With made-up frames on a Mac or Linux, put `DEMO_FRAMES=true ` in front. On Windows, run `set DEMO_FRAMES=true` first, in the same Command Prompt, and close that window afterwards |

Still stuck? [Ask for help](../README.md#getting-help).

Next: [where everything is kept, and other settings](../README.md#on-your-own-computer) and
[what an app can do](../README.md#what-an-app-can-do).

## Remove it

Your frames keep their last picture, and still work with their maker's app. Deleting can't be undone, but you can
always set up a new relay.

1. **Take it out of every AI app that uses it.** In Claude Desktop, open the settings file again and delete the part
   for `image-frame`, and the comma that is left over if there is one. In Claude Code, run
   `claude mcp remove --scope user image-frame`, unless you gave that name to a new relay by now.
2. **Quit those apps completely.** From then on nothing is sent.
3. **Delete what the relay kept.** That is the values that you connected your frames with and the waiting pictures,
   also those of made-up frames. If you set `IMAGE_FRAME_FOLDER`, delete that folder instead. Look into it first, in
   case you keep other things there. On a Mac, run the second command below as well. Delete your copies of the folder
   too, because they can open your account at the frames' maker.

   On a Mac, run this in a terminal. The second command deletes the key in your keychain:

   ```sh
   rm -r ~/Library/Application\ Support/image-frame
   while security delete-generic-password -s image-frame; do :; done
   ```

   It ends by saying that the item could not be found, because none is left.

   On Windows, this one step needs PowerShell: press the Windows key, type `powershell` and press Enter. Then run:

   ```powershell
   Remove-Item -Recurse -Force "$env:LOCALAPPDATA\image-frame"
   Remove-Item -Recurse -Force "$env:LOCALAPPDATA\Packages\*\LocalCache\Local\image-frame"
   ```

   Windows may keep the files of some apps in the second place. It is fine if one of the two isn't found.

   On Linux:

   ```sh
   rm -r "${XDG_DATA_HOME:-$HOME/.local/share}/image-frame"
   ```

4. **Look at [what stays at your frames' maker](../README.md#what-stays-at-your-frames-maker).**

npm keeps a copy of the program, and your AI app may keep old logs about it. Your frames' token and key are in neither.
To delete npm's copy, run `npm cache clean --force` in a terminal (on Windows, in Command Prompt), and delete the folder `_npx` in the folder that
`npm config get cache` names. That empties npm's cache for everything, so npm downloads what it needs again.
