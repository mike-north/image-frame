# What an adapter must do

An adapter connects the relay to one maker's frames. It is a `Backend`, and `src/backends/backend.ts` has
the exact types. This page says how one must behave, so that the queue, the limits and the tools work the
same for every maker.

Each line below has a check with its number in `test/backend.checks.ts`. See [Testing one](#testing-one).
The numbers that start with S are in [SPEC.md](SPEC.md).

## How it reaches the maker

- **A1.** Connecting does nothing yet. It makes no call and doesn't open the credentials. They are opened
  again for each call, and never kept.
- **A2.** It makes only the calls in its `reach`, and only with the `fetch` it is given. A call for one device
  has the device's id in its path, in a group called `device`, because that is where the relay checks that it
  is a frame (S1). If a maker wants the id elsewhere, teach `src/fence.ts` first.
- **A3.** Each action makes one call, and never tries again by itself. The relay counts actions to stay under
  the daily limit (S7), and the queue decides when to try again. If a maker needs more than one call, for
  example for a new token, teach `src/calls.ts` first.
- **A4.** Every call has a `signal` that ends it, after a minute at most. One that hangs would hold up the
  other frames.

## What it answers

- **A5.** `listFrames` gives only devices that display art (S2). A frame that is off is still in the list, and
  its `device_id` never changes. If the list can't be read, it rejects. An empty list means that there are no
  frames, and then the relay drops the pictures that wait.
- **A6.** `status` says `online: true` only if the frame could take a picture now. A frame that can be reached
  but is busy, such as a TV that someone is watching, is not online.
- **A7.** Device ids and credentials are in nothing that it answers, and in no error message (S4, S5).
  `extraFields` takes ids out of an answer, and `withoutSecrets` takes both out of a maker's message.
- **A8.** Whatever else the maker reports is in `extra`, also fields that nobody knows yet (S14).

## How it says that a picture is showing

- **A9.** `image_key` is the only sign. It names the picture that the maker reports, so never make it from what
  was sent. It stays the same for as long as the picture does, even if the maker's link to it changes. It may
  hold something private, because it never leaves the relay as it is.
- **A10.** After a picture was sent, the key changes once the maker reports the new one, also if the same
  picture was sent before. The relay then calls the picture `probably_showing`.
- **A11.** While a frame is off, the key is either the one from before or null. Null means that the maker
  doesn't say. It never means that the picture changed.

## Sending

- **A12.** `send` passes on exactly the text it was given, with `extra` beside it, untouched (S8, S14). An
  adapter whose frames can't take a link rejects it as `permanent`, and says so. Resolving means that the maker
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
  calls that the relay keeps back for each frame.

A maker that has no daily limit still gets one in `callsPerDay`, and a frame that needs no rest still gets a
short one in `restMs`. On Cloudflare, keep `maxFileBytes` under 1.4 MB, because its database holds at most
2 MB in one value.

## Testing one

Write a pretend maker that behaves as the real one was seen to, and describe it as a `PretendMaker`. Then run
the checks on it:

```ts
import { it } from "vitest";
import { backendChecks } from "./backend.checks.ts";

for (const { name, run } of backendChecks(() => pretendMaker())) it(name, run);
```

`test/backend.test.ts` does this for SwitchBot, and for a small made-up TV in `test/pretend-tv.ts`. The checks
never reach a real maker. They can't show that the pretend maker is right, so look at a real frame too.
