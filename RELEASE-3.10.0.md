# Kick on Twitch 3.10.0

Choose video quality from the player controls beside fullscreen.

- **Best Available** is the default. It selects the highest resolution and frame rate offered at that resolution.
- **Auto** adjusts to your connection and shows the current quality.
- Choose a specific resolution and frame rate to keep using it across channels and reloads. When a stream lacks your choice, the player uses the nearest lower quality available without overwriting your preference.

The selector appears when hls.js has multiple video qualities to choose from. Native HLS playback remains browser-controlled.

Sound still follows your saved preference. When the browser blocks playback with audio, the stream starts muted for that visit. Unmuting after dragging the volume to zero now restores the last audible level.

No new userscript permissions are required.
