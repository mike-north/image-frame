# Removing the relay

Each guide ends with the steps to remove the relay:
[on Cloudflare](cloudflare.md#remove-it), [on your own computer](own-computer.md#remove-it),
[with Docker](docker.md#remove-it) and [on a cloud server](cloud-server.md#remove-it). This is what each way leaves
behind until you do them:

| | On Cloudflare | On your own computer | With Docker |
| --- | --- | --- | --- |
| The relay and all that it keeps | A Worker with its storage | [One folder](settings.md#on-your-own-computer), and on a Mac a key in the keychain | A container, its volume and its network |
| Signed-in apps | A KV namespace, which stays when you delete the Worker | None | In the volume |
| The passphrase | In the Worker's settings | None | `passphrase.txt` |
| The program | In the Worker. If you used the deploy button, also a private copy on GitHub, Cloudflare's access to GitHub, and a token for building | In npm's cache | An image, and what Docker downloaded to build it |
| In your AI app | A connector | A part of its settings, and its logs | A connector |

## What stays at your frames' maker

The maker isn't told that the relay is gone. If you moved to a new relay, leave all of this as it is, because the new
one uses it.

- **SwitchBot:** the token and the secret key still work. If someone else may have them, replace them in the SwitchBot
  app, where you found them. Other programs that use them then need the new ones.
- **Samsung:** the TV still allows Image Frame Relay. In the TV's settings, look for **External Device Manager**, then
  **Device List**, and delete it there. The name of the menu differs between years. The pictures stay under My
  Photos until you delete them on the TV.
