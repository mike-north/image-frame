# Working on this repo

Needs Node 22.19 or later and pnpm 10.

```sh
pnpm install
pnpm check     # version, lint, typecheck, test, build: the same steps as CI
pnpm format    # fix formatting
```

## Try it with made-up frames

```sh
printf 'OWNER_PASSPHRASE="something long you make up"\nDEMO_FRAMES="true"\n' > .dev.vars
pnpm dev
```

Open http://localhost:8787/owner and choose "Connect my frames". The token is `fake-token` and the
secret `fake-secret`. Nothing of the made-up frames is left
once `DEMO_FRAMES` is off.

## How it fits together

One code base runs on Cloudflare and in Node. Everything in `src/` is shared, except these:

- `src/index.ts` and `src/cloudflare.ts` are for Cloudflare: the Worker in front, and one Durable Object
  that runs the relay. The object does the real work, because a Worker on Cloudflare's free plan gets only
  10 ms of processor time a request.
- `src/node/` is for Node: a SQLite file that one process at a time can use, and a timer.
  `openRelay` in `src/node/open.ts` puts them together.
- `src/node/samsung/` talks to Samsung TVs at home. The adapter in `src/backends/samsung/` is like any
  other, but calls an address that exists nowhere, and `home.ts` answers it. `channel.ts` holds the only
  list of what a TV is ever asked. `TVS.md` lists how these TVs are known to behave and to fail, and who says so.
- `src/download.ts` with `src/node/links.ts` is the only code that opens a sender's link, so a change to
  either needs a review of its own.
- `src/node/docker.ts` is what the container runs, on `src/node/serve.ts`: Node's own web server, and a
  table in the same database in place of Cloudflare's KV. `pnpm test:docker` builds the image and tries it
  from outside. It needs Docker, so `pnpm check` leaves it out, and CI runs it.
- `src/node/npx.ts` is what `npx image-frame` runs: MCP over standard input and output, without REST or
  sign-in. Each AI app starts a process of its own. `src/node/member.ts` lets the first one run the relay and
  the others use it from there, over the socket of `src/node/share.ts`. `src/node/setup-page.ts` opens a port
  on this computer only while a setup link is open. `src/node/check.ts` is `--check`: the findings of
  "Check my relay" for a terminal. Standard output is for MCP only, and nothing secret may go
  to standard error, because AI apps keep that in their logs.
  `pnpm test:npm` installs the built package into an empty folder and uses it as an AI app does. `pnpm check`
  leaves it out, and CI runs it on Linux, Mac and Windows.

What they share:

- `src/host.ts` is all that the relay needs from where it runs: a database, a way to be woken, a way to
  the makers. Nothing shared may use anything else of Cloudflare's or Node's. `pnpm typecheck` checks it
  against the types of both, and the tests of the queue run on both.
- `src/relay.ts` is the relay, with the credentials, the queue and the limits.
- `src/queue.ts` decides what to do for each frame, and when. `#plan` is the heart of it: the relay
  sets an alarm for the earliest plan and sleeps until then.
- `src/seal.ts` seals the credentials: the script for the browser, and the code that opens them. A
  connection gets a function that opens them for one call, never the credentials themselves. After a
  change to the script, run `pnpm test:pages`, because `pnpm check` doesn't run the script.
- `src/calls.ts` counts every call to a maker. Nothing else may hold a connection.
- `src/front.ts` is all that the relay answers over the web: pages, sign-in, MCP and REST.
- `src/setup.ts` is the page behind a setup link.
- `src/checkup.ts` has the words of "Check my relay". It gets what the relay knows, and says what needs the owner.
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
- `installer/logo.png` is the logo on Cloudflare's permission page. It was made from the home page's wood
  and a painting in the public domain, Van Gogh's "Wheat Field with Cypresses".
- Deploy it with `pnpm exec wrangler deploy -c installer/wrangler.jsonc`.
- `NPX` and `DOCKER` say the same for relays that run at home, and appear in `/latest.json` as `npx` and
  `docker`. Set their version only once it can be downloaded there. It is always the version that the relay
  itself reports, for example at `/health`.
- While the version in `NPX` or `DOCKER` is empty, that part isn't published, and those relays read the
  settings for Cloudflare. When you fill it in for the first time, copy over the versions in `STOPPED` and
  `LEAKED` that have the fault there too. Otherwise they start sending again.
- Merging changes nothing on the live page. Only deploying does.

### Stopping a version

If a released version is dangerous, it can be stopped: relays of that version make no more calls to a maker.
This stops the frames of everyone who has it, so **only the maintainer decides it**, for each version by
name. Anyone may prepare the pull request, but it isn't merged or deployed before the maintainer has said
yes to it, even if all checks pass.

1. Tell the maintainer which version it is, what it does wrong, whether credentials may have leaked, and
   whether the fault is in relays on Cloudflare, with npx, in Docker, or in several of them.
2. Release a fixed version first if that can be done quickly. Otherwise stop the version now.
3. In `installer/wrangler.jsonc`, add the version to the list of **each** way that has the fault. If the part for
   npx or Docker is still empty, fill in its `version` and `oldest_good` first, as described above.

   | Relays | Stopped | Credentials may have leaked too |
   | --- | --- | --- |
   | On Cloudflare | `STOPPED` | `LEAKED` |
   | With npx | `stopped` in `NPX` | `leaked` in `NPX` |
   | In Docker | `stopped` in `DOCKER` | `leaked` in `DOCKER` |

   `STOPPED` and `LEAKED` are texts with spaces between the versions. The others are lists. `pnpm check`
   finds a version that is written wrong, because relays would ignore it.
4. After the maintainer's yes, merge, deploy the install page, and check that `/latest.json` names the
   version in every part that you changed.
5. Once a fixed version is out, put it in the settings and deploy again. Leave the stopped version in its
   list, because someone may still start it.

Relays that are running stop within the hour. One that wasn't running finds out after it starts.

It can't stop a relay whose code someone has changed, one that can't reach the install page, or one whose
owner turned the look-up off. It says nothing about who is affected.

## The pages in Safari

`pnpm test:pages` opens every page, in every state that looks different, in a browser with Safari's engine and
with made-up frames. It measures whether all fits, from a small phone to a computer, runs the checks of
[axe](https://github.com/dequelabs/axe-core) for screen readers, and uses the relay's pages as an owner does. On
Linux it also does that with the keyboard alone, and checks that nothing moves for people who asked for that.
`SCREENSHOTS` names a folder for pictures of each page. `BROWSER` says which browser:

- `webkitgtk` on Linux. It needs the packages `webkit2gtk-driver` and `xvfb`:
  `xvfb-run -a -s "-screen 0 1400x1000x24" pnpm test:pages`. It is close to Safari, but not the same.
- `safari` on a Mac, after `sudo safaridriver --enable`.
- `iphone` for a simulated iPhone on a Mac, which needs Xcode and one iPhone that is started in its Simulator.

The workflow "Pages in Safari" runs all three, and also the whole install in Playwright's WebKit
(`BROWSER=webkit pnpm test:upgrade`, after `pnpm exec playwright-core install webkit`). None of them shows what
only a real phone does: the keyboard over the page, VoiceOver, a password manager, a finger, or an app that opens the page in a window of its own.

## The home page

`home/` is the page at image-frame.com: plain files and no code of ours on the server. The paintings are
in the public domain, and the fonts (Young Serif and Instrument Sans) are under the SIL Open Font License.
Until anyone can finish the install, its buttons say "Opening soon". Deploy it with
`pnpm exec wrangler deploy -c home/wrangler.jsonc`.

## Updates of packages and workflows

Every Monday, [Dependabot](https://docs.github.com/en/code-security/dependabot) opens pull requests with
newer versions, as `.github/dependabot.yml` says: one for what is in the relay or builds it, one for the other
tools, and one for the workflows. A new major version of a package gets its own. New
versions wait a week first. Security fixes don't wait, and come alone. Nothing merges by itself.

- **Who merges:** a maintainer, or an agent that a maintainer lets merge. All checks must be green, including the ones
  that aren't required. Read the release notes, and have an update of the relay's own packages reviewed like
  any other change to the relay. The build stops when a package in the relay has no license, but not when its license
  changes, so look at that. No check runs
  the workflows that release and publish, so read the release notes of their actions with care.
- **When to wait:** while a release is being prepared, merge no updates. Otherwise the release holds something else than
  what was rehearsed.
- **When a release is needed:** soon, if the update fixes a security problem that relays have. Otherwise the
  update goes out with the next release. If owners notice a difference, add a changeset in a pull request of your own.
- If an update can't come in yet, say why in its pull request, and add it to `ignore` in the settings.

Name actions in workflows by their full commit, with the version behind it: `actions/checkout@<commit> # v6.0.3`.
Dependabot updates both.

Some versions are updated by hand: pnpm in `package.json`, the apps in `test/clients`, the license texts in
`scripts/licenses`, and Node, also in the `Dockerfile`.

## The watch over the public pages

The workflow "Watch the public pages" looks at the home page, the install page and `/latest.json` once a day. It
checks that relays can read `/latest.json`, that the versions named there can be downloaded, and that the links on the
pages and in the README and the guides lead somewhere. It tries three times before it fails, and the run then says what
is wrong. Some sites let no program in: the run lists those links, but doesn't fail. Look yourself with
`node scripts/watch-pages.mjs`.

GitHub tells only one person about a failed run: whoever last changed the time in `.github/workflows/watch-pages.yml`,
or last turned the workflow on again. It turns the workflow off when nothing has happened in the repo for 60 days.

`pnpm check` tries it on a pretend internet. That also finds a link between our own texts that leads nowhere.

## Releases

[Changesets](https://github.com/changesets/changesets) keeps the version and the changelog.

- A change that users of the relay notice comes with a changeset: run `pnpm changeset`.
- To release, run `pnpm changeset version` and merge the result. The Release workflow then makes the
  tag and the GitHub release, with the `relay.js` that `pnpm build` makes. That file ends with the licenses
  of the packages in it, and the build stops if one of them has no license. Some
  packages bring the code of others along: the licenses of those are in `scripts/licenses`.
- After a release, copy openapi.json from its tag over `test/api-v1.json`, so that what was added to the
  REST API is promised too.

### The rehearsal

`pnpm test:upgrade` upgrades from each of the last three releases to the code that is here, through the real
install page and in a real browser. Then it goes back to that release, and forward again. Each time, one
picture is being sent and another waits. Frames, keys, sign-ins, the passphrase and waiting pictures must survive, and each picture
must be sent exactly once. Cloudflare's API and the frames are pretended in `test/upgrade/stage.ts`, and any
other address fails the test. It takes about half a minute and needs Chrome.

The workflow "Rehearse a release" runs it for a pull request that changes `package.json` or the lockfile, so for every release,
and after each merge. Don't merge a new version before it has passed. It can't show how the real Cloudflare
behaves, or a real frame.

### No 1.0

Nothing here may become 1.0.0 or later, or a prerelease of it, until the maintainer decides so.
`scripts/below-1.0.mjs` stops it in `pnpm check`, so in every pull request and before a release, and once
more right before npm publishes. Don't loosen it to make a check pass.

### The npm package

`npm/` is the npm package `image-frame`. `pnpm build:npm` adds the relay to it as one file, in `dist/npm`. It
has no dependencies and no install scripts, and should stay that way. Its version is always the relay's, and
the build stops if they differ, so after `pnpm changeset version`, put the new version in `npm/package.json`
and in the commands of `README.md` and `guides/own-computer.md` too. The package's own README gets it by itself.

Once the release is out, start the workflow "Publish to npm" on `main`. It builds the package from the tag of
that release. Published versions can't be replaced. Then put the version in `NPX` in `installer/wrangler.jsonc`
(see [The install page](#the-install-page)).

There is no npm token. npm trusts that one workflow in this repo, and only from `main`. The maintainer sets
this up once with `scripts/set-up-npm-publishing.sh`. npm forgets a new setup that hasn't published within
two days. Then revoke it with `npm trust revoke`, and run the script again.

### The Docker image

The workflow "Publish the Docker image" builds the newest release for amd64 and arm64, and puts it on
GitHub's registry. Only the maintainer starts it, and the first time with "Nothing was ever
published" ticked. A published version is never replaced. Before a release, put its number in the
`compose.yaml` of `guides/docker.md` and in `guides/cloud-server.md`.

## Adding a maker

[ADAPTERS.md](ADAPTERS.md) says what an adapter must do. Write one that is a `Backend`
(`src/backends/backend.ts`) and a pretend maker for it, run the checks in `test/backend.checks.ts` on them, and
add the adapter to `src/backends/index.ts`. In `reach`, list the exact calls it makes. `src/fence.ts` stops all others. The setup page builds its form from the adapter's `fields`. For
a device that does more than display art, let `refusal` and `reach` pass only a list of art commands.

## Apps that others wrote

`pnpm test:clients` lets the official SDKs for TypeScript and Python and the MCP Inspector sign in to a relay
with made-up frames, each from nothing, and has them list the frames and send a picture. With the SDKs for
TypeScript it also tries a sign-in that expired and one that the owner ended. It needs Python 3.11 or later, and
gets the apps from npm and PyPI. `pnpm check` leaves it out, and CI runs it. Run it after a change to `src/front.ts`, `src/mcp.ts` or the
OAuth library, and when you move the apps to newer versions, which are fixed in `test/clients`.

## Issues from people who use it

The forms are in `.github/ISSUE_TEMPLATE`, and all are public. If someone pasted a key, a setup link or a name, tell
them to replace the key first. Then edit it out, and delete the older version from the edit history, because editing
alone keeps it. What was in a title goes away only with the issue. Security problems come in privately, as [SECURITY.md](SECURITY.md) says. Don't describe one in an
issue, a branch or a pull request before the fix is out.

## The spec

[SPEC.md](SPEC.md) lists what the relay does and never does. Put a line's number in the name of the test
that proves it. The tools are frozen in `test/tools.json`: apps keep a copy of them until a person
refreshes it by hand, so don't change that file to make a test pass.

[openapi.json](openapi.json) describes the REST API. `test/api.cases.ts` checks every answer against it, on
Cloudflare and on the server that the Docker image runs. It fails when the description promises an answer or
an error code that no test has seen. So a change to the API comes with a change to both.

The REST API only gets additions. `test/api-v1.json` is a copy of openapi.json that holds what is promised,
and `test/api-stays.test.ts` fails when something in it has gone or changed. Don't change the copy to make
the test pass. If the change can't break any program, teach the test to allow it. The test doesn't read
what descriptions say, such as a limit in words, so look at those yourself.

## Random orders of events

`test/random.cases.ts` makes up orders of events: pictures, cancels, restarts, rate limits, lost answers,
frames that go offline, wrong clocks. It runs the relay through them with its own clock and a pretend maker,
and checks after every step that the promises about sending hold: S6, S7, S9 to S12, and that
nothing is held up. `pnpm check` tries the same few orders each
time. After a change to `src/queue.ts` or `src/calls.ts`, try more, and begin at another seed:

```sh
SEED=5000 RUNS=2000 pnpm test:random
```

When a promise is broken, it prints the seed, which repeats the run exactly, and the shortest list of events
that still breaks it. Add that story to `test/queue.cases.ts` with the fix. A change to the made-up maker or to
the events changes what every seed means, so old seeds are not worth keeping.

## A made-up year

`test/year.cases.ts` runs a relay through many days on the same made-up maker, with the same checks. Every frame
gets a few pictures a day. There are restarts, days offline, a wrong clock, a stopped version and days with more
pictures than the calls allow. It fails when a table holds more than it should, or when the database keeps
growing after the first month. `pnpm check` does it with 3 frames for 40 days, which is long enough for
old tasks to be deleted. After a change to what the relay stores, or to how often it does something, run a whole year:

```sh
pnpm test:year                       # 30 frames, and it takes hours
DAYS=90 FRAMES=10 pnpm test:year     # a smaller one
```

Each month it prints the calls to the maker, the pictures, the size of the database and its rows. At home it
adds the memory in use, and on Cloudflare the rows read and written, because the free plan allows
[only so many a day](https://developers.cloudflare.com/durable-objects/platform/pricing/).
A folder in memory for `TMPDIR`, such as `/dev/shm` on Linux, makes it faster.

## Conventions

- Tests never call a real maker. Use `FakeSwitchBot`, which behaves the way the real one was seen to, and
  `FakeTv`, which behaves the way others recorded it from real TVs.
- MCP code uses version 2 of the SDK (`@modelcontextprotocol/server`).
- Work on a branch, and keep `pnpm check` passing.
- Never commit keys, device ids, real frame or room names, or private links. Use made-up examples.
- Preparing pictures is out of scope. The relay delivers finished files.
