# What an adapter must do

An adapter connects the relay to one maker's frames. It is a `Backend`, and `src/backends/backend.ts` has
the exact types. This page says how one must behave, so that the queue, the limits and the tools work the
same for every maker.

Each line below has a check with its number in `test/backend.checks.ts`. See [Testing one](#testing-one).
The numbers that start with S are in [SPEC.md](SPEC.md).

## How it reaches the maker

What the owner types on the setup page is hidden, unless a field of the adapter has `isVisible`. Set that
only for what isn't secret, such as an address, so that the owner can see a mistake.

- **A1.** Connecting does nothing yet. It makes no call and doesn't open the credentials. They are opened
  again for each call, and never kept.
- **A2.** It makes only the calls in its `reach`, and only with the `fetch` it is given. A call for one device
  has the device's id in its path, in a group called `device`, because that is where the relay checks that it
  is a frame (S1). If a maker wants the id elsewhere, teach `src/fence.ts` first. Where each frame has a key of
  its own, no call names a device. Then the adapter chooses the key by the id, and makes no call for an id that
  it has no key for.
- **A3.** Each action makes one call, and never tries again by itself. The relay counts actions to stay under
  the daily limit (S7), and the queue decides when to try again. If a maker needs more than one call, for
  example for a new token or to list frames that each have their own key, teach `src/calls.ts` first.
- **A4.** Every call has a `signal` that ends it, after a minute at most. Until it
  ends, its frame gets nothing else.

## What it answers

- **A5.** `listFrames` gives only devices that display art (S2). A frame that is off is still in the list, and
  its `device_id` never changes. If the list can't be read, or not all of it, it rejects, because a frame that
  isn't in the list loses the picture that waits for it. The `device_id` is stored as it is, so it never holds
  a credential. A fingerprint of one is fine.
  In a new adapter, the `model` names the maker, because frames of others can be in the same list. No check
  looks at that.
- **A6.** `status` says `online: true` if a picture that is sent now would be taken, and only then. A TV that
  someone is watching is not online. A frame that sleeps is, if its maker keeps the picture until it wakes.
  Null means that the maker doesn't say. The relay then sends, and `send` fails with the reason `offline` if the
  maker refuses.
- **A7.** Device ids and credentials are in nothing that it answers, and in no error message (S4, S5).
  `extraFields` takes ids out of an answer. Don't repeat a maker's own words, or only after `withoutSecrets`,
  which can't know the ids of other devices. The one exception is `image_url`, the maker's own link.
- **A8.** Whatever else the maker reports is in `extra`, also fields that nobody knows yet (S14).

## How it says that a picture is showing

- **A9.** `image_key` is the only sign. It names the picture that the maker reports, so never make it from what
  was sent. It stays the same for as long as the picture does, even if the maker's link to it changes. It may
  hold something private, because it never leaves the relay as it is. If the maker names a new picture before
  the frame shows it, give null until it does.
- **A10.** After a picture was sent, the key changes once the maker reports the new one, also if the same
  picture was sent before. The relay then calls the picture `probably_showing`.
- **A11.** While a frame is off, the key is either the one from before or null. Null means that the maker
  doesn't say. It never means that the picture changed. If it is still null `confirmMs` after a picture was sent,
  the task ends as `unconfirmed`, and a few later looks can still find the picture showing.

## Sending

- **A12.** `takes` says whether the maker takes links, files or both. `send` passes those on exactly as it got
  them, with `extra` beside them, untouched (S8, S14). Only the start of a `data:` link may be taken off a file.
  It rejects anything else as `permanent`, and never opens a link itself. Resolving means that the maker
  accepted the picture, no more.
- **A13.** `refusal` gives a reason for the command that sends pictures, because those go through the queue. It
  also gives one for everything that deletes or resets, and `reach` stops those too (S19). Where a device does
  more than display art, both let through only a list.

## When something fails

- **A14.** It rejects with a `BackendError` and nothing else, and gives a `reason` with the failure that
  belongs to it in `BACKEND_REASONS`. An answer that can't be read is a failure too.
- **A15.** `retry` and `permanent` both promise that the frame was not changed. `retry` is for something that
  passes, such as a frame that is off. If a picture or a command may have arrived, it is `unknown`. Then the
  relay looks at the frame before it sends again (S11).
- **A16.** The message is for people: whole sentences that say what is wrong. The relay adds its own after it.

## Limits and waits

- **A17.** The `traits` are numbers that were measured or that the maker states. They fit together:
  `suspiciouslyFastMs` is less than `drawMs`, which is at most `confirmMs`, which is less than 30 minutes, the
  longest that a change still counts as ours. Sending twice, with the looks in between, takes at most the 15
  calls that the relay keeps back for each frame. A frame that wakes too seldom for this doesn't fit yet, so
  teach `src/queue.ts` first. Only `offlineIsNormal` is not a number. It is true for a device that people
  switch off or use for other things, as a TV, so that apps don't warn its owner.

A maker that has no daily limit still gets one in `callsPerDay`, and a frame that needs no rest still gets a
short one in `restMs`. On Cloudflare, keep `maxFileBytes` under 1.4 MB, because its database holds at most
2 MB in one value.

## When a maker takes files alone

Apps mostly send links. Where `takes` has no `"url"`, the relay downloads the picture itself when it is sent,
and gives the adapter the file. That isn't part of an adapter, which still refuses links.

`src/download.ts` has the rules that are the same everywhere. How a link is opened belongs to the host, as
`openLink`, because each has to keep it away from private addresses in its own way. In Node,
`src/node/links.ts` checks the address that it connected to. On Cloudflare there is none yet, and links are
refused there. A Worker can't see that address, so the check would be Cloudflare's:
[its documentation](https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections)
says that `fetch` refuses private, loopback and link-local addresses. Nobody has tried that for this relay, so
test it on a deployed one, and have that download reviewed, before adding a maker there that takes files alone.

## When each frame has a key of its own

The relay can't do this well yet. It counts one call for a list that takes several, and its setup page replaces
all keys at once. If one key stops working, the whole list fails. And where a fingerprint of the key is the id,
a new key makes a new frame. Solve these in the relay before writing such an adapter.

## Frames that ask their owner

Some frames ask whether to let the relay in. An adapter for those has `pair`, which the relay calls only while
the owner fills in the setup page. Nothing else may make a frame ask, because another device could then take
its place.

## Testing one

Write a pretend maker that behaves as the real one was seen to, and describe it as a `PretendMaker`. Then run
the checks on it:

```ts
import { it } from "vitest";
import { backendChecks } from "./backend.checks.ts";

for (const { name, run } of backendChecks(() => pretendMaker())) it(name, run);
```

If the pretend maker shows a picture at once, without a wait, say so in `showsAtOnce`.

`test/backend.test.ts` does this for SwitchBot, and for a small made-up TV in `test/pretend-tv.ts`. The checks
never reach a real maker. They can't show that the pretend maker is right, so look at a real frame too.
