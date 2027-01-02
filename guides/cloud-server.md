# Set up Image Frame on a small cloud server

The relay runs on a server that you rent, and AI apps on the web or your phone can reach it. Choose this if you want
neither Cloudflare nor a computer at home that is always on. It costs a few dollars a month. It takes about 40
minutes, a part of it waiting.

Not sure? See the [other ways to run it](../README.md#set-it-up). On Cloudflare it is free, and there is no server to
look after.

## Two kinds of server

| | A plain server | A service that runs it for you |
| --- | --- | --- |
| Steps | 1 to 7 below | [With Fly.io](#with-flyio-instead) |
| Costs at least | $6 a month at [DigitalOcean](https://www.digitalocean.com/pricing/droplets), or $7 at [Amazon Lightsail](https://aws.amazon.com/lightsail/pricing/), for 1 GB of memory | $2.34 a month at [Fly.io](https://fly.io/docs/pricing/): $2.19 for the machine and $0.15 for 1 GB of storage |
| Address | Needs a domain name. If you have none, a .com costs [about $11 a year](https://porkbun.com/about/domain-cost-calculator) | Comes with one |
| You look after | The server and its updates | Only the relay |

These prices are from the companies' own pages on 2 January 2027, in the cheapest region, and
without tax or any free allowance.

> **What was tried:** the plain server's steps, on a clean virtual machine with Debian 13 and 1 GB of memory, with
> made-up frames and a test certificate. Not tried: a rented server, a real certificate and a real frame. The steps for
> Fly.io follow its documentation, and only its settings file was checked with Fly.io's own program.

Both differ from a relay at home:

- **No Samsung TV.** A TV is reached over your home network, which a cloud server isn't part of.
- **Whoever runs the server could get at your frames' credentials**, because the key that opens them is stored with
  them. So could anyone who gets into your account there. Protect it with a strong password and a second factor.
- **Your relay's data is on that server's disk.** Delete the server or its volume, and your frames, apps and keys are
  gone. You would set up again and connect your frames again.
- **Run only one relay for your frames.** Each keeps its own count of when a frame has rested, so two of them send too
  often. Turn an old one off before you start this one, and never scale to two.

## What you need

- An account at a company that rents servers.
- A domain name of yours, such as `example.com`. You use a name under it, such as `relay.example.com`.
- A SwitchBot AI Art Frame that already works with the SwitchBot app, and has **Cloud Service** turned on there.
  No frame yet? Step 4 has made-up ones.
- A terminal. The commands for your own computer are for Linux and Mac. On Windows, use them in a
  [WSL](https://learn.microsoft.com/windows/wsl/install) terminal.

## 1. Rent a server

1. Create a server with **Debian 13**, at least 1 GB of memory and a public IPv4 address. Let it use an SSH key, not a
   password. Lightsail makes a key for you, and DigitalOcean
   [explains how to make one](https://docs.digitalocean.com/products/droplets/how-to/add-ssh-keys/). At Lightsail, also
   [attach a static IP](https://docs.aws.amazon.com/lightsail/latest/userguide/lightsail-create-static-ip.html), because
   the address changes otherwise when the server stops.
2. In the company's firewall settings, let in TCP ports 22, 80 and 443, and nothing else. At Lightsail, 443 is closed
   at first.

## 2. Point a name at it

Where you manage your domain, add an **A record** for a name such as `relay`, with the server's IPv4 address. Add no
AAAA record. If your domain is at Cloudflare, set the record to **DNS only**. With another proxy in front, the relay
can't tell visitors apart, and a stranger who tries wrong passphrases locks you out too.

It can take a while until the name works. `ping relay.example.com` shows the server's address when it does, even if
nothing answers.

## 3. Prepare the server

Sign in to the server. Lightsail and DigitalOcean both have a button for it on the server's page, which opens a terminal
in your browser. From your own terminal it looks like `ssh admin@relay.example.com`, with `root` in place of `admin` at
DigitalOcean. All commands from here to step 5 run on the server.

Install Docker, and let the server install security updates by itself:

```sh
sudo apt update
sudo apt install -y docker.io docker-compose docker-buildx unattended-upgrades
```

With less than 2 GB of memory, building the relay needs some of the disk as extra memory:

```sh
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

## 4. Make three files

```sh
mkdir image-frame
cd image-frame
```

**`.env`** holds your relay's address. Put in your own name:

```sh
echo 'ADDRESS=relay.example.com' > .env
```

**`passphrase.txt`** holds the passphrase that you sign in to your relay with. This makes a random one and shows it:

```sh
LC_ALL=C tr -dc 'a-km-np-z2-9' </dev/urandom | head -c 20 | sed 's/..../&-/g;s/-$//' > passphrase.txt
cat passphrase.txt; echo
```

Save the passphrase in your password manager too. Anyone can open your relay's pages, and this is what keeps them
out, so don't make up a short one.

**`compose.yaml`** tells Docker what to run: the relay, and [Caddy](https://caddyserver.com) in front of it, which
gets a certificate for https and renews it. Run `nano compose.yaml`, paste this, and save it with Ctrl+O, Enter and
Ctrl+X:

```yaml
services:
  relay:
    build: https://github.com/mike-north/image-frame.git#v0.4.0
    restart: unless-stopped
    volumes: ["relay:/data"]
    secrets: [passphrase]
    environment:
      OWNER_PASSPHRASE_FILE: /run/secrets/passphrase
      PUBLIC_URL: https://${ADDRESS:?}
      BEHIND_PROXY: "true"
      # To try it without a frame:
      # DEMO_FRAMES: "true"
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
  caddy:
    image: caddy:2
    command: caddy reverse-proxy --from ${ADDRESS:?} --to relay:8787
    restart: unless-stopped
    ports: ["80:80", "443:443"]
    volumes: ["caddy:/data"]
volumes:
  relay:
  caddy:
secrets:
  passphrase:
    file: ./passphrase.txt
```

**To try it without a frame,** remove the `# ` before `DEMO_FRAMES`. The relay then has two made-up frames, Hall
and Stairs, and nothing that you send them leaves the relay.

## 5. Start it

```sh
sudo docker compose up --detach --wait
```

The first time, Docker builds the relay, which takes a few minutes. Then open `https://relay.example.com/health`, with
your own name, on your computer or phone. It should say `"status":"ok"`. The certificate can take a minute.

Both start again by themselves when the server restarts.

## 6. Connect your frames

1. Open `https://relay.example.com/owner`, type your passphrase and press **Connect my frames**.
2. Fill in the two values. The page says where the SwitchBot app shows them. Made-up frames have made-up values,
   which the page shows too. If the page has several forms, fill in only the one for SwitchBot.
3. Press **Connect**. The page says how many frames it found.

## 7. Send your first picture

**With an AI app:** add `https://relay.example.com/mcp` to it as a custom connector, and sign in with your passphrase.
[The guide for Cloudflare](cloudflare.md#5-add-it-to-your-ai-app) shows where that is in Claude, and what to ask.

**With a program:**

1. Go back to `https://relay.example.com/owner`, type your passphrase and press **API keys**. Give the key a name,
   leave the rest as it is, type your passphrase again and press **Make a key**. Copy it, because it is shown only once.
2. In a terminal on your own computer, list your frames. Put in your own name, and your key in place of `<key>`:

   ```sh
   RELAY=https://relay.example.com
   RELAY_KEY="<key>"
   curl $RELAY/api/v1/frames -H "Authorization: Bearer $RELAY_KEY"
   ```

3. Send a picture to one of them. Put its `frame_id` from the answer in place of `hall`:

   ```sh
   curl $RELAY/api/v1/frames/hall/pictures -H "Authorization: Bearer $RELAY_KEY" \
     -d '{ "image_url": "https://image-frame.com/wheat.jpg" }'
   ```

4. Ask how it goes. Put the `task_id` from the answer in place of `<task>`:

   ```sh
   curl "$RELAY/api/v1/tasks/<task>?wait=50" -H "Authorization: Bearer $RELAY_KEY"
   ```

   Ask again until `finished` is `true`. The first picture after connecting waits for about 6 minutes, because the
   relay doesn't know when the frame last changed. At the end it is `probably_showing`, because only a look at the wall
   can prove it. If it ends as `failed` or `unconfirmed`, `message` says why.

**Done.** You can send any picture that has a link which everyone can open. A frame rests for 6 minutes between
pictures, so a second one waits for a while.

## Look after it

For the commands here and below, sign in to the server again and run `cd image-frame` first.

- **Upgrades:** the owner page says when a newer version is out. Change the version in `compose.yaml`, then run
  `sudo docker compose up --detach --build`. Your frames, apps and waiting pictures stay.
- **Caddy:** once in a while, run `sudo docker compose pull caddy` and `sudo docker compose up --detach`.
- **Backups:** most companies can copy the whole server every day or week, for a few dollars or less. Such a copy holds
  your frames' credentials too. Don't run it next to the original, because that would be a second relay.
- **From made-up frames to your own:** put the `# ` before `DEMO_FRAMES` again, and run
  `sudo docker compose up --detach --wait`. Then do step 6 again. Your keys and apps stay.

## With Fly.io instead

Fly.io runs the relay from its `Dockerfile`, with https and an address such as `https://<your app>.fly.dev`. We haven't
tried this yet.

1. Make an account at [Fly.io](https://fly.io), [install its command](https://fly.io/docs/flyctl/install/), and run
   `fly auth login`.
2. Get the relay's code, with [Git](https://git-scm.com/downloads), and go into its folder:

   ```sh
   git clone --branch v0.4.0 https://github.com/mike-north/image-frame.git
   cd image-frame
   ```

3. Save this there as `fly.toml`. Choose a name that nobody else has in place of `my-relay-name`, in both places, and
   the [region](https://fly.io/docs/reference/regions/) nearest to you in place of `iad`:

   ```toml
   app = "my-relay-name"
   primary_region = "iad"

   [env]
     PUBLIC_URL = "https://my-relay-name.fly.dev"
     BEHIND_PROXY = "true"
     # To try it without a frame:
     # DEMO_FRAMES = "true"

   [mounts]
     source = "relay"
     destination = "/data"
     initial_size = "1GB"

   [http_service]
     internal_port = 8787
     force_https = true
     auto_stop_machines = "off"

   [checks.relay]
     type = "http"
     port = 8787
     path = "/health"
     interval = "1m"
     timeout = "5s"
     grace_period = "10s"

   [[restart]]
     policy = "always"

   [[vm]]
     size = "shared-cpu-1x"
     memory = "256MB"
   ```

4. This makes a random passphrase and shows it. Save it in your password manager:

   ```sh
   PASSPHRASE=$(LC_ALL=C tr -dc 'a-km-np-z2-9' </dev/urandom | head -c 20 | sed 's/..../&-/g;s/-$//')
   echo "$PASSPHRASE"
   ```

5. In the same terminal, make the app, give it the passphrase, and start it:

   ```sh
   fly apps create my-relay-name
   fly secrets set OWNER_PASSPHRASE="$PASSPHRASE"
   fly deploy --ha=false
   ```

6. Open `https://<your app>.fly.dev/health`. It should say `"status":"ok"`. Then do steps 6 and 7 from above with this
   address.

What is different there:

- **Lasting storage** is only the volume that `[mounts]` names. Everything else is thrown away at each start. The
  volume is on one disk. Fly.io copies it once a day and keeps the copies for 5 days.
- **Only one copy:** `--ha=false` stops Fly.io from making a second, spare machine. Never use `fly scale count`, because
  each machine would be a relay of its own, with its own volume.
- **It has to stay on.** With `auto_stop_machines` on, the machine sleeps when nobody calls, and waiting pictures
  aren't sent.
- **The health check** is the one in `fly.toml`. Fly.io doesn't use the one in the `Dockerfile`. Leave it under
  `[checks]`: one under `[http_service]` would also cut you off from the owner page when something is wrong.
- **Wrong passphrases** are counted for all visitors together, because Fly.io puts an address of its own last in
  `X-Forwarded-For`. So a stranger who tries ten wrong ones also keeps you from signing in, for 15 minutes. With a
  passphrase of your own making it can be for the rest of the day. Apps and keys that you already let in keep working.

Run these in the folder with `fly.toml`:

- **To upgrade:** `git fetch --tags`, `git checkout v<the new version>` and `fly deploy --ha=false`. The owner page
  describes the way for a plain server instead.
- **From made-up frames to your own:** put the `# ` before `DEMO_FRAMES` again, and run `fly deploy --ha=false`. Then do
  step 6 again.

**Other services** work if they run a `Dockerfile` and offer a volume that lasts, one copy that never sleeps, and
https. The volume belongs at `/data`, and user 1000 must be able to write there.

**AWS Elastic Beanstalk isn't a good fit.** Its servers
[keep nothing that lasts](https://docs.aws.amazon.com/elasticbeanstalk/latest/dg/concepts.concepts.design.html), and
[its updates](https://docs.aws.amazon.com/elasticbeanstalk/latest/dg/environment-platform-update-managed.html) start a
new server next to the old one, then delete the old one with your frames and keys on it. On AWS, use Lightsail with
the steps for a plain server.

## If something doesn't work

`sudo docker compose logs relay` and `sudo docker compose logs caddy` say what each is doing. At Fly.io it is `fly logs`.

| What you see | What to do |
| --- | --- |
| `docker compose up` ends with an error | `sudo docker compose logs relay` says what is wrong, in a sentence |
| The build ends with "Killed" or exit code 137 | The server has too little memory. Do the part about extra memory in step 3 |
| The browser can't connect, or warns about the certificate | Check that the name leads to the server, and that ports 80 and 443 are open. Caddy's log says why it got no certificate. It tries again by itself |
| The page says "502" or stays empty | The relay is still starting. Wait a minute, then look at its log |
| "Too many tries" | Ten wrong passphrases in 15 minutes lock you out. Wait 15 minutes |
| "This link no longer works" | A link to connect frames works once, for 15 minutes. Start again at `/owner` |
| The relay can't write to `/data` | On a service, the volume must belong to user 1000 |
| "Connected, but no frames found" | In the SwitchBot app, turn on Cloud Service for each frame |
| Anything else | Open your relay's `/owner` page, type your passphrase and press **Check my relay**. It says what is wrong, and what to do |

Still stuck? [Ask for help](../README.md#getting-help).

Next: [settings](../README.md#run-it-with-docker), [REST](../README.md#rest) and
[keeping it safe](../README.md#keeping-it-safe).

## Remove it

Your frames keep their last picture, and still work with their maker's app. Deleting can't be undone, but you can
always set up a new relay.

1. **Delete the relay** and all that it kept. On a plain server, run this in the folder `image-frame`:

   ```sh
   sudo docker compose down --volumes --rmi all
   ```

   At Fly.io, run `fly apps destroy <your app>`.
2. **Delete the server** at the company, if nothing else runs on it, and the static IP too. Both can still cost money
   while they are stopped or unused. Delete its backups as well, because they can open your account at the frames' maker.
3. **Delete the A record** for the relay's name. Otherwise it leads to whoever gets the server's address next.
4. **Remove it from your AI apps**, and delete the API key from your own programs.
   [The Docker guide](docker.md#remove-it) says where that is in Claude.
5. **Look at [what stays at your frames' maker](../README.md#what-stays-at-your-frames-maker).**
