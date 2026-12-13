# Android TV / tablet wrapper

A thin WebView shell that opens the self-hosted Scoreline app full screen, so a TV
remote's D-pad moves focus through the page instead of steering a browser's pointer.
Built for the LAN deployment (see the repo README's self-hosting section): one
constant decides where it points.

## Pointing it at your server

`app/src/main/java/sbs/scoreline/tv/MainActivity.java`:

```java
private static final String HOME_URL = "http://192.168.1.32:5188/";
```

Change the address to wherever the self-hosted deployment answers on your LAN.
Plain HTTP is expected: the manifest sets `android:usesCleartextTraffic="true"`
because a LAN address carries no certificate.

## Building

Requires a JDK (17 for the current build config) and an Android SDK
(`local.properties` with `sdk.dir=...` is gitignored - create it on your machine):

```bash
./gradlew assembleRelease
# output: app/build/outputs/apk/release/app-release.apk (debug-signed, sideload-only)
```

## Installing over ADB

```bash
adb connect <device-ip>:5555          # or plug in over USB and accept the prompt
adb install -r app/build/outputs/apk/release/app-release.apk
adb shell am start -n sbs.scoreline.tv/.MainActivity
```

The release build is signed with the debug keystore on purpose - it is sideloaded
over ADB, never published.

## What the shell does besides loading the page

- Back key is offered to the page as an Escape keydown first, so the site's own
  back order (close menu, leave match) runs before the app falls back to history.
- External channels (the second source's one-segment play links) are intercepted:
  the play page is fetched with autostart patched in, because the remote cannot
  press the in-page play button.
- A page left open reloads itself after an hour, so a redeploy of the server is
  picked up without touching the TV.
- If the server cannot be reached, a full-screen retry notice appears (click OK
  or press the remote's OK to retry).

UA carries a `ScorelineTV/1.0` tag; the site's TV Mode uses it.
