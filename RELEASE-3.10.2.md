# Kick on Twitch 3.10.2

This release strengthens playback security and improves recovery when a stream ends or fails.

## Security and privacy

- Updated hls.js to 1.7.5. The script checks the library's SHA-256 digest before running it. If verification fails, Twitch stays available.
- Channel checks ignore responses redirected away from the requested endpoint. The HLS loader rejects nonstandard HTTPS ports and keeps stream paths and query strings out of its error logs.
- Browsing pages such as Directory and Settings no longer triggers a Kick channel lookup when the Twitch mini-player is open.

## Playback and saved settings

- When the video ends, the player checks Kick immediately and restores Twitch if the stream is confirmed offline.
- Brief restarts no longer trigger repeated retries. A successful restart gets a fresh retry budget after 30 seconds.
- Saving or removing a channel match now reads the latest settings first, reducing the risk of overwriting changes made in another tab.

No new userscript permissions are required. The player controls and quality preferences are unchanged.
