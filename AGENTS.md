Read [CONTRIBUTING.md](CONTRIBUTING.md) first. The rules that matter most:

- Treat this repo as public. No keys, device ids, real frame or room names, private links or people's
  names, in code, tests, docs, commits or pull requests.
- Never send anything to real frames from tests or scripts. Use `FakeSwitchBot`.
- The relay delivers finished pictures. Don't add anything that prepares, judges or stores them.
- Every call to a maker goes through `LimitedConnection`.
- Run `pnpm check` before you commit.
