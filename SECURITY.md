# Reporting a security problem

Did you find a way to reach someone's frames, credentials or relay that shouldn't be there? Please don't
write about it in an issue, a pull request or anywhere else in public before it is fixed.

**Report it privately on GitHub:** open the
[Security tab](https://github.com/mike-north/image-frame/security) of this repository and choose "Report a
vulnerability". You need a GitHub account. Only the maintainer, and people the maintainer invites, can read it.

If that button isn't there, open [an issue](https://github.com/mike-north/image-frame/issues/new/choose) that
says only that you found a security problem and would like to report it in private. Choose "A question or an idea".
Say nothing about what it is.

## What helps

- The version, and whether the relay runs on Cloudflare, with npx or in Docker.
- What someone could do with it, and what they need for that.
- The steps to see it. Use [made-up frames](CONTRIBUTING.md#try-it-with-made-up-frames), and only a relay
  of your own.

Leave out real passphrases, keys, tokens and device ids, in a private report too.

## What to expect

This is a small project, so there is no promised time for an answer, and no reward. Fixes go into the newest
version. A dangerous version [can be stopped](README.md#upgrading) in relays that look up versions. Those then
send nothing more until their owner upgrades.

## If something private got out

**A token or secret of your frames' maker.** Get new ones from the maker, and connect your frames again with them.
If the maker's app can't make new ones, ask its support how to make the old ones stop working.

**Your relay's passphrase.** Change it first: `OWNER_PASSPHRASE` in the relay's settings on Cloudflare, or the file
with the passphrase for Docker, and then restart the container. After that, choose "Sign everything out" on your
relay's `/owner` page, and connect your apps again. In the other order, someone could get back in between.

**An API key.** From version 0.4.0 on, choose "API keys" on the `/owner` page and withdraw that one. Before that,
"Sign everything out" cancels all of them.

**Then clean up an issue on GitHub.** Editing it isn't enough, because everyone can open the older versions:

1. Edit the text so that the private part is gone.
2. Open "edited" at the top of it, and choose the version that had the private part. Then choose "Options", and
   "Delete revision from history".

Someone may have seen it before that, so this never replaces the steps above. If it is in the title, or you can't
remove it, ask for help in the same issue, without repeating it.
