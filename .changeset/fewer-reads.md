---
"image-frame-relay": patch
---

A relay with many frames reads far less from its database. On Cloudflare's free plan, one with about ten busy frames or more could use up the rows that it may read in a day, and then it stood still until midnight UTC.
