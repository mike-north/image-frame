# Working on this repo

Needs Node 22.19 or later and pnpm 10.

```sh
pnpm install
pnpm check     # lint, typecheck, test, build: the same steps as CI
pnpm format    # fix formatting
```

## Try it with made-up frames

```sh
printf 'OWNER_PASSPHRASE="something long you make up"\nDEMO_FRAMES="true"\n' > .dev.vars
pnpm dev
```

Open http://localhost:8787/owner and choose "Connect my frames". The token is `fake-token` and the
secret `fake-secret`. The made-up frames start again whenever the relay restarts.

## How it fits together

- `src/index.ts` is the Worker in front. It checks who asks, serves the pages, and passes everything
  else on.
- `src/relay.ts` is one Durable Object with the credentials, the queue and the limits. It does the
  real work, because a Worker on Cloudflare's free plan gets only 10 ms of processor time a request.
- `src/queue.ts` decides what to do for each frame, and when. `#plan` is the heart of it: the relay
  sets an alarm for the earliest plan and sleeps until then.
- `src/seal.ts` seals the credentials: the script for the browser, and the code that opens them. A
  connection gets a function that opens them for one call, never the credentials themselves. After a
  change to the script, try the setup page in a real browser, because the tests don't run it.
- `src/calls.ts` counts every call to a maker. Nothing else may hold a connection.
- `src/mcp.ts` and `src/api.ts` are two ways to the same actions.
- `src/look.ts` is the look of every page, the install page's too. Pages load nothing, so the picture is
  drawn there and the fonts are the device's own.

The app stays a single package, because Cloudflare's deploy button doesn't fully support monorepos.

## The install page

`installer/` is a second, small Worker for people who don't want a GitHub account. The visitor signs in
with Cloudflare, and it uploads a released `relay.js` to their account. It keeps nothing, and it must
never ask for the credentials of the frames: those are typed on the visitor's own relay.

- It repeats the bindings, flags and migrations of the relay's `wrangler.jsonc` in
  `installer/src/install.ts`. Change both together.
- The page installs only the release in `installer/wrangler.jsonc`, and only if its fingerprint matches,
  so update both values there after a release. Relays read the version from there too
  (`/latest.json`). Raise `OLDEST_GOOD` only when older versions have a problem that their owners should
  know about, because AI apps then tell them.
- Deploy it with `pnpm exec wrangler deploy -c installer/wrangler.jsonc`.

### Stopping a version

If a released version is dangerous, add it to `STOPPED` in `installer/wrangler.jsonc` and deploy the install
page. Relays of that version make no more calls to a maker within the hour. If credentials may have leaked,
add it to `LEAKED` too, and the message asks for new ones. This stops the frames of everyone who has that
version, so only the maintainer decides it. Release a fixed version first if that can be done quickly.

It can't stop a relay whose code someone has changed, and it says nothing about who is affected.

## The home page

`home/` is the page at image-frame.com: plain files and no code of ours on the server. The paintings are
in the public domain, and the fonts (Young Serif and Instrument Sans) are under the SIL Open Font License.
Until anyone can finish the install, its buttons say "Opening soon". Deploy it with
`pnpm exec wrangler deploy -c home/wrangler.jsonc`.

## Releases

[Changesets](https://github.com/changesets/changesets) keeps the version and the changelog.

- A change that users of the relay notice comes with a changeset: run `pnpm changeset`.
- To release, run `pnpm changeset version` and merge the result. The Release workflow then makes the
  tag and the GitHub release, with the built `relay.js`.

## Adding a maker

Write an adapter that is a `Backend` (`src/backends/backend.ts`) and add it to
`src/backends/index.ts`. In `reach`, list the exact calls it makes. `src/fence.ts` stops all others. The setup page builds its form from the adapter's `fields`. For
a device that does more than display art, let `refusal` and `reach` pass only a list of art commands.

## The spec

[SPEC.md](SPEC.md) lists what the relay does and never does. Put a line's number in the name of the test
that proves it. The tools are frozen in `test/tools.json`: apps keep a copy of them until a person
refreshes it by hand, so don't change that file to make a test pass.

## Conventions

- Tests never call a real maker. Use `FakeSwitchBot`, which behaves the way the real one was seen to.
- MCP code uses version 2 of the SDK (`@modelcontextprotocol/server`).
- Work on a branch, and keep `pnpm check` passing.
- Never commit keys, device ids, real frame or room names, or private links. Use made-up examples.
- Preparing pictures is out of scope. The relay delivers finished files.
