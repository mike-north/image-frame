# What an app can do

AI apps get these tools over MCP. Your own programs can do the same over [REST](rest.md).

| Tool | What it does |
| --- | --- |
| `list_frames` | Rooms, sizes, battery, firmware, when each frame last changed, when it can take a new picture, and the calls left today |
| `send_picture` | Queues a picture and returns a task at once |
| `wait_for_task` | Answers when a task is finished, or after up to 50 seconds |
| `cancel_task` | Cancels a picture that hasn't been sent |
| `get_current_picture` | A temporary link to what the maker believes is showing. It is the maker's own, and may contain its id for the frame |
| `send_command` | Rarely needed. Sends a frame another command of its maker's, such as `next` |
| `describe_frame` | Notes a frame's room and picture size, which SwitchBot doesn't report |
| `create_setup_link` | A link for connecting the frames, or replacing the credentials |

## How a task goes

`waiting` → `sending` → `sent` → `probably_showing`

It can also end as `failed`, `cancelled`, `replaced` (a newer picture for the frame came first) or
`unconfirmed` (the maker never reported it as showing, even after a second try).

There is no plain "showing", because nobody can know: the maker's report is about its own records.
A frame whose battery dies while it draws still counts as changed.

## Names for a picture

- **`reference`** is yours. Put in whatever you call the picture. It comes back with the task, and
  in the frame's `last_sent`.
- **`etag`** is the relay's: the SHA-256 of what you gave, exactly as you gave it. That is the text of
  the link, or the text of the base64. Nothing is opened, decoded or tidied first.

Each frame has a `last_sent` receipt with both. It says what you handed over last, and makes no claim
about the picture itself: a link can lead to another file tomorrow, and the same file has another
etag when it is given in another way. The relay never skips a send because of a match. What a match
means is up to you.

## Good to know

- **A link must work until the picture is sent.** The frames' maker opens it, not the relay, and only
  once the frame has rested. Every task says when that is, in `sends_at`.
- **Picture sizes aren't checked.** Describe a frame's size once, and senders can read it from there.
- **`needs_update`** compares a frame's firmware with your other frames of the same model, because
  SwitchBot doesn't say which version is the newest. With a single frame it is `null`.
- **First-generation frames haven't been tried.** SwitchBot's documentation lists no online state for its first
  AI Art Frame, so `online` is `null` there, and the relay sends without knowing. It was tested only with a
  made-up one.
- **SwitchBot limits:** at most 750 KB for a picture sent as base64, 6 minutes of rest between
  pictures, and 1,000 of SwitchBot's 10,000 calls a day.

## Frames of several makers

One relay can hold frames of more than one maker. Make a setup link for each maker, and fill in its form.
They are all in one list. Each maker keeps its own limits. One that doesn't answer doesn't
hold up the others.
In REST, a frame's `maker` is the same as `backend` in `limits`. Elsewhere, its `model` tells them apart.

Filling in a maker's form again replaces what the relay has for that maker, and leaves the others alone.
