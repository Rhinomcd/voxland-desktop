# Phoenix voice shortcuts

## Sub-features

Focused shortcuts for mute, deafen and disconnect on x86-64 Linux.

## How to get to it (user POV)

Use an isolated test account with Phoenix and Sunbird. In **Settings > Sunbird > Plugins > + File**, select `phoenix/voxland-voice.js` and review its `discord-write` permission. The Electron launch script does not run Phoenix.

## Driving it with Vite+

Run `vp test src/phoenix` for synthetic key presses, binding changes and a rejected voice action. For a live check, use a test call with a silent input and no other participants. Focus Discord. Press Ctrl+Alt+M twice and verify the mic indicator changes and returns. Repeat with Ctrl+Alt+D for deafen. Type Ctrl+Shift+8 for disconnect. Verify no warnings pile up, pause for half a second, then press it and verify the call ends.

## Gotchas

Use an authorized test call only. Capture only the control state, with no account details. Confirm a removed binding stops responding. Remove the plugin after the check. A test double cannot prove a call changed.
