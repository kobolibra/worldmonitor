# Bloomberg Live - macOS app

A native `WKWebView` window around
<https://kobolibra.github.io/worldmonitor/>.

## Why not Electron

Electron would ship an entire copy of Chromium to display a page that WebKit,
already present on every Mac, renders perfectly well. That is roughly 100 MB on
disk and several hundred MB of resident memory for a wrapper. This bundle is a
few hundred kilobytes, uses the system WebKit, and has no third party code in
it at all.

## Build

```sh
./macos/build.sh
```

Needs the Xcode command line tools and nothing else. Produces a universal
(arm64 + x86_64) binary, so one download works on both Apple Silicon and Intel
Macs.

CI runs the same script. There is no Xcode project, deliberately: the app is
a few Swift files, one plist and a generated icon, and a `.pbxproj` would be more
lines of unreviewable generated XML than the app itself.

## The parts a naive wrapper gets wrong

| Concern | Handling |
| --- | --- |
| Autoplay | `mediaTypesRequiringUserActionForPlayback = []`. Otherwise the stream waits for a click. |
| Fullscreen button does nothing | Element fullscreen is **off by default** in WKWebView on macOS. Turned on via `isElementFullscreenEnabled`, with a KVC fallback below macOS 12.3. |
| Display sleeps mid stream | `beginActivity(.idleDisplaySleepDisabled)`, with the token retained for the app's lifetime. |
| Saved preferences | The default `WKWebsiteDataStore` is persistent, so the page's stored source, quality and volume survive relaunch. |
| No keyboard shortcuts | The bundle has no nib, so the main menu is built in code. Without it even Command Q does not exist. |
| White flash on launch | Dark window background plus `underPageBackgroundColor`. |
| Window forgets its size | `setFrameUsingName` then `setFrameAutosaveName`, centring only when there is nothing to restore. |
| Picture boxed in by chrome | The window is held to the feed's aspect ratio and the page's bars float over the picture, fading after a few idle seconds together with the traffic lights. Zoom keeps the shape too. |
| Web menus on a Mac | The page reports its source and quality entries and where its button is; the shell pops a real `NSMenu` upwards from it, in two titled sections, with checkmarks, right-aligned details and ⌘1–⌘5, aligned to the button's nearer edge. The page learns what it may ask for through `window.__bbgShellVersion` (3), injected at document start. |
| WebKit's right-click menu | Replaced with the window's own: play, mute, back to live, source, picture in picture, keep on top, full screen, signal details. The Dock icon gets play/pause and the sources. |
| Window cannot be dragged | WKWebView swallows every mouse down. The top 52 pt strip moves the window and honours the title bar double-click setting. |
| Media keys go to Music | `MPNowPlayingInfoCenter` and `MPRemoteCommandCenter`, so the play key, AirPods and Control Center control this channel. |
| Offline launch shows a black window | A native overlay explains the failure, retries on a timer and whenever `NWPathMonitor` sees the network return. A crashed web content process reloads. |
| Display never sleeps | The idle-sleep assertion is held only while the native picture is playing, not while it is paused. |

## Shortcuts

| Key | Action |
| --- | --- |
| Space | Play or pause |
| ⌘L | Back to live |
| ↑ / ↓, ⌘↑ / ⌘↓ | Volume |
| M, ⌥⌘↓ | Mute |
| ⌘1 to ⌘5 | Switch source |
| ⌘I or I | Signal details |
| F, ⌃⌘F | Full screen |
| P, ⌥⌘P | Picture in picture |
| ⌥⌘T | Keep the window above others |
| S | Source and quality menu |

## Gatekeeper

The build is **ad hoc signed, not notarised**. Notarisation needs a paid Apple
Developer account, so the first launch will be refused with "cannot be opened
because Apple cannot check it for malicious software".

To get past it, either:

- **Right click the app, choose Open, then confirm.** Control click works too.
  A plain double click will not offer the option.
- Or clear the download quarantine flag:

  ```sh
  xattr -dr com.apple.quarantine "/Applications/Bloomberg Live.app"
  ```

This is only needed once per install.
