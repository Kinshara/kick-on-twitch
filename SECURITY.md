# Security Policy

## Reporting a Vulnerability

Please [report a vulnerability privately](https://github.com/Kinshara/kick-on-twitch/security/advisories/new). Avoid posting security details in public issues.

Include the script version, browser, userscript manager, observed behaviour and impact. Remove signed playback URLs, request headers, tokens, cookies and personal information from logs and screenshots.

## Release checks

- Run `node --check kick-on-twitch.user.js` and `node --test`. Test the candidate with Tampermonkey and Violentmonkey before publication.
- When changing hls.js, compare the exact CDN file with the npm package, then update the `@resource` URL, integrity fragment, runtime SHA-256 pin and expected library version together. The library executes in the Twitch page context.
- Use a verified squash merge into `main`. Create a draft release at that commit and attach `kick-on-twitch.user.js` before publishing. Verify the asset digest against the tested script. Immutable releases lock the tag and assets at publication.
