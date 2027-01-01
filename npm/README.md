# image-frame

Gets finished pictures onto digital picture frames, gently.

This runs Image Frame on your own computer, for the AI apps there, with MCP. It holds the credentials for your
frames, and gives those apps one safe way to send a picture. It works with SwitchBot AI Art Frames.

Your AI app starts it with this command, always with an exact version:

```sh
npx -y --fetch-retries=0 image-frame@<version>
```

[How to set it up](https://github.com/mike-north/image-frame#on-your-own-computer) has the steps for Claude
Desktop, Claude Code and other apps, and says what is kept where. It needs Node 22.19 or later.

For apps on the web or on your phone, and for programs that use REST, run it
[on Cloudflare or with Docker](https://github.com/mike-north/image-frame) instead.
