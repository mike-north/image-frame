# Image Frame Relay

Gets finished pictures onto digital picture frames, gently.

You run your own copy, on your own Cloudflare account, on your own computer, or with Docker. It holds the credentials
for your frames, and gives your AI apps (over MCP) and your programs (over REST) one safe way to send a picture:

- **It reaches frames and nothing else.** The same credentials may also open your front door. The
  relay can only reach frames. It passes on nothing for any other device, and nothing that deletes or resets.
- **It is gentle.** E-paper needs rest between pictures, and makers limit how often they may be
  called. The relay keeps those limits for each frame and overall, whoever is asking.
- **It delivers, and that's all.** A picture is never resized, cropped, recoloured or compressed. It
  is kept only until it has been delivered, and a link is passed on without being opened
  (except [for a TV](guides/samsung.md)).

It works with SwitchBot AI Art Frames today. Support for Samsung's The Frame is new and
[hasn't been tried on a real TV](guides/samsung.md). Other makers can be added as adapters.

> **Status:** early. On Cloudflare's free plan it has sent a picture to a real frame. On your own computer
> and with Docker it was tested with made-up frames only.

## Set it up

Each way has a guide that goes from nothing to your first picture. No frame yet? Each can be tried with made-up ones.

| Where it runs | Choose it if | You need |
| --- | --- | --- |
| **[Cloudflare](guides/cloudflare.md)** | You want your frames in AI apps on the web or your phone. It is always on, and there is no computer to look after | Free Cloudflare and GitHub accounts |
| **[Your own computer](guides/own-computer.md)** | You use an AI app on that computer, such as Claude Desktop or Claude Code. The app starts the relay, so it runs only while the app is open. It is the quickest to set up | Node 22.19 or later |
| **[Docker](guides/docker.md)** | You have a home server, and want nothing on Cloudflare. For AI apps on the web it also needs an https address | A computer that is always on, with Docker |
| **[A small cloud server](guides/cloud-server.md)** | You want your frames in AI apps on the web or your phone, but neither Cloudflare nor a computer at home that is always on | A few dollars a month. For a plain server, a domain name too |

Cloudflare, your own computer and Docker at home cost nothing. A [Samsung TV](guides/samsung.md) works only from your
own computer or with Docker at home. Programs of your own can't use a relay that an AI app starts on your computer. They
can use all the others.

**Something doesn't work?** Your relay often knows why. Each guide has a table of what to do, and how to ask the relay.
That asks your frames nothing, and shows no keys. Versions before 0.4.0 can't do it yet. If it doesn't help,
[ask us](#getting-help).

**Moving to another place later?** Turn the old relay off first, then set up the new one and connect your frames again.
[Remove the old one](guides/removing.md) once the new one works. In your AI apps, remove only the entry with the old
address or command.

## Find what you need

| You want to | Read |
| --- | --- |
| <a name="what-an-app-can-do"></a><a name="how-a-task-goes"></a><a name="names-for-a-picture"></a><a name="good-to-know"></a>Know what an app can do, and what its answers mean | [What an app can do](guides/what-apps-can-do.md) |
| <a name="rest"></a>Send pictures from your own program | [REST](guides/rest.md) |
| <a name="samsung-the-frame"></a>Use a Samsung TV | [Samsung The Frame](guides/samsung.md) |
| <a name="frames-of-several-makers"></a>Use frames of more than one maker | [Frames of several makers](guides/what-apps-can-do.md#frames-of-several-makers) |
| <a name="reminders-to-charge-a-frame"></a>Be reminded to charge a frame | [Reminders](guides/reminders.md) |
| <a name="on-your-own-computer"></a><a name="upgrade-on-your-own-computer"></a>On your own computer: change a setting, know what is kept, or upgrade | [Settings](guides/settings.md#on-your-own-computer), [upgrading](guides/upgrading.md#on-your-own-computer) |
| <a name="run-it-with-docker"></a><a name="upgrade-with-docker"></a>With Docker: change a setting, know what is kept, or upgrade | [Settings](guides/settings.md#with-docker), [upgrading](guides/upgrading.md#with-docker) |
| <a name="upgrading"></a>Change to a newer version, or know what a stopped version is | [Upgrading](guides/upgrading.md) |
| <a name="keeping-it-safe"></a>Know how your passphrase and credentials are protected | [Keeping it safe](guides/safety.md) |
| <a name="removing-it"></a>Remove the relay | [Removing it](guides/removing.md) |
| <a name="what-stays-at-your-frames-maker"></a>Know what stays at your frames' maker after that | [What stays](guides/removing.md#what-stays-at-your-frames-maker) |
| Know what the relay promises never to do | [SPEC.md](SPEC.md) |
| Change the code, or add a maker | [CONTRIBUTING.md](CONTRIBUTING.md) and [ADAPTERS.md](ADAPTERS.md) |

## Getting help

[Open an issue](https://github.com/mike-north/image-frame/issues/new/choose), and choose whether something doesn't work,
your frame isn't supported, or you have a question. You need a free GitHub account. This is a small project, so an
answer can take a while.

**Everyone can read an issue.** Never put in a passphrase, a key or token, a setup link, your relay's address, a
link to a picture, a device id, or the names of people, rooms and frames. What "Check my relay" and `--check` show has
names in it, and the folder there often has yours, so take them out first.
[If something private got out](SECURITY.md#if-something-private-got-out), replace it.

Found a security problem? Please [report it in private](SECURITY.md) instead.
