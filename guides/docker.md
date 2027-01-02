# Set up Image Frame with Docker

The relay runs on a computer of yours that is always on, such as a home server. Your own programs can use it over
REST, and AI apps over MCP. It takes about 20 minutes, a part of it waiting.

Nothing of it is on Cloudflare. SwitchBot frames still get their pictures through SwitchBot's own cloud. The relay
also looks up newer versions, which you can [turn off](../README.md#upgrade-with-docker).

Not sure? See the [other ways to run it](../README.md#set-it-up).

## What you need

- A computer that is always on, with [Docker](https://docs.docker.com/get-started/get-docker/). Check that
  `docker compose version` says 2.20 or later.
- A SwitchBot AI Art Frame that already works with the SwitchBot app, and has **Cloud Service** turned on there,
  or a [Samsung The Frame](../README.md#samsung-the-frame). No frame yet? Step 1 has made-up ones.
- Only for AI apps on the web or your phone: an https address that leads to this computer. See
  [step 5](#5-let-ai-apps-on-the-web-reach-it).

## 1. Make two files

The commands in this guide are for Linux and Mac. On Windows, use them in a
[WSL](https://learn.microsoft.com/windows/wsl/install) terminal.

Make a folder, such as `image-frame`, and open a terminal in it.

**`passphrase.txt`** holds the passphrase that you sign in to your relay with. This makes a random one
and shows it:

```sh
LC_ALL=C tr -dc 'a-km-np-z2-9' </dev/urandom | head -c 20 | sed 's/..../&-/g;s/-$//' > passphrase.txt
cat passphrase.txt; echo
```

Save the passphrase in your password manager too. The relay reads the file as user 1000, which
isn't you on every computer, so the file must stay readable for others.

**`compose.yaml`** tells Docker what to run:

```yaml
services:
  relay:
    build: https://github.com/mike-north/image-frame.git#v0.4.0
    restart: unless-stopped
    ports: ["127.0.0.1:8787:8787"]
    volumes: ["relay:/data"]
    secrets: [passphrase]
    environment:
      OWNER_PASSPHRASE_FILE: /run/secrets/passphrase
      # To try it without a frame:
      # DEMO_FRAMES: "true"
      # For a tunnel or proxy, both of these:
      # PUBLIC_URL: https://relay.example
      # BEHIND_PROXY: "true"
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
volumes:
  relay:
secrets:
  passphrase:
    file: ./passphrase.txt
```

**To try it without a frame,** remove the `# ` before `DEMO_FRAMES`. The relay then has two made-up frames, Hall
and Stairs, and nothing that you send them leaves the relay.

## 2. Start it

```sh
docker compose up --detach --wait
```

The first time, Docker builds the relay, which takes a few minutes. When the command ends without an error, the
relay is ready. If it doesn't, `docker compose logs` says why.

## 3. Connect your frames

1. On the same computer, open http://localhost:8787/owner . Type your passphrase and press
   **Connect my frames**. If that computer has no screen, run this on another one, and open the address there:
   `ssh -L 8787:localhost:8787 <you>@<that computer>`.
2. Fill in the two values. The page says where the SwitchBot app shows them. Made-up frames have made-up values,
   which the page shows too. If the page has several forms, fill in only the one of your frame's maker.
3. Press **Connect**. The page says how many frames it found.

## 4. Send your first picture

1. Go back to http://localhost:8787/owner , type your passphrase and press **API keys**. Give the key a name, leave
   the rest as it is, type your passphrase again and press **Make a key**. Copy it, because it is shown only once.
2. List your frames. Put your key in place of `<key>`:

   ```sh
   RELAY_KEY="<key>"
   curl http://localhost:8787/api/v1/frames -H "Authorization: Bearer $RELAY_KEY"
   ```

3. Send a picture to one of them. Put its `frame_id` from the answer in place of `hall`:

   ```sh
   curl http://localhost:8787/api/v1/frames/hall/pictures -H "Authorization: Bearer $RELAY_KEY" \
     -d '{ "image_url": "https://image-frame.com/wheat.jpg" }'
   ```

   The answer is a task with a `task_id`. The picture is a painting by Van Gogh.

4. Ask how it goes. Put the `task_id` in place of `<task>`:

   ```sh
   curl "http://localhost:8787/api/v1/tasks/<task>?wait=50" -H "Authorization: Bearer $RELAY_KEY"
   ```

   It answers when the picture is done, or else after 50 seconds. Ask again until `finished` is `true`. The first
   picture after connecting is `waiting` for about 6 minutes, because the relay doesn't know when the frame last
   changed. `sends_at` says until when. Then it is `sent`, and the frame takes a minute or two to draw it. At the
   end it is `probably_showing`, because only a look at the wall can prove it. If it ends as `failed` or
   `unconfirmed`, `message` says why.

**Done.** You can send any picture that has a link which everyone can open. A frame rests for 6 minutes between
pictures, so a second one waits for a while. [REST](../README.md#rest) has everything else that a program can do,
and this script sends a picture and waits for it. Save it as `send.sh`:

```sh
#!/bin/sh
# Use: RELAY_KEY=<key> sh send.sh hall https://image-frame.com/wheat.jpg
api=http://localhost:8787/api/v1
ask() { curl --silent --show-error -H "Authorization: Bearer $RELAY_KEY" "$@"; }

answer=$(ask "$api/frames/$1/pictures" -d "{ \"image_url\": \"$2\" }")
task=$(echo "$answer" | sed -n 's/.*"task_id":"\([^"]*\)".*/\1/p')
[ -n "$task" ] || { echo "$answer"; exit 1; }
echo "$answer" | sed -n 's/.*"message":"\([^"]*\)".*/\1/p'
while echo "$answer" | grep -q '"finished":false'; do
  next=$(ask "$api/tasks/$task?wait=50") && answer=$next || sleep 10
done
echo "$answer"
echo "$answer" | grep -q '"state":"probably_showing"'
```

It says when the picture will be sent, and then nothing until it is done. It succeeds only if it ends with
`probably_showing`. If it fails, read its last line: the picture may still be waiting or even be showing.

**With Claude Code on the same computer,** run this, and sign in with your passphrase in the browser that opens:

```sh
claude mcp add --scope user --transport http image-frame http://localhost:8787/mcp
claude mcp login image-frame
```

Then ask it to list your picture frames, and to send one of them a picture.

If you do step 5 later, run `claude mcp remove --scope user image-frame`, and add it again with your https address.

## 5. Let AI apps on the web reach it

AI apps on the web or your phone need an https address that the internet can reach. Anyone can then open your
relay's pages, but needs the passphrase or a key to do anything. So use a long random passphrase, as the one from
step 1.

No computer that is always on? [Rent a small server](cloud-server.md) instead.

1. Get an address. If you have none, a tunnel is the easiest. With [Tailscale](https://tailscale.com/download),
   which has a free plan, install it on this computer, sign in, and run:

   ```sh
   tailscale funnel --bg 8787
   ```

   The first time, it shows a link for allowing this. Then it shows your address, such as `https://<this
   computer>.<your network>.ts.net`. `tailscale funnel --https=443 off` ends it again. A new
   address can take 10 minutes to work everywhere. We have tried the relay behind Tailscale's proxy, but not yet over the internet with
   this command. [Tailscale's own guide](https://tailscale.com/docs/features/tailscale-funnel) has more.
2. In `compose.yaml`, remove the `# ` before `PUBLIC_URL` and `BEHIND_PROXY`, and set `PUBLIC_URL` to your
   address. Do this before you sign in any app, because apps are signed in to that address.
3. Run `docker compose up --detach --wait` again.
4. Check it: open `https://<your address>/health` on your phone, with Wi-Fi off. It should say `"status":"ok"`.
5. In your AI app, add `https://<your address>/mcp` as a custom connector, and sign in with your passphrase.
   [The guide for Cloudflare](cloudflare.md#5-add-it-to-your-ai-app) shows where that is in Claude.

**With a proxy of your own,** do steps 2 to 5 with its address. These settings are for one proxy that visitors reach
directly, installed on the same computer. In Caddy, this is enough:

```
relay.example {
  reverse_proxy 127.0.0.1:8787
}
```

nginx needs these lines, in the `server` block that has your certificate:

```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_read_timeout 130s;
  client_max_body_size 8m;
}
```

**Don't leave out `X-Forwarded-For`.** The relay counts wrong passphrases by the last address there. Without that line,
visitors can make up an address for each try. They can then guess far more often, or lock you out for the day.

- **The proxy runs in Docker too:** add it to the same `compose.yaml`, and use `relay:8787` in place of
  `127.0.0.1:8787`, which would be the proxy itself. If nginx still answers `502` a while after an upgrade, restart
  nginx, because it remembers the relay's old address.
- **Another proxy, or several in a row:** the `Host` header must arrive unchanged. The last address in
  `X-Forwarded-For` must be the visitor's, not that of another proxy, or one stranger can lock everyone out. If
  `X-Forwarded-Proto` is set, it must be `https`. Allow answers that take 2 minutes, and requests of 8 MB.

While the relay restarts or is upgraded, the proxy answers with an error for some seconds.

## Change from made-up frames to your own

Put the `# ` before `DEMO_FRAMES` again, and run `docker compose up --detach --wait`. The made-up frames are gone
then, and the relay answers `not_set_up`. Do step 3 again with the values from the SwitchBot app. Your keys and apps
stay. Your own frames may have other ids, so list them again for your scripts.

## Back it up, and bring it back

**Most people need no backup.** Keep your passphrase in a password manager. If this computer dies, follow this guide
again on another one: connect your frames again, add your apps again, and make new keys for your programs. You also
lose the room and size of your frames, if you noted them, the list of earlier pictures, and one that waits. A frame
that you have renamed can get another id.

A backup keeps all of that, and your keys go on working. An AI app that has used the relay since the backup has to
sign in again.

**Keep it as safe as a password.** Everything that the relay knows is in it, also the key that opens your frames'
credentials. Whoever has the file can use your account at the frames' maker. So don't put it in a shared or synced
folder, unless you encrypt it first. Your passphrase isn't in it, and neither is `compose.yaml`. Keep a copy of both.

### Make a backup

1. See to it that no picture is waiting, because one that waits in the backup isn't sent when you bring it back. A
   backup made by version 0.4.0 would still send it, however old it is. With a key and the commands of step 4: no frame in the list has a `task` whose `state` is
   `waiting`, `sending` or `sent`.
2. In the folder with `compose.yaml`, run this. It stops the relay for some seconds, because a copy that is made while
   it runs can be damaged.

   <!-- test: make a backup -->
   ```sh
   docker compose stop
   (umask 077; docker compose run --rm -T relay tar -c -C /data . </dev/null > relay-backup.new) &&
     mv relay-backup.new relay-backup.tar && tar -tf relay-backup.tar
   docker compose up --detach --wait
   ```

   It should list `./relay.db`. If it doesn't, no backup was made, and an earlier `relay-backup.tar` is still as it was.
   Delete `relay-backup.new` then.
3. Move `relay-backup.tar` to a safe place.

### Bring it back

1. **Turn the old relay off, if its computer still works.** Run `docker compose down` there, without `--volumes`, so
   that you can still go back to it. Never run both at the same time. They don't know of each other, so your frames
   wouldn't get their rest. If you are moving, make the backup right before this.
2. On the new computer, put `compose.yaml`, `passphrase.txt` and `relay-backup.tar` into one folder, and open a
   terminal there. The version in `compose.yaml` must be the one that made the backup, or a newer one. The passphrase
   may be a new one. Check the backup: `tar -tf relay-backup.tar` should list `./relay.db`, without an error.
3. Only if a relay has already run on this computer, from this folder or another one of the same name: remove it, with
   everything that it keeps. This can't be undone.

   ```sh
   docker compose down --volumes
   ```

4. Put the backup in place, and start the relay:

   <!-- test: bring it back -->
   ```sh
   docker compose build &&
     docker compose run --rm -T relay sh -c 'test ! -e /data/relay.db && tar -x -C /data' < relay-backup.tar &&
     docker compose up --detach --wait
   ```

   If it doesn't start the relay, read its last lines. When they say that the build failed, run it again. When they say
   that the relay is unhealthy, `docker compose logs` says why. Otherwise a relay was already there, or the backup is
   damaged: do step 3, and try again with a good backup.
5. Open http://localhost:8787/owner , type your passphrase and press **Check my relay**. It should name your frames. If
   their maker refuses the credentials, because you replaced them since the backup, press **Connect my frames**.
6. The relay is as it was on the day of the backup. If you have removed a key or signed your apps out since then, do
   that again now, on the same page.
7. Let your https address lead to this computer, as in [step 5](#5-let-ai-apps-on-the-web-reach-it). If the address is
   a new one, change `PUBLIC_URL`, and add the relay to each AI app again. If an app says that it isn't signed in, sign
   it in again.

Then delete copies of the backup that you don't need any more, and the old relay's data too: run
`docker compose down --volumes` on the old computer.

## If something doesn't work

| What you see | What to do |
| --- | --- |
| `docker compose up` ends with an error | `docker compose logs` says what is wrong, in a sentence |
| The passphrase file can't be read | Run `chmod 644 passphrase.txt`, and start it again |
| "Too many tries" | Ten wrong passphrases in 15 minutes lock you out. Wait 15 minutes |
| "port is already allocated" | Another program uses 8787. Change the first number, as in `"127.0.0.1:8788:8787"`, and use it in every address |
| Cursor on the same computer doesn't finish signing in | Cursor waits for the answer on port 8787, which the relay uses. Give the relay another port, as in the line above |
| The owner page doesn't open from another computer | It works only on the computer itself, or over https |
| "This link no longer works" | A link to connect frames works once, for 15 minutes. Start again at `/owner` |
| The maker refuses the values | Copy the token and the secret key again, and check that they aren't swapped |
| "Connected, but no frames found" | In the SwitchBot app, turn on Cloud Service for each frame |
| Anything else | Open `http://localhost:8787/owner`, type your passphrase and press **Check my relay**. It says what is wrong, and what to do |

Still stuck? [Ask for help](../README.md#getting-help).

Next: [settings and upgrades](../README.md#run-it-with-docker) and
[keeping it safe](../README.md#keeping-it-safe).

## Remove it

Your frames keep their last picture, and still work with their maker's app. Deleting can't be undone, but you can
always set up a new relay.

1. **Delete the relay.** If you added other programs to your `compose.yaml`, take them out first, because this deletes
   everything in that file, with its data. Then run it in the folder with that file:

   ```sh
   docker compose down --volumes --rmi all
   ```

   From then on nothing is sent. This deletes the program, and all that the relay kept: the values that you
   connected your frames with, the waiting pictures, the signed-in apps and the API keys.
2. **Delete the folder**, with `passphrase.txt` in it. If other programs use the folder too, delete only
   `passphrase.txt`, and the relay's part of `compose.yaml`. Delete your backups of the relay's data too, because they can
   open your account at the frames' maker.
3. **Close the way in from the internet**, if you did step 5. For Tailscale, run `tailscale funnel --https=443 off`. With
   a proxy of your own, take the relay's address out of its settings.
4. **Remove it from your AI apps.** In Claude, open
   [**Customize**, then **Connectors**](https://claude.ai/customize/connectors), and choose **Remove** in the menu
   beside the one with this relay's address. In Claude Code, run `claude mcp remove --scope user image-frame`, unless
   you gave that name to a new relay by now. Delete the API key from your own programs and scripts too.
5. **Look at [what stays at your frames' maker](../README.md#what-stays-at-your-frames-maker).**

Docker keeps what it downloaded to build the relay. Nothing of yours is in it, and it only takes up space.
`docker builder prune` deletes it, and the same of everything else that you built with Docker.
