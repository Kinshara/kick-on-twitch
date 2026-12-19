# Kick on Twitch 3.9.7

This patch fixes disappearing controls and unexpected switches back to Twitch.

- Playback starts with your saved sound settings when permitted. If the browser blocks audio, video starts muted without an extra click or a change to your saved settings.
- The new Stack icon pairs a lime video player with a purple chat bubble.
- The channel editor and source toggle return when Twitch replaces the player during page load. Switching back restores the previous Twitch mute and playback state.
- Switching channels or selecting **Use Twitch** cancels pending playback retries and ignores late results.
- A temporary Kick API failure leaves a working stream playing. A confirmed offline response still switches back to Twitch.
- A slider adjustment can no longer overwrite a mute click that immediately follows it.
- The HLS loader now handles extensionless binary requests, cancels pending transfers during teardown and validates the final HTTPS destination before accepting a response.

Existing channel mappings and volume settings use the same storage keys. No new userscript permissions are required.
