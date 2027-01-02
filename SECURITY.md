# Reporting a security problem

Did you find a way to reach someone's frames, credentials or relay that shouldn't be there? Please don't
write about it in an issue, a pull request or anywhere else in public before it is fixed.

**Report it privately on GitHub:** open the
[Security tab](https://github.com/mike-north/image-frame/security) of this repository and choose "Report a
vulnerability". You need a GitHub account. Only the maintainer, and people the maintainer invites, can read it.

If that button isn't there, open [an issue](https://github.com/mike-north/image-frame/issues/new/choose) that
says only that you found a security problem and would like to report it in private. Say nothing about what it is.

## What helps

- The version, and whether the relay runs on Cloudflare, with npx or in Docker.
- What someone could do with it, and what they need for that.
- The steps to see it. Use [made-up frames](CONTRIBUTING.md#try-it-with-made-up-frames), and only a relay
  of your own.

Leave out real passphrases, keys, tokens and device ids, in a private report too.

## What to expect

This is a small project, so there is no promised time for an answer, and no reward. Fixes go into the newest
version. If a version is dangerous, [it can be stopped](README.md#upgrading), so that it sends nothing more until
its owner upgrades.

## If your own credentials got out

1. Get a new token and secret from your frames' maker, and connect your frames again with them. The old ones
   should stop working. Check that in the maker's app.
2. On your relay's `/owner` page, choose "Sign everything out", and then change the passphrase. A relay on your own
   computer has neither.
3. Only then clean up where they were visible. Deleting or editing a post doesn't take back what others have
   seen.
