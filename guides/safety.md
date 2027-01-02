# Keeping it safe

- Anyone with your passphrase can use your frames. Ten wrong tries in 15 minutes lock out the address
  they came from. For a passphrase you made up yourself, there are limits for the whole day too.
- If something leaks, change `OWNER_PASSPHRASE` first if it may be known. Then "Sign everything out" on the owner
  page cancels every app's access and every API key.
- Your browser seals your maker's credentials before it sends them, with a public key that only your
  relay has the private half of. They are stored sealed, and opened only to sign a request to the
  maker. No tool, page or log shows them.
- The private key is in the same storage on Cloudflare, which Cloudflare encrypts. So sealing doesn't
  protect against someone who can sign in to your Cloudflare account: they can change the relay's code
  and get at the credentials.

If a key, token or passphrase got out, [this is what to do](../SECURITY.md#if-something-private-got-out).
