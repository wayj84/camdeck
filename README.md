# CamDeck

Live cameras for Home Assistant that you aim by drawing a line, with picture buttons for saved positions.

## Before you install

- **WebRTC Camera** (AlexxIT, from HACS) must be installed. CamDeck plays every stream through it.
- Pan, tilt and saved positions need **Tapo: Cameras Control** (HACS) or Home Assistant's **ONVIF** integration.

## Install

1. In HACS (**Settings > Marketplace** on Home Assistant 2026.11 and later), add `https://github.com/wayj84/camdeck` as a custom repository of type **Dashboard**.
2. Install CamDeck.
3. Refresh the browser, then add the **CamDeck** card. It fills in your Tapo and ONVIF cameras.

Without HACS: copy `dist/camdeck-card.js` to `/config/www/`, then add `/local/camdeck-card.js` as a JavaScript module under dashboard resources.

## Using it

| Do this | What happens |
|---|---|
| Tap a camera in the grid | Opens it in high quality |
| Drag on the picture | Draws a line from the centre. Let go, and the camera turns so the end of the line becomes the new centre. Go back to the centre to cancel |
| Tap a spot | Turns the camera to centre it |
| Pinch, scroll or double tap | Zooms the picture. While zoomed, dragging moves the picture only |
| Arrow keys | Turns the camera 10° |
| Tap a saved position | Moves there. Its picture is taken about 8 seconds later |
| Save this position / Edit | Adds or deletes positions on the camera (Tapo only) |
| Padlock | Stops this device from moving cameras |

Tapo cameras turn in 5° steps, with a 5° minimum.

**If tap to centre misses,** press the crosshair button and tap the same object twice when asked. It measures how wide the lens sees.

## Switching cameras automatically

**With motion:** give each camera its motion sensors. The card opens that camera when a sensor turns on, stays for `motion_hold` seconds after the last motion, then goes back to what it was showing. Touching the card pauses this for a minute.

**With an automation:** create a dropdown helper with your camera names plus `Grid`, and set it as `active_entity`. When the helper changes, the card opens that camera. It stays there until the helper changes again, so finish the automation by setting `Grid`:

```yaml
actions:
  - action: input_select.select_option
    target: { entity_id: input_select.camdeck_camera }
    data: { option: Driveway }
  - delay: "00:01:00"
  - action: input_select.select_option
    target: { entity_id: input_select.camdeck_camera }
    data: { option: Grid }
```

Both work only on screens that are showing the card.

## Settings

```yaml
type: custom:camdeck-card
columns: 3              # at most this many; narrow screens get fewer
start: Driveway         # open on this camera
active_entity: input_select.camdeck_camera   # lets automations choose the camera
motion_hold: 30         # seconds to stay after motion
drag: true              # draw a line to pan and tilt
tap_to_center: true
show_menu: true         # set any of these to false to hide it
show_back: true
show_positions: true
show_edit: true         # the save and edit position buttons
show_names: true
show_status: true       # WebRTC, MSE or Snapshots
cameras:
  - entity: camera.driveway_hd_stream     # Tapo: SD stream and controls are found for you
    name: Driveway
    motion_entity: binary_sensor.driveway_motion   # one, or a list
  - url: my_go2rtc_stream                 # video from a go2rtc stream name...
    ptz_entity: camera.shed_hd_stream     # ...moved through this Tapo or ONVIF camera
    name: Shed
  - url: rtsp://user:pass@192.168.1.50/stream1
    sd_url: rtsp://user:pass@192.168.1.50/stream2
    name: Gate
  - entity: camera.onvif_cam
    positions:                            # HA doesn't list ONVIF presets, so name them here
      - { name: Door, preset: "1" }
```

The video source (`entity` or `url`) and the camera that moves (`ptz_entity`) are separate. Leave `ptz_entity` out when they are the same camera.

With the menu bar hidden, the back arrow sits on the video. Hide `show_back` too for a plain picture, but then only motion, an automation or reloading the page changes the camera. The padlock is in the menu bar, so unlock a screen before you hide it.

Extra options per camera: `sd_entity`, `invert_pan`, `invert_tilt`, `fov` (degrees), and `controls` to set entities by hand (`left`, `right`, `up`, `down`, `angle`, `preset`, `privacy`).

An `rtsp://` address in a dashboard shows its password to anyone who can read that dashboard, and WebRTC Camera only lets admins play raw addresses unless you change its options. A go2rtc stream name avoids both.

## The label on each camera

- **WebRTC**: lowest delay
- **MSE**: used when WebRTC can't connect, such as through a tunnel
- **Snapshots**: a still every 5 seconds while the stream keeps retrying

## Development

Edit `src/card.js`, then run `node build.mjs`.
