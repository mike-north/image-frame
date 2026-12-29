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

- **S1.** It can find frames, read their status and send them a picture. It makes no other call to a maker,
  whoever asks. Every adapter lists the calls it may make, by whatever tells them apart at that maker, and
  the relay stops all others.
- **S2.** It sees only devices that display art, whatever else the account holds. If such a device does
  more, as a TV does, the relay still offers only the art.
- **S3.** Only the owner gets in, or an app or program that the owner let in.

## What it protects

- **S4.** The maker's credentials are stored sealed, and opened only to sign a call to the maker. An adapter
  gets those of its own maker only.
- **S5.** A maker's device ids never leave the relay.
- **S6.** A frame rests between pictures. Nothing can skip that.
- **S7.** All calls to a maker together stay under a daily limit. Nothing can go around that.

## What it does with a picture

- **S8.** It passes on exactly what it was given. It never opens a link and never changes a file.
- **S9.** It forgets a picture once the picture's task is finished.
- **S10.** The same `request_id` never sends twice.
- **S11.** When an answer is lost, it looks at the frame before it sends again, and it sends at most twice.
- **S12.** It never claims that a picture is showing, only what the maker reports.

## What stays the same

- **S13.** The tools are frozen: their names, descriptions, inputs and answers. Some apps keep a copy of
  them until a person refreshes it by hand, so a change would look like a broken product.
- **S14.** A new field at the maker needs no new version of the relay. Whatever the maker reports about a
  frame is passed on in `maker_fields`, and whatever a sender puts in `maker_fields` goes into the
  maker's request, whether or not the relay knows it. What stays fixed is the call: S1 and S5 still hold.
- **S15.** An update keeps the relay's address, the apps that are signed in, the credentials and the queue.
- **S16.** An app stays signed in until the owner signs it out, however long it isn't used.
- **S17.** It never updates itself. Once an hour at most, it looks up which version is the newest. The
  health check and the owner's page say when it is behind, and AI apps are told only when its version has a
  known problem. Being behind never makes it unhealthy.
- **S18.** A version with a serious problem can be stopped. It then makes no more calls to a maker, says why,
  and loses nothing: after an upgrade it carries on. When the look-up fails, the relay just keeps working.

## Reasons to change it

- An adapter for another maker. It shows up as more frames in the same list, so the tools stay as they are.
  An adapter is always part of the relay, never something it fetches: a maker's credentials often can't be
  limited to frames, so the adapter is what keeps them to frames.
- A security fix.
- A maker or Cloudflare changes something that the relay depends on.

Anything else, such as choosing, preparing or scheduling pictures, belongs in the software that uses the
relay.
