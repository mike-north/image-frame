# image-frame-relay

## 0.3.3

### Patch Changes

- Security fixes. Please upgrade.

## 0.3.2

### Patch Changes

- 3c07ffd: A picture that was never confirmed is no longer reported as showing when someone changes the frame elsewhere much later.

## 0.3.1

### Patch Changes

- The relay's own pages have a finished look, for phones and computers, in light and dark.

## 0.3.0

### Minor Changes

- The relay is now built to be finished. SPEC.md says what it does and never does, and every line has a test.
  
  - An app that is signed in stays signed in until you sign it out.
  - New fields at the maker need no new version: `maker_fields` passes them on in both directions. `send_command` does the same for commands other than a picture, except those that delete.
  - The health check and the owner page say when a newer version is out, with an Upgrade button. The relay never updates itself.
  - A version that turns out to be dangerous can be stopped. It then makes no calls to a maker until it is upgraded, and loses nothing.
  - Every call to a maker is checked against a fixed list just before it leaves.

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
