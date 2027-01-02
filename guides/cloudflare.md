# Set up Image Frame on Cloudflare

Your own copy of the relay runs on Cloudflare, for free and around the clock. AI apps on the web, your phone and
your computer can all reach it. It takes about 20 minutes, a part of it waiting, and you don't need to install
anything.

[Other ways to run it](../README.md#set-it-up)

## What you need

- A free [Cloudflare account](https://dash.cloudflare.com/sign-up).
- A free [GitHub account](https://github.com/signup). Cloudflare puts your copy of the code there.
- An AI app that takes custom connectors, such as Claude.
- A SwitchBot AI Art Frame that already works with the SwitchBot app, and has **Cloud Service** turned on there.
  No frame yet? Step 3 has made-up ones.

## 1. Make up a passphrase

It must have at least 16 characters. Four or five random words are good. Save it in your password manager now:
you sign in to your relay with it, and nobody can look it up for you.

## 2. Put your copy on Cloudflare

1. Press this button, and sign in to Cloudflare.

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mike-north/image-frame)
2. Choose your GitHub account, or connect it there. Cloudflare makes a private copy of the code in it.
3. Leave the suggested names as they are. Put your passphrase in the field **OWNER_PASSPHRASE**.
4. Press **Create and deploy**, and wait until it is done. That can take a few minutes.

Cloudflare then shows your relay's address. It looks like `https://image-frame-relay.<your name>.workers.dev`.
Open it. You should see "A personal relay to someone's picture frames". Keep the address. The next steps use it.

## 3. To try it without a frame: turn on made-up frames

Skip this step if you want to use your own frames.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/workers-and-pages), open
   **Workers & Pages**, and then your relay.
2. Open **Settings**. Under **Variables and Secrets**, choose **Add**.
3. Choose the type **Secret**, the name `DEMO_FRAMES` and the value `true`. Then press **Deploy**.

Your relay now offers two made-up frames, Hall and Stairs. You connect them in the next step. Nothing that you send
them leaves the relay, and links to pictures aren't opened.

## 4. Connect your frames

1. Open `https://<your relay>/owner`, type your passphrase and press **Connect my frames**.
2. Fill in the two values. The page says where the SwitchBot app shows them. Made-up frames have made-up values,
   which the page shows too.
3. Press **Connect**. The page says how many frames it found. Your AI app comes next.

## 5. Add it to your AI app

In Claude, on the web or in the desktop app:

1. Open [**Customize**, then **Connectors**](https://claude.ai/customize/connectors), and choose
   **Add custom connector**.
2. Name it `Image Frame`. The address is your relay's, with `/mcp` at the end:
   `https://<your relay>/mcp`.
3. Add it and connect. Your relay opens and asks whether to let Claude use your frames. Type your passphrase and
   press **Allow**.

Your phone then has it too. Other apps that take a connector by its address work the same way.

## 6. Send your first picture

Ask your AI app:

> List my picture frames. Then send https://image-frame.com/wheat.jpg to one of them, and tell me when it shows.

It is a painting by Van Gogh. The first picture after connecting waits for about 6 minutes, because the relay
doesn't know when the frame last changed. Then the frame takes a minute or two to draw it. If the app stops
waiting before that, ask it again later. The app says "probably showing" at the end, because only a look at the
wall can prove it.

**Done.** You can send any picture that has a link which everyone can open. A frame rests for 6 minutes between
pictures, so a second one waits for a while.

## Change from made-up frames to your own

Delete `DEMO_FRAMES` in the same place in Cloudflare's dashboard, and deploy if it asks you to. The made-up frames
are gone then, and the relay has none until you do step 4 again with the values from the SwitchBot app. Your AI
app stays connected.

## If something doesn't work

| What you see | What to do |
| --- | --- |
| The relay says that its passphrase is missing or too short | In **Variables and Secrets**, set `OWNER_PASSPHRASE` to at least 16 characters, and deploy |
| "This link no longer works" | A link to connect frames works once, for 15 minutes. Start again at `/owner` |
| The maker refuses the values | Copy the token and the secret key again, and check that they aren't swapped |
| The page to connect your frames doesn't say that they are made up | The value of `DEMO_FRAMES` must be exactly `true`, in small letters |
| "Connected, but no frames found" | In the SwitchBot app, turn on Cloud Service for each frame |
| Your AI app says that it couldn't connect | Check that the address ends in `/mcp`. Then remove the connector, add it again, and sign in once more |
| You forgot the passphrase | Set a new one in **Variables and Secrets**. Your frames and apps stay |
| Anything else | Open `https://<your relay>/owner`, type your passphrase and press **Check my relay**. It says what is wrong, and what to do |

Still stuck? [Ask for help](../README.md#getting-help).

Next: [what an app can do](../README.md#what-an-app-can-do), [REST for your own programs](../README.md#rest) and
[keeping it safe](../README.md#keeping-it-safe).
