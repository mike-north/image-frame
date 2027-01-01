# image-frame

Gets finished pictures onto digital picture frames, gently.

This runs Image Frame on your own computer, for the AI apps there. It holds the credentials for your
frames, and gives those apps one safe way to send a picture. It works with SwitchBot AI Art Frames. Support for
Samsung's The Frame is new, and hasn't been tried on a real TV.

It needs Node 22.19 or later, and an app that can start an MCP server, such as Claude Desktop. Put this in the
app's settings file. In Claude Desktop, that is **Settings**, then **Developer**, then **Edit Config**:

```json
{
  "mcpServers": {
    "image-frame": {
      "command": "npx",
      "args": ["-y", "--fetch-retries=0", "image-frame@<version>"],
      "env": { "DEMO_FRAMES": "true" }
    }
  }
}
```

Quit the app completely, open it again and ask it: "List my picture frames." It gives you a link for connecting
them. The first picture after that waits for about 6 minutes, so keep the app open. The line with `DEMO_FRAMES` is for trying it out with two made-up frames. For your own, leave that line out, and
the comma before it.

[The guide](https://github.com/mike-north/image-frame/blob/main/guides/own-computer.md) has every step, also for
Claude Code and other apps.

For apps on the web or on your phone, and for programs that use REST, run it
[on Cloudflare or with Docker](https://github.com/mike-north/image-frame#set-it-up) instead.
