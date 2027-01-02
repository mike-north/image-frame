# Reminders to charge a frame

The relay reports each frame's battery and whether it is online. It sends no messages itself, so let an app
that you already use remind you.

- **They are the maker's words,** as of `checked_at`. SwitchBot doesn't say how old its own figures are.
- **The picture proves nothing.** E-paper keeps its picture without power, so a frame with an empty battery
  can look fine.
- **Offline isn't always a fault.** A TV counts as offline whenever it is off or someone is watching. An
  e-paper frame that stays offline for a day may have an empty battery, or a problem with the Wi-Fi.

**An AI app that can run tasks on a schedule** and use your relay can check once a week. Give it a task such
as:

> List my picture frames. If a battery is below 20%, or a frame that isn't a TV is offline, tell me which
> one, and when it was last checked. Otherwise don't write to me.

Some apps ask before they use a connector, so allow `list_frames` for this task, and try it once. A relay
that runs with npx is only there while the app is open.

**[Home Assistant](https://www.home-assistant.io/integrations/rest/)** can ask the [REST API](rest.md). Put
`relay_key: "Bearer <key>"` in its `secrets.yaml`, and this in `configuration.yaml`, with your relay's
address and your frame's id in place of `hall`. Then restart Home Assistant.

```yaml
rest:
  - resource: https://<your relay>/api/v1/frames/hall
    headers:
      Authorization: !secret relay_key
    # Every 6 hours. Without this line it asks every 30 seconds.
    scan_interval: 21600
    sensor:
      - name: Hall frame battery
        value_template: "{{ value_json.battery }}"
        availability: "{{ value_json is defined and value_json.battery is number }}"
        device_class: battery
        unit_of_measurement: "%"
    binary_sensor:
      - name: Hall frame online
        value_template: "{{ value_json.online }}"
        availability: "{{ value_json is defined and value_json.online is boolean }}"
        device_class: connectivity

# The extra name keeps this apart from automations that you already have.
automation hall_frame:
  - alias: Charge the hall frame
    triggers:
      - trigger: time
        at: "10:00:00"
    conditions:
      # At most one reminder a week.
      - "{{ not this.attributes.last_triggered or now() - this.attributes.last_triggered > timedelta(days=6, hours=12) }}"
      - condition: or
        conditions:
          - condition: numeric_state
            entity_id: sensor.hall_frame_battery
            below: 20
          - condition: state
            entity_id: binary_sensor.hall_frame_online
            state: "off"
            for: "24:00:00"
    actions:
      - action: notify.notify
        data:
          message: >-
            Have a look at the hall frame. It may need charging. Last reported battery:
            {{ states('sensor.hall_frame_battery') }}, online: {{ states('binary_sensor.hall_frame_online') }}.
```

If you already have a `rest:` block, add the part from `- resource` on to that one. Where `online` is `null`,
only the battery can lead to a reminder.

A program of your own can also use three fields that REST adds to a frame: `offline_since`,
`checks_failing_since` (the relay can't get its state from the maker) and `offline_is_normal` (true for a TV).

Don't ask much more often than every 6 hours. Each time may cost a call to the maker for each frame, and a
program that asks every 30 seconds can use up the day's calls for checking frames.
