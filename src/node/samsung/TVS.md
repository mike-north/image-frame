# How Frame TVs behave

Samsung doesn't document the channel that the relay uses, and the relay hasn't met a real TV yet. This is what
others found out, and what the relay makes of it. `test/node/fake-tv.ts` does each of these, and
`test/node/tv-failures.test.ts` has a test for it.

Where it comes from:

- **Recorded:** [samsungframetv](https://github.com/NickWaterton/samsung-tv-ws-api) keeps recordings of a 2021 TV
  (version 2.03) and a 2022 one (4.3.4.0), and describes the same 2022 TV after an update (6.0), with the error
  numbers from the TVs' own software. Its author tests with both TVs.
- **Reported:** by owners, with a link. Nobody here has checked it.
- **Assumed:** not seen anywhere. It follows from how networks fail.

## Off, or in use

| The TV | From | The relay |
| --- | --- | --- |
| Is switched off and gone from the network | Recorded | Reports it offline. The picture waits |
| Is on standby, and still answers that Art Mode is on | Recorded (6.0) | Believes the standby |
| Is on standby, and drops the channel within about 20 seconds | Recorded (2021) | Reports it offline |
| Says that it is on standby while it shows art | [Reported](https://github.com/NickWaterton/samsung-tv-ws-api/issues/33) (2025) | Believes Art Mode, from 2025 on |
| Is being watched | Recorded | Reports it offline, and never takes the screen |
| Begins to be watched while it stores a picture | Assumed | Doesn't show the picture until Art Mode is back |
| Doesn't say whether it is on standby | Recorded (before 2018) | Goes by Art Mode |

## Permission

| The TV | From | The relay |
| --- | --- | --- |
| Refuses, because the owner chose Deny, now or before | Recorded (`ms.channel.unauthorized`) | Says how to allow it, and keeps nothing |
| Gives up waiting for the owner | Recorded (`ms.channel.timeOut`) | The same |
| Refuses at once and never asks, because the relay is on another part of the network | [Reported](https://github.com/TheFab21/ha-samsungtv-smart/issues/323) (`ms.channel.timeOut`) | The same. It can't tell this from the one above |
| Takes the connection, and never asks | [Reported](https://github.com/nthnclrk/CleanFrame/issues/31) (2026) | The same, after 45 seconds |
| Forgets the permission after a long time without power | [Reported](https://github.com/NickWaterton/samsung-tv-ws-api/issues/30) | Asks for a new setup link. Only that makes the TV ask again |
| Has another certificate than before | Assumed | Doesn't give it the permission, and asks for a new setup link |

## Address

| The TV | From | The relay |
| --- | --- | --- |
| Has a new address | Assumed | Reports it offline |
| Left its address to another device, or to another TV | Assumed | Knows a TV by its id, sends the other one nothing |
| Answers at two addresses, by cable and by Wi-Fi | Assumed | Takes them for one TV, and uses the one that answers |

## The connection

| The TV | From | The relay |
| --- | --- | --- |
| Lets the relay in, but its art app is gone, sometimes for hours | [Reported](https://github.com/bonzanni/ha-samsung-tv-frame/issues/10) (2022) | Says so, and that it helps to unplug the TV. The picture waits |
| Doesn't answer a request it doesn't know | Recorded (2022) | Asks only what the TV's version knows |
| Hangs up, or doesn't answer, before it has the picture | Assumed | The picture waits and is sent again |
| Hangs up in the middle of the picture, or doesn't confirm it | Assumed | Says that it doesn't know. The queue looks before it sends again |
| Doesn't answer when it should show the picture | Assumed | Goes by what the TV reports as its current picture |
| Shows a grey area in place of some JPEG files | [Reported](https://github.com/TheFab21/ha-samsungtv-smart) | Can't notice it. A baseline JPEG is said to help |
| Confirms a picture without saying which | Recorded (4.3.4.0) | Takes the first confirmation after the file. A phone that stores a picture in the same seconds can mislead it |

## Errors with a number

They are the same in 2.03, 4.3.4.0 and 6.0.

| Number | Meaning | The relay |
| --- | --- | --- |
| -1 | It failed, for any reason | Says so, and doesn't try again |
| -2 | The owner hasn't accepted the terms for Art Mode | Says so |
| -5 | The TV can't read its own list of pictures | As -1 |
| -6, -7 | The TV doesn't understand the request, or a value in it | As -1. If the picture to show is gone, it is stored again |
| -8 | The TV wants a Samsung account | As -1 |
| -9 | The TV doesn't know the request (2.03 and before) | Tells an older version from a newer one by it |
| -10, -12 | Busy | The picture waits |
| -11, -14 | No room | Says so. The relay never deletes |

A TV sometimes repeats an error a minute later. The relay goes by the request's id, so that one counts for
nothing.

## Models

| Year | Version | The relay |
| --- | --- | --- |
| 2017 and 2018 | 1.07 and 0.97 | Refuses them. They take pictures in another way |
| 2019 and 2020 | 0.97 [in 2019](https://github.com/xchwarze/samsung-tv-ws-api/issues/130), 2020 unknown | Goes by the version: 2 or later |
| 2021 | 2.03 | Recorded, see above |
| 2022 | 4.3.4.0, then 6.0 | Recorded. 6.0 was reported to write some answers as in HTML |
| 2023 to 2026 | Mostly unknown | Treated like 2022 |
| Others with Art Mode | | Refuses them, because they say that they are no Frame |

## Only a real TV can tell

- Whether a TV from 2025 on that is really off can be told from one that shows art. If not, a picture could
  switch it on.
- Whether showing a picture can [leave Art Mode or switch the TV on](https://github.com/NickWaterton/samsung-tv-ws-api/issues/31).
- Whether the certificate stays the same after an update.
- The largest file it takes.
