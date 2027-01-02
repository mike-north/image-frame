# Samsung The Frame

> **Not tested on a real TV yet.** It was built from what others found out about these TVs, and tested
> with a made-up one. Samsung doesn't document how a TV takes pictures, and can change it at any time.

A TV takes pictures only over the home network, so this works only in a relay that runs at home, not on
Cloudflare. It is made for Frame TVs from 2021 or later.

## Connect it

Turn the TV on, open a setup link, and enter the TV's IP address. The TV then asks
whether to allow Image Frame Relay. Choose Allow with its remote. Reserve the address for the TV in your
router, so that it stays the same.

## If it doesn't work

- **The TV doesn't ask.** Put the relay on the same network as the TV, not on a guest network or another part
  of it. If you once chose Deny, look for Image Frame Relay in the TV's Device Connection Manager, which is in its
  settings, and remove it from the list of devices.
- **The TV doesn't let the relay in any more.** It can forget the relay after a long time without power. Open a
  new setup link, and choose Allow again.
- **The TV can't be reached although it is on.** It may have a new address. Open a new setup link and enter that.
- **Art Mode doesn't answer.** Unplug the TV for a minute.
- **A picture shows as a grey area.** That was reported for some JPEG files. Try a baseline JPEG, not a
  progressive one.

## Good to know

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
