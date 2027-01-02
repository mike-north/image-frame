# Image Frame Relay

Gets finished pictures onto digital picture frames, gently.

You run your own copy, on [your own Cloudflare account](#set-it-up), on
[your own computer](#on-your-own-computer), or [with Docker](#run-it-with-docker). It holds the credentials for your frames, and
gives your AI apps (over MCP) and your programs (over REST) one safe way to send a picture:

- **It reaches frames and nothing else.** The same credentials may also open your front door. The
  relay can only reach frames. It passes on nothing for any other device, and nothing that deletes or resets.
- **It is gentle.** E-paper needs rest between pictures, and makers limit how often they may be
  called. The relay keeps those limits for each frame and overall, whoever is asking.
- **It delivers, and that's all.** A picture is never resized, cropped, recoloured or compressed. It
  is kept only until it has been delivered, and a link is passed on without being opened
  (except [for a TV](#samsung-the-frame)).

It works with SwitchBot AI Art Frames today. Support for Samsung's The Frame is new and
[hasn't been tried on a real TV](#samsung-the-frame). Other makers can be added as adapters.

> **Status:** early. On Cloudflare's free plan it has sent a picture to a real frame. On your own computer
> and with Docker it was tested with made-up frames only.

[SPEC.md](SPEC.md) says exactly what it does and never does.

## Set it up

Each way has a guide that goes from nothing to your first picture. Each can also be tried with made-up frames.

| Where it runs | Choose it if | You need |
| --- | --- | --- |
| **[Cloudflare](guides/cloudflare.md)** | You want your frames in AI apps on the web or your phone. It is always on, and there is no computer to look after | Free Cloudflare and GitHub accounts |
| **[Your own computer](guides/own-computer.md)** | You use an AI app on that computer, such as Claude Desktop or Claude Code. It is the quickest to set up | Node 22.19 or later |
| **[Docker](guides/docker.md)** | You have a home server, and want nothing on Cloudflare. For AI apps on the web it also needs an https address | A computer that is always on, with Docker |
| **[A small cloud server](guides/cloud-server.md)** | You want your frames in AI apps on the web or your phone, but neither Cloudflare nor a computer at home that is always on | A few dollars a month. For a plain server, a domain name too |

On Cloudflare and with Docker, your own programs can use [REST](#rest) too. A [Samsung TV](#samsung-the-frame) works
only from your own computer or with Docker at home. To move to another place later, turn the old relay off first, then set up
the new one and connect your frames again. [Remove the old one](#removing-it) once the
new one works. In your AI apps, remove only the entry with the old address or command.

**Something doesn't work?** Open `https://<your relay>/owner` and choose "Check my relay". On your own computer,
run `npx -y image-frame@0.4.0 --check` in a terminal (on Windows, in Command Prompt). It says what is wrong and what to
do about it. It asks your frames nothing, and shows no keys. Versions before 0.4.0 don't have it.
If that doesn't help, [ask or report it](#getting-help).

<details>
<summary>Deploying to Cloudflare from the command line instead</summary>

```sh
pnpm install
pnpm exec wrangler login
pnpm run deploy
pnpm exec wrangler secret put OWNER_PASSPHRASE
```

</details>

## On your own computer

From version 0.4.0 on, the relay also runs on your computer, for the AI apps there. It needs no account and
no passphrase. It has the same tools and limits as on Cloudflare, but no REST API. **[The guide](guides/own-computer.md)
has the steps.** AI apps on the web or your phone can't reach it. For those, use Cloudflare or Docker.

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

The guide says [what a backup is good for, and how to bring it back](guides/own-computer.md#back-it-up-and-bring-it-back).

| Setting | What it does |
| --- | --- |
| `IMAGE_FRAME_FOLDER` | Another folder, as a full path. It must be on this computer's own disk. Choose one that only you can read, above all on Windows, where the relay can't see to that. Don't use one that a relay in Docker uses |
| `DEMO_FRAMES` | `true` uses made-up frames, and keeps them apart from your real ones |
| `VERSION_CHECK` | `off` never looks up versions. See below |

They are environment variables. In Claude Desktop's file, they go in `"env": { }` beside `"args"`. Write a Windows
folder with forward slashes there, such as `"C:/Users/you/frames"`, because a single backslash breaks the file. In
Claude Code, put `--env NAME=value` right after `image-frame`, before the `--`.

### Upgrade on your own computer

Change the number in the settings of every AI app that uses the relay, and restart those apps. Your frames and
waiting pictures stay.

To know about newer and [stopped](#upgrading) versions, the relay reads a small public file on the install
page, when it starts and then once an hour at most. That shows the page your home's internet address and the
time, and nothing about you, your frames or your version. With `VERSION_CHECK` set to `off` it never asks, but
then a version that turns out to be dangerous can't be stopped on your computer.

## Run it with Docker

From version 0.4.0 on, the relay also runs on a computer of your own that is always on, with nothing on
Cloudflare. It has the same tools, REST API and limits. **[The guide](guides/docker.md) has the steps,** also
for letting AI apps on the web reach it.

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

The guide says [what a backup is good for, and how to bring it back](guides/docker.md#back-it-up-and-bring-it-back).

### Upgrade with Docker

The health check says when a newer version is out, and the owner page says what to do. Change the
version in `compose.yaml` to it, then run `docker compose up --detach --build`. Your frames, apps and waiting pictures stay.
The relay can't be reached for some seconds meanwhile. If the new version gives you trouble, go back to the one before
in the same way, unless that one was stopped.

To know this, the relay reads the same small file as on Cloudflare, once an hour at most (see
[Upgrading](#upgrading)). That shows the install page your home's internet address, and nothing about you,
your frames or your version. `VERSION_CHECK=off` turns it off. A version that was already stopped stays
stopped until you upgrade.

## What an app can do

| Tool | What it does |
| --- | --- |
| `list_frames` | Rooms, sizes, battery, firmware, when each frame last changed, when it can take a new picture, and the calls left today |
| `send_picture` | Queues a picture and returns a task at once |
| `wait_for_task` | Answers when a task is finished, or after up to 50 seconds |
| `cancel_task` | Cancels a picture that hasn't been sent |
| `get_current_picture` | A temporary link to what the maker believes is showing. It is the maker's own, and may contain its id for the frame |
| `send_command` | Rarely needed. Sends a frame another command of its maker's, such as `next` |
| `describe_frame` | Notes a frame's room and picture size, which SwitchBot doesn't report |
| `create_setup_link` | A link for connecting the frames, or replacing the credentials |

### How a task goes

`waiting` → `sending` → `sent` → `probably_showing`

It can also end as `failed`, `cancelled`, `replaced` (a newer picture for the frame came first) or
`unconfirmed` (the maker never reported it as showing, even after a second try).

There is no plain "showing", because nobody can know: the maker's report is about its own records.
A frame whose battery dies while it draws still counts as changed.

### Names for a picture

- **`reference`** is yours. Put in whatever you call the picture. It comes back with the task, and
  in the frame's `last_sent`.
- **`etag`** is the relay's: the SHA-256 of what you gave, exactly as you gave it. That is the text of
  the link, or the text of the base64. Nothing is opened, decoded or tidied first.

Each frame has a `last_sent` receipt with both. It says what you handed over last, and makes no claim
about the picture itself: a link can lead to another file tomorrow, and the same file has another
etag when it is given in another way. The relay never skips a send because of a match. What a match
means is up to you.

### Good to know

- **A link must work until the picture is sent.** The frames' maker opens it, not the relay, and only
  once the frame has rested. Every task says when that is, in `sends_at`.
- **Picture sizes aren't checked.** Describe a frame's size once, and senders can read it from there.
- **`needs_update`** compares a frame's firmware with your other frames of the same model, because
  SwitchBot doesn't say which version is the newest. With a single frame it is `null`.
- **First-generation frames haven't been tried.** SwitchBot's documentation lists no online state for its first
  AI Art Frame, so `online` is `null` there, and the relay sends without knowing. It was tested only with a
  made-up one.
- **SwitchBot limits:** at most 750 KB for a picture sent as base64, 6 minutes of rest between
  pictures, and 1,000 of SwitchBot's 10,000 calls a day.

## Frames of several makers

One relay can hold frames of more than one maker. Make a setup link for each maker, and fill in its form.
They are all in one list. Each maker keeps its own limits. One that doesn't answer doesn't
hold up the others.
In REST, a frame's `maker` is the same as `backend` in `limits`. Elsewhere, its `model` tells them apart.

Filling in a maker's form again replaces what the relay has for that maker, and leaves the others alone.

## Samsung The Frame

> **Not tested on a real TV yet.** It was built from what others found out about these TVs, and tested
> with a made-up one. Samsung doesn't document how a TV takes pictures, and can change it at any time.

A TV takes pictures only over the home network, so this works only in a relay that runs at home, not on
Cloudflare. It is made for Frame TVs from 2021 or later.

To connect one, turn the TV on, open a setup link, and enter the TV's IP address. The TV then asks
whether to allow Image Frame Relay. Choose Allow with its remote. Reserve the address for the TV in your
router, so that it stays the same.

If it doesn't work:

- **The TV doesn't ask.** Put the relay on the same network as the TV, not on a guest network or another part
  of it. If you once chose Deny, look for Image Frame Relay in the TV's Device Connection Manager, which is in its
  settings, and remove it from the list of devices.
- **The TV doesn't let the relay in any more.** It can forget the relay after a long time without power. Open a
  new setup link, and choose Allow again.
- **The TV can't be reached although it is on.** It may have a new address. Open a new setup link and enter that.
- **Art Mode doesn't answer.** Unplug the TV for a minute.
- **A picture shows as a grey area.** That was reported for some JPEG files. Try a baseline JPEG, not a
  progressive one.

Good to know:

- **It never interrupts.** A picture waits while the TV is off or someone is watching. After an hour its
  task fails, as it does for any frame that is offline.
- **Pictures stay on the TV,** under My Photos, because the relay never deletes. Delete old ones there now
  and then.
- **A link is opened by the relay,** because a TV can't. It downloads the picture when it is sent, and
  passes the file on unchanged. The link must start with https, name no port, and lead to a public
  IPv4 address on the internet. Redirects are followed at most three times, and a file may have up to 20 MB.
- **No mat is put around a picture.** To ask for one, put the TV's own name for it in `maker_fields`, such
  as `{ "matte_id": "shadowbox_polar" }`.
- **A slideshow on the TV** replaces the picture when its time comes. Turn it off to keep a picture.
- **The TV's permission isn't limited to art:** what it gives the relay would also work as a remote
  control. The relay keeps it sealed, and asks the TV only about art.

## REST

Make a key for each app at `https://<your relay>/owner`, and send it as `Authorization: Bearer <key>`. A key can be
limited to looking at frames and sending pictures, and you can withdraw one without the others. All
addresses start with `/api/v1`. [openapi.json](openapi.json) describes every request and answer, for people and for
tools that write clients.

`https://<your relay>/health` needs no key. It answers 200 when the relay is ready, and 503 when it isn't.

| Request | What it does |
| --- | --- |
| `GET /frames`, `GET /frames/{id}` | Frames |
| `PATCH /frames/{id}` | Notes `room`, `width` and `height` |
| `GET /frames/{id}/current-picture` | A temporary link to the current picture |
| `POST /frames/{id}/pictures` | Queues a picture. Answers 202 with a task |
| `POST /frames/{id}/commands` | Sends another command of the maker's, such as `{ "command": "next" }` |
| `GET /tasks/{id}?wait=50` | A task, at once or when it is finished |
| `DELETE /tasks/{id}` | Cancels a task |
| `POST /setup-links` | A setup link |

A picture is JSON with `image_url` or `image_base64`, and if you like a `reference`, a `request_id`, and a
`send_before`, such as `2027-01-01T18:00:00Z`, from when it isn't sent any more:

```sh
curl "https://<your relay>/api/v1/frames/hall/pictures" -H "Authorization: Bearer $RELAY_KEY" \
  -d '{ "image_url": "https://example.com/finished.png", "reference": "my-picture" }'
```

SwitchBot may offer more one day than a picture. Whatever you put in `maker_fields` goes into its request
untouched, and whatever it reports about a frame beyond what the relay knows is in the frame's own
`maker_fields`. A command that SwitchBot adds for its frames works at once too. None of this needs a new
version of the relay. Only commands that delete or reset are refused, because that can't be undone.

Repeating a call with the same `request_id` never sends twice. Errors have a `code`, a `message` and
a `next_step`.

## Reminders to charge a frame

The relay reports each frame's battery and whether it is online. It sends no messages itself, so let an app
that you already use remind you.

- **They are the maker's words,** as of `checked_at`. SwitchBot doesn't say how old its own figures are.
- **The picture proves nothing.** E-paper keeps its picture without power, so a frame with an empty battery
  can look fine.
- **Offline isn't always a fault.** A TV counts as offline whenever it is off or someone is watching. An
  e-paper frame that stays offline for a day may have an empty battery, or a problem with the Wi-Fi.

**An AI app that can run tasks on a schedule** and use your relay can check once a week. Give it a task such
as:

> List my picture frames. If a battery is below 20%, or a frame that isn't a TV is offline, tell me which
> one, and when it was last checked. Otherwise don't write to me.

Some apps ask before they use a connector, so allow `list_frames` for this task, and try it once. A relay
that runs with npx is only there while the app is open.

**[Home Assistant](https://www.home-assistant.io/integrations/rest/)** can ask the REST API. Put
`relay_key: "Bearer <key>"` in its `secrets.yaml`, and this in `configuration.yaml`, with your relay's
address and your frame's id in place of `hall`. Then restart Home Assistant.

```yaml
rest:
  - resource: https://<your relay>/api/v1/frames/hall
    headers:
      Authorization: !secret relay_key
    # Every 6 hours. Without this line it asks every 30 seconds.
    scan_interval: 21600
    sensor:
      - name: Hall frame battery
        value_template: "{{ value_json.battery }}"
        availability: "{{ value_json is defined and value_json.battery is number }}"
        device_class: battery
        unit_of_measurement: "%"
    binary_sensor:
      - name: Hall frame online
        value_template: "{{ value_json.online }}"
        availability: "{{ value_json is defined and value_json.online is boolean }}"
        device_class: connectivity

# The extra name keeps this apart from automations that you already have.
automation hall_frame:
  - alias: Charge the hall frame
    triggers:
      - trigger: time
        at: "10:00:00"
    conditions:
      # At most one reminder a week.
      - "{{ not this.attributes.last_triggered or now() - this.attributes.last_triggered > timedelta(days=6, hours=12) }}"
      - condition: or
        conditions:
          - condition: numeric_state
            entity_id: sensor.hall_frame_battery
            below: 20
          - condition: state
            entity_id: binary_sensor.hall_frame_online
            state: "off"
            for: "24:00:00"
    actions:
      - action: notify.notify
        data:
          message: >-
            Have a look at the hall frame. It may need charging. Last reported battery:
            {{ states('sensor.hall_frame_battery') }}, online: {{ states('binary_sensor.hall_frame_online') }}.
```

If you already have a `rest:` block, add the part from `- resource` on to that one. Where `online` is `null`,
only the battery can lead to a reminder.

A program of your own can also use three fields that REST adds to a frame: `offline_since`,
`checks_failing_since` (the relay can't get its state from the maker) and `offline_is_normal` (true for a TV).

Don't ask much more often than every 6 hours. Each time may cost a call to the maker for each frame, and a
program that asks every 30 seconds can use up the day's calls for checking frames.

## Upgrading

The relay never changes itself. When a newer version is out that wasn't stopped, its owner page has an
**Upgrade** button. It opens the install page, which replaces only the code: your frames, apps and passphrase stay as they are.

Any app can tell you too. `GET /health` needs no sign-in, and answers with the version, the newest one and,
if yours is older, where to upgrade. That address is left out while the newest version is itself stopped:

```json
{ "status": "ok", "version": "0.3.0", "latest_version": "0.4.0", "upgrade_url": "https://onboarding.image-frame.com" }
```

To know this, the relay reads a small public file on the install page once an hour at most. It sends nothing
about you or your frames, but Cloudflare adds the domain of your relay to every request a Worker makes. The
install page doesn't store it.

That file can also stop a version. If a version turns out to be dangerous, it makes no more calls to your
frames' maker, and the health check, your apps and the owner page say so. Nothing is deleted, and after the
upgrade it carries on. If the file can't be reached, your relay keeps working.

## Getting help

[Open an issue](https://github.com/mike-north/image-frame/issues/new/choose), and choose whether something doesn't work,
your frame isn't supported, or you have a question. You need a free GitHub account. This is a small project, so an
answer can take a while.

**Add a report from your relay.** Newer versions have it at the end of "Check my relay", and of what `--check` shows.
It says which version you have, where it runs, which frames, and what failed lately. It has no names, keys, ids or addresses
in it.

**Everyone can read an issue.** Never put in a passphrase, a key or token, a setup link, your relay's address, a
link to a picture, a device id, or the names of people, rooms and frames. So copy only the report: the rest of "Check
my relay" has names in it.
[If something private got out](SECURITY.md#if-something-private-got-out), replace it.

Found a security problem? Please [report it in private](SECURITY.md) instead.

## Removing it

Each guide ends with the steps to remove the relay:
[on Cloudflare](guides/cloudflare.md#remove-it), [on your own computer](guides/own-computer.md#remove-it),
[with Docker](guides/docker.md#remove-it) and [on a cloud server](guides/cloud-server.md#remove-it). This is what each way leaves behind until you do them:

| | On Cloudflare | On your own computer | With Docker |
| --- | --- | --- | --- |
| The relay and all that it keeps | A Worker with its storage | [One folder](#on-your-own-computer), and on a Mac a key in the keychain | A container, its volume and its network |
| Signed-in apps | A KV namespace, which stays when you delete the Worker | None | In the volume |
| The passphrase | In the Worker's settings | None | `passphrase.txt` |
| The program | In the Worker. If you used the deploy button, also a private copy on GitHub, Cloudflare's access to GitHub, and a token for building | In npm's cache | An image, and what Docker downloaded to build it |
| In your AI app | A connector | A part of its settings, and its logs | A connector |

### What stays at your frames' maker

The maker isn't told that the relay is gone. If you moved to a new relay, leave all of this as it is, because the new
one uses it.

- **SwitchBot:** the token and the secret key still work. If someone else may have them, replace them in the SwitchBot
  app, where you found them. Other programs that use them then need the new ones.
- **Samsung:** the TV still allows Image Frame Relay. In the TV's settings, look for **External Device Manager**, then
  **Device List**, and delete it there. The name of the menu differs between years. The pictures stay under My
  Photos until you delete them on the TV.

## Keeping it safe

- Anyone with your passphrase can use your frames. Ten wrong tries in 15 minutes lock out the address
  they came from. For a passphrase you made up yourself, there are limits for the whole day too.
- If something leaks, change `OWNER_PASSPHRASE` first if it may be known. Then "Sign everything out" on the owner
  page cancels every app's access and every API key.
- Your browser seals your maker's credentials before it sends them, with a public key that only your
  relay has the private half of. They are stored sealed, and opened only to sign a request to the
  maker. No tool, page or log shows them.
- The private key is in the same storage on Cloudflare, which Cloudflare encrypts. So sealing doesn't
  protect against someone who can sign in to your Cloudflare account: they can change the relay's code
  and get at the credentials.
