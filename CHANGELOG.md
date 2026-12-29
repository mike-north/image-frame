# image-frame-relay

## 0.2.1

### Patch Changes

- A picture whose link SwitchBot can't open now fails at once, with the reason.
- A task now says what the maker answered when it isn't known whether a picture arrived.

## 0.2.0

### Minor Changes

- Password managers can save the passphrase: a new relay shows it once in a sign-in form on its own address,
  and every page that asks for it can be filled in.
- `/health` answers 200 when the relay is ready and 503 when it isn't.

## 0.1.0

### Minor Changes

- The first version: a safe queue for finished pictures, over MCP and REST, for SwitchBot AI Art Frames.
  Credentials are sealed in the browser and opened only when a request goes to the maker.
