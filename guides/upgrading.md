# Upgrading

The relay never changes itself. Your frames, apps and waiting pictures stay when you upgrade.

## On Cloudflare

When a newer version is out that wasn't stopped, the owner page at `https://<your relay>/owner` has an **Upgrade**
button. It opens the install page, which replaces only the code. Your passphrase stays too.

## On your own computer

Change the number in the settings of every AI app that uses the relay, and restart those apps.

## With Docker

The health check says when a newer version is out, and the owner page says what to do. Change the version in
`compose.yaml` to it, then run `docker compose up --detach --build`. The relay can't be reached for some seconds
meanwhile. If the new version gives you trouble, go back to the one before in the same way, unless that one was stopped.

## Let an app tell you

On Cloudflare and with Docker, `GET /health` needs no sign-in. It answers with the version, the newest one and, if yours
is older, where to upgrade. That address is left out while the newest version is itself stopped:

```json
{ "status": "ok", "version": "0.3.0", "latest_version": "0.4.0", "upgrade_url": "https://onboarding.image-frame.com" }
```

## Stopped versions

If a version turns out to be dangerous, it can be stopped. It then makes no more calls to your frames' maker, and your
apps say so. So do the health check and the owner page, or `--check` on your own computer. Nothing is deleted, and after
the upgrade it carries on.

## Looking up versions

To know about newer and stopped versions, the relay reads a small public file on the install page, usually once an
hour at most. After a failure it tries again sooner. If the file can't be reached, your relay keeps working. The relay
sends nothing about you, your frames or your version, but the request itself shows a little:

- **On Cloudflare,** Cloudflare adds the domain of your relay to every request a Worker makes. The install page doesn't
  store it.
- **On your own computer and with Docker,** the install page sees the internet address that the relay has, such as your
  home's, and the time.

On your own computer and with Docker, the [setting](settings.md) `VERSION_CHECK=off` turns this off. Then you aren't told
about new versions, and a version that turns out to be dangerous can't be stopped on your relay. One that was already
stopped stays stopped until you upgrade. Turn it off where your network blocks the look-up too, because requests could
otherwise wait for it for up to 3 seconds.
