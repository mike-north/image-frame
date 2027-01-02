# REST: for your own programs

It is there [on Cloudflare](cloudflare.md) and [with Docker](docker.md), the same on both. A relay that an AI app
starts on your own computer doesn't have it.

Make a key for each app at `https://<your relay>/owner`, and send it as `Authorization: Bearer <key>`. A key can be
limited to looking at frames and sending pictures, and you can withdraw one without the others. All
addresses start with `/api/v1`. [openapi.json](../openapi.json) describes every request and answer, for people and for
tools that write clients.

`https://<your relay>/health` needs no key. It answers 200 when the relay is ready, and 503 when it isn't.

| Request | What it does |
| --- | --- |
| `GET /frames`, `GET /frames/{id}` | Frames |
| `PATCH /frames/{id}` | Notes `room`, `width` and `height` |
| `GET /frames/{id}/current-picture` | A temporary link to the current picture |
| `POST /frames/{id}/pictures` | Queues a picture. Answers 202 with a task |
| `POST /frames/{id}/commands` | Sends another command of the maker's, such as `{ "command": "next" }` |
| `GET /tasks/{id}?wait=50` | A task, at once or when it is finished |
| `DELETE /tasks/{id}` | Cancels a task |
| `POST /setup-links` | A setup link |

A picture is JSON with `image_url` or `image_base64`, and if you like a `reference` and a `request_id`. With
`send_before`, such as `2027-01-01T18:00:00Z` (that is in UTC), a picture that still waits at that time isn't sent any
more, and its task ends as `failed`:

```sh
curl "https://<your relay>/api/v1/frames/hall/pictures" -H "Authorization: Bearer $RELAY_KEY" \
  -d '{ "image_url": "https://example.com/finished.png", "reference": "my-picture" }'
```

SwitchBot may offer more one day than a picture. Whatever you put in `maker_fields` goes into its request
untouched, and whatever it reports about a frame beyond what the relay knows is in the frame's own
`maker_fields`. A command that SwitchBot adds for its frames works at once too. None of this needs a new
version of the relay. Only commands that delete or reset are refused, because that can't be undone.

Repeating a call with the same `request_id` never sends twice. Errors have a `code`, a `message` and
a `next_step`.
