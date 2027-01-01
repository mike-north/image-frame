---
"image-frame-relay": patch
---

REST gives clearer errors. A command is refused with `limit_reached` (429) when the day's calls are used up, not `resting`. A relay without a passphrase answers API calls with JSON (`not_ready`, 503). A frame that left the account while its picture was being sent is `frame_not_found` (404) at once.
