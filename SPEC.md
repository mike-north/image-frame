# What the relay does, and never does

The relay has one job: it holds the credentials for your picture frames, and passes finished pictures on
to the frames' maker, gently. It is meant to be finished, not to grow.

The promise behind all of it: once an app can send pictures to your frames, you never have to connect or
install it again because of the relay.

Each line below has at least one test with its number in the name. `test/spec.test.ts` fails when a line
has none.

## What it can reach

Many makers give out one key for everything: lamps, cameras and door locks too. So it is the relay that
has to keep that key to art. It reaches only devices that display art, and only to display art on them.

- **S1.** Every call that goes out is checked last of all: it must be one of the few kinds that its adapter
  lists, and if it names a device, that device must be one that displays art. All else is stopped, whoever
  asks. A device that does nothing but display art may get any command. One that does more, as a TV does,
  may get only a list. To a TV, which the relay speaks to directly at home, go only a few questions about
  its art and the picture itself.
- **S2.** It sees only devices that display art, whatever else the account holds. If such a device does
  more, as a TV does, the relay still offers only the art.
- **S3.** Only the owner gets in, or an app or program that the owner let in.
- **S20.** The owner can withdraw each API key alone. One that is limited to frames and pictures can't send
  another command, change what is noted about a frame or make a setup link. A version of the relay that
  doesn't know a key's limit refuses the key.

## What it protects

- **S4.** The maker's credentials are stored sealed, and opened only to sign a call to the maker. An adapter
  gets those of its own maker only.
- **S5.** A maker's device ids never leave the relay. The one exception is the maker's own temporary link to
  the current picture, which may contain one. It is passed on as it is, but only to an app that the owner let
  in and that asks for it. It is in no log, no error message and nothing else that the relay answers.
- **S6.** A frame rests between changes, whatever caused them. Nothing can skip that.
- **S19.** It passes on nothing that deletes or resets, because that can't be undone.
- **S7.** All calls to a maker together stay under a daily limit. Nothing can go around that.

## What it does with a picture

- **S8.** It passes on exactly what it was given, and never changes a file. It opens a link only when the
  frames' maker takes files alone, and then only an https link to a public address on the internet.
- **S9.** It forgets a picture once the picture's task is finished.
- **S10.** The same `request_id` never sends twice.
- **S11.** When an answer is lost, it looks at the frame before it sends again, and it sends at most twice.
- **S22.** A relay at home that finds its data put back from a copy, such as a backup, sends nothing that was
  waiting in it, and says so. It knows nothing of what was sent or called after the copy was made. It can't notice
  a copy made by a version before this promise, one that was written into the old file, a whole disk or snapshot
  that was put back, or any copy on a file system that doesn't say when a file was made.
- **S12.** It never claims that a picture is showing, only what the maker reports.

## What stays the same

- **S13.** The tools are frozen: their names, descriptions, inputs and answers. Some apps keep a copy of
  them until a person refreshes it by hand, so a change would look like a broken product.
- **S21.** The REST API under `/api/v1` doesn't break either. `openapi.json` describes it, and that only gets
  additions: nothing in it goes away or changes its meaning, and nothing new is ever required in a request.
- **S14.** A new field at the maker needs no new version of the relay. Whatever the maker reports about a
  frame is passed on in `maker_fields`, and whatever a sender puts in `maker_fields` goes into the
  maker's request, whether or not the relay knows it. The same goes for a new command. S1, S5, S6 and S19
  still hold.
- **S15.** An update keeps the relay's address, the apps that are signed in, the credentials and the queue.
- **S16.** An app stays signed in until the owner signs it out, however long it isn't used.
- **S17.** It never updates itself. Once an hour at most, or every five minutes after a failure, it looks
  up which version is the newest. At home, it tries again sooner before it calls a maker, and the owner
  can turn the look-up off. The health check and the owner's page say when it is behind, and AI apps are
  told only when its version has a known problem. Being behind never makes it unhealthy.
- **S18.** A version with a serious problem can be stopped. It then makes no more calls to a maker, says why,
  and loses nothing: after an upgrade it carries on. When the look-up fails, the relay just keeps working.
  Turning the look-up off doesn't undo a stop that the relay already knows about.

## Reasons to change it

- An adapter for another maker. It shows up as more frames in the same list, so the tools stay as they are.
  An adapter is always part of the relay, never something it fetches: a maker's credentials often can't be
  limited to frames, so the adapter is what keeps them to frames.
- A security fix.
- A maker or Cloudflare changes something that the relay depends on.

Anything else, such as choosing, preparing or scheduling pictures, belongs in the software that uses the
relay.
