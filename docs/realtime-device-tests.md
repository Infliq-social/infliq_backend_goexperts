# Realtime device test matrix

Not run yet. Calls and push need a development build (`eas build --profile development`) on physical phones. Expo Go can test messaging only.

| Check | iOS 16+ | Android 8 / 13 / 14+ |
| --- | --- | --- |
| Two dev accounts (Alice, Bob) exchange text | | |
| Photo, video and voice message, then open on the other phone | | |
| Delivered and read ticks, typing, online and last seen | | |
| Send with airplane mode on, then off: the message arrives once | | |
| Block stops messages and calls both ways | | |
| Message notification while the app is backgrounded | | |
| Voice call and video call on Wi-Fi | | |
| Mute, speaker, camera switch, decline, cancel, busy | | |
| Incoming call while the app is backgrounded and after it was swiped away | | |
| Wi-Fi to cellular during a call | | |
| Call still connects when one phone is on a network that blocks peer-to-peer (needs TURN) | | |

Before the killed-app rows can pass: set `APNS_*` and `FCM_SERVICE_ACCOUNT_PATH`, upload an APNs VoIP key, add `google-services.json`, and run coturn with the same `TURN_SECRET` on a public host (`TURN_URLS`). `USE_FULL_SCREEN_INTENT` needs a Play Console declaration.
