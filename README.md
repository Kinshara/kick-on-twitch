# <img src="icon.svg" width="32" alt=""> Kick on Twitch

Swap Twitch’s video feed for Kick while keeping Twitch chat, emotes and channel points. Enjoy fewer ad interruptions where available, choose your video quality and switch between platforms seamlessly.

This userscript works best when a streamer is live on both platforms. Ad frequency depends on the Kick feed. The script doesn't block ads.

## Features

- Watch the Kick feed while staying in Twitch chat with everyone else
- Automatically tries to match the Twitch channel name to the same username on Kick
- Set a custom Kick username per channel when names differ, saved permanently
- Keeps Twitch playing quietly when automatic checks find Kick offline
- Detects when a Kick stream ends and switches back to Twitch automatically
- Re-initialises correctly after expanding Twitch's mini player
- Persists your volume and mute state across sessions
- Rechecks Kick live status when you switch back to a tab, in case the stream came online while you were away
- Control bar with play/pause, mute, volume slider, go-to-live-edge, video quality and fullscreen
- Keyboard shortcuts: `Space` play/pause, `M` mute, `F` fullscreen, `L` jump to live edge
- "Use Twitch" session toggle to switch back temporarily without removing your mapping
- Theatre mode and fullscreen layout handled correctly
- Handles Twitch ad injection without breaking the overlay

## Requirements

- [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/)
- Greasemonkey 4 is **not** supported — it lacks `GM_getResourceURL`, which this script requires to load hls.js

## Installation

1. Install Tampermonkey or Violentmonkey for your browser
2. Open `kick-on-twitch.user.js` in this repository and click the **Raw** button at the top right of the file
3. Your userscript manager will prompt you to install it, click **Install**

Your manager will notify you automatically when a new version is published.

## Usage

Navigate to any channel on Twitch. The script checks Kick automatically:

- If the streamer is live on Kick under the same username, playback starts automatically using your saved volume and mute settings. If the browser blocks audio, the video starts muted without changing your saved preference. A play prompt appears only when the browser also blocks muted autoplay.
- If the Kick username differs from Twitch, hover over the player and click the **✎** button to set it
- The top-left badge shows **TWITCH** in purple or **KICK** in green. **CHECKING KICK…** means the player is checking availability or loading the stream. **PLAY KICK** means your browser needs a click to start playback. After a second of retrying, the badge turns amber and reads **RECONNECTING…**. The video stays visible.
- If you choose **Use Kick** or save a channel match and Kick reports it offline, a notice appears for three seconds. Automatic offline checks stay quiet. A stream ending or a playback failure also triggers a brief notice explaining the switch to Twitch. Click a notice to dismiss it early.
- If Twitch is already playing, choose **Stay on Twitch** to prevent automatic switching on this channel until you choose **Use Kick** or change channels.
- Click **Use Twitch** to restore the previous Twitch playback and mute state. Hover again and click **Use Kick** to switch back. Changing channels clears this override.

### Choosing video quality

Open the gear beside fullscreen. The control shows the current resolution, and a green checkmark shows your selection in the menu. Use the arrow keys to move between options, Enter or Space to choose, and Escape to close.

- **Best Available** (default) selects the highest resolution, then the highest frame rate at that resolution.
- **Auto** lets hls.js adapt to your connection. Try this if playback keeps buffering.
- **Manual** lets you pick a version the broadcaster offers, such as **720p60**. Playback may take a few seconds to catch up with a change.

Your choice applies across channels and page reloads. If you choose 720p60 and another channel only offers 360p and 160p, the player uses 360p there and returns to 720p60 when available. The selector stays hidden when there is only one quality or the browser handles HLS playback directly.

### Setting a custom username

1. Go to the Twitch channel
2. Hover over the player so the badge and controls appear
3. Click the pencil to open **Channel match** and check the Twitch channel shown
4. Enter the Kick username and click **Save** or press Enter. The player checks the new match immediately unless you chose to stay on Twitch.

Press Escape to cancel. Choose **Reset to Auto** to use the Twitch username again. The editor keeps your input and shows a message if the username is invalid or the save fails.

## How it works

The script calls the Kick public API to check whether the channel is live and retrieve the HLS stream URL. It then mounts a `<video>` overlay on top of the Twitch player and feeds the HLS stream through [hls.js](https://github.com/video-dev/hls.js), loaded from a CDN with an SRI integrity hash. The Twitch video element is hidden but kept in the DOM so Twitch's React app does not break.

The script checks the SHA-256 digest of hls.js before running it in the Twitch page. If verification fails, Twitch stays available. Channel lookups send the matched username to Kick, including when the channel turns out to be offline.

The hls.js loader uses `GM_xmlhttpRequest` for CDN requests. It checks the initial HTTPS URL against the Kick and AWS IVS allowlist and validates the final URL reported by the userscript manager before accepting data. Channel lookups reject responses redirected away from the requested endpoint. These final checks happen after redirects. With native HLS playback, the browser handles playlist and segment requests directly.

During playback the script checks Kick every five minutes. An offline response switches back to Twitch. Timeouts, HTTP errors and unrecognized responses leave a working stream alone. Fatal hls.js errors have a separate retry path.

Your userscript manager stores channel mappings, quality, volume and mute preferences locally.

## Troubleshooting

**Stream not loading or stuck on Twitch**
Check the Kick username using the ✎ button. If names match, look for `[KickSwap]` warnings in the browser console. For an unexpected API response, check `https://kick.com/api/v1/channels/<username>` directly. Remove any signed stream URLs before sharing logs.

**Stream switches back to Twitch unexpectedly**
The stream token may have expired mid-session. The script retries once automatically. If it keeps happening, open the browser console and look for `[KickSwap]` error messages.

**Controls not appearing**
Hover over the video player. Controls fade in on hover and hide when the cursor leaves. They also briefly appear automatically when the Kick stream first activates.

**Why does video sometimes start muted?**

The script tries your saved sound settings first. A browser may allow sound after a click within Twitch but block it when you open a new tab. In that case the player starts muted for that visit. Press **M** to unmute. In Firefox you can also [allow autoplay with audio for Twitch](https://support.mozilla.org/en-US/kb/block-autoplay).

**Volume resets on every load**
Volume and mute state are saved via your userscript manager's storage. If they are not persisting, check that your manager has storage access enabled for this script (Tampermonkey: Dashboard → script → Settings → Storage).

**Permission prompt for network access**
If your userscript manager asks for permission to contact external hosts when installing, this is expected. The script requests access to `kick.com`, `cdn.kick.com`, and `live-video.net` (including subdomains) to fetch stream data and HLS video segments.

## Development checks

Run these commands from the repository root with Node.js 24. No package installation is needed.

```sh
node --check kick-on-twitch.user.js
node --test
```

The tests simulate the DOM, hls.js, storage and network callbacks. Before releasing, check these cases in a userscript manager with real streams.

1. Hover over an offline player, save a live mapping and verify the new video plays with chat visible.
2. Switch to Twitch and back while muted. Check that the controls remain accessible and audio never doubles.
3. Navigate quickly between channels during startup. Check that the last channel wins.
4. Check fullscreen, theatre mode, player replacement during ads and recovery after a background tab becomes visible.
5. Choose a lower quality, check the actual video resolution, reload and visit a channel missing that quality. Return to the original channel and confirm the selection survived. Repeat with Auto and Best Available.
6. Visit an offline channel, then choose **Stay on Twitch** and **Use Kick**. Only the explicit request should show an offline notice. Save an offline match and check that the notice waits for the editor to close.
7. Interrupt playback and verify that only the badge changes during a retry. Check that navigating away clears pending notices and that a failed retry produces one dismissible notice.

## License

MIT
