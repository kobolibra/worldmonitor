import AVFoundation
import AVKit
import Cocoa
import Network
import WebKit

// The page is loaded from the network rather than bundled. The app is useless
// without a connection anyway, and this way every later fix to index.html
// reaches the desktop with no rebuild and no reinstall.
let homeURL = URL(string: "https://kobolibra.github.io/worldmonitor/")!
let homeHost = "kobolibra.github.io"

/// Remembered across launches: whether the viewer has handed the picture back
/// to the page's own hls.js instead of AVFoundation.
let engineDefaultsKey = "BBGUseWebDecoder"
/// Remembered across launches: whether the main window floats over others.
let floatDefaultsKey = "BBGFloatOnTop"
/// Remembered across launches: whether the market clocks are shown.
let clocksDefaultsKey = "BBGHideClocks"
/// What the page is told this shell can do. 2: native source and quality
/// menus. 3: both in one menu, in sections, aligned to either end.
let shellVersion = 3

/// A menu key equivalent for one of the arrow keys.
private func arrowKey(_ code: Int) -> String {
	String(Character(UnicodeScalar(UInt16(code))!))
}

/// Black, the colour of the letterbox the feed is mastered against, so the
/// window behind the page, the page and the edges of the picture are one tone.
let backdrop = NSColor.black

/// Escape a string for embedding inside a JavaScript double-quoted literal.
private func jsQuote(_ s: String) -> String {
	var out = ""
	out.reserveCapacity(s.count + 16)
	for ch in s.unicodeScalars {
		switch ch {
		case "\\": out += "\\\\"
		case "\"": out += "\\\""
		case "\n": out += "\\n"
		case "\r": out += "\\r"
		case "\u{2028}": out += "\\u2028"
		case "\u{2029}": out += "\\u2029"
		default: out.unicodeScalars.append(ch)
		}
	}
	return "\"" + out + "\""
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSMenuDelegate,
	NSMenuItemValidation, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler
{

	private var window: NSWindow!
	private var web: ShellWebView!

	// MARK: Window chrome
	//
	// The picture is the window: the frame is held to the feed's aspect ratio
	// and the page's chrome stands on it. These are the native halves of that -
	// the window buttons that fade with the page's chrome, the menus the page
	// asks for, and the overlay for a page that could not load.
	private var overlay: ConnectionOverlay!
	private var chromeVisible = true
	private var hideClocks = UserDefaults.standard.bool(forKey: clocksDefaultsKey)
	private var aspect = NSSize(width: 16, height: 9)
	private var titleObserver: NSKeyValueObservation?
	private var pathMonitor: NWPathMonitor?
	private var retryTimer: Timer?
	private var pageLoaded = false
	private var floatOnTop = UserDefaults.standard.bool(forKey: floatDefaultsKey)

	// MARK: Menus fed by the page
	private var sourceMenu: NSMenu!
	private var sources: [(id: String, name: String)] = []
	private var currentSource: String?
	private let nowPlaying = NowPlaying()

	// Held for the lifetime of the app. Releasing this token re-enables idle
	// display sleep, so it must not be a local.
	private var awakeToken: NSObjectProtocol?

	// MARK: The engine
	//
	// Two decoders can draw this page's picture: AVFoundation, in a layer under
	// the web view, and hls.js, inside it. On paper the first one wins on every
	// count - hardware decoding, no remuxing in JavaScript, no CORS check, HEVC
	// support - and paper has now been wrong about this app three times running.
	//
	// So the app stops arguing and carries a switch. Two seconds of watching
	// settles what an afternoon of reasoning did not, and the answer no longer
	// costs a build each time it is asked.
	private var useWebDecoder = UserDefaults.standard.bool(forKey: engineDefaultsKey)
	private var engineItem: NSMenuItem?

	// MARK: Native playback state
	//
	// WKWebView is WebKit, so hls.js works here - but it works the hard way.
	// Every segment is fetched in JavaScript, remuxed to fragmented MP4 in
	// JavaScript, and pushed through Media Source Extensions, which also means a
	// CORS check on the manifest and no HEVC at all. AVPlayer does none of that:
	// it hands the bytes straight to the hardware decoder, performs no CORS
	// check, and speaks HLS natively. It is the same pipeline QuickTime and
	// Safari's own video element use.
	//
	// So the picture is drawn by an AVPlayerLayer in a view underneath the web
	// view, and the web view is made transparent so the page's header, clocks,
	// menus and rail float over it. The page measures its own stage and sends
	// the rectangle across, because it is the only side that knows where the
	// picture belongs between the two bars.
	private var videoView: NSView!
	private var playerLayer: AVPlayerLayer?
	private var player: AVPlayer?
	private var item: AVPlayerItem?
	private var pipWindow: NSPanel?
	private var pipView: AVPlayerView?
	private var statsTimer: Timer?
	private var stageRect: CGRect = .zero
	private var muted = false
	private var everPlayed = false
	private var startupBeganAt = 0.0
	private var lastProgressAt = 0.0
	private var lastStatsAt = 0.0
	private var stallObserver: NSObjectProtocol?
	private var displayObserver: NSKeyValueObservation?
	private var stalled = false
	private var settlingSince: Double?
	private var bufferingShown = false
	private var seekingToLive = false
	private var lastTickAt = 0.0
	private var lastPosition = Double.nan
	private var healthySince: Double?
	private var sourceGeneration = UUID()
	private var webSession: Int?
	private var failures = 0
	private var sentTracks = false

	// MARK: The ladder
	//
	// The master playlist for the current feed, plus the individual media
	// playlist each rung is served from. Keeping the per-rung URLs is what makes
	// a picked quality mean anything here - see applyRequestedLevel.
	private var masterURL: URL?
	private var variantURLs: [Int: URL] = [:]
	/// The BANDWIDTH each rung declares, kept for the same reason its URL is:
	/// once a rung's own playlist is open, the master's declaration is the only
	/// surviving account of what that picture costs. See videoBitrate.
	private var variantBitrates: [Int: Int] = [:]
	/// What the page asked for: a height, or 0 for automatic.
	private var requestedHeight = 0
	/// Which rung's own playlist is currently open, or 0 for the master.
	private var pinnedHeight = 0

	// AVPlayer refills its own media buffer. The governor only controls
	// catch-up rate and recovery when the previous playback position expires.
	private let governor = PlaybackGovernor()
	private var userPaused = false

	private var targetOffset: Double { governor.tuning.targetOffset }
	/// A feed that has produced nothing at all by now is not going to.
	private let startupDeadline = 20.0
	/// A wall clock difference larger than this is not a latency, it is a clock
	/// disagreement or a feed republishing an archive, and reporting it as one
	/// would be worse than reporting nothing.
	private let latencyCeiling = 600.0

	func applicationDidFinishLaunching(_ note: Notification) {
		buildMenuBar()
		buildWebView()
		buildWindow()
		setAwake(true)

		// When the PiP window is closed by the user (not by the toggle),
		// restore the in-app picture.
		NotificationCenter.default.addObserver(
			self,
			selector: #selector(pipWindowWillClose(_:)),
			name: NSWindow.willCloseNotification,
			object: nil)

		// The keyboard's play key, AirPods and Control Center all route
		// through the page, so they mean exactly what Space means there.
		nowPlaying.onToggle = { [weak self] in self?.pageCommand("play") }
		nowPlaying.onPlay = { [weak self] in
			guard let self = self else { return }
			if self.player == nil || self.userPaused { self.pageCommand("play") }
		}
		nowPlaying.onPause = { [weak self] in
			guard let self = self else { return }
			if self.player == nil || !self.userPaused { self.pageCommand("play") }
		}
		nowPlaying.register()

		watchNetwork()
		overlay.showLoading()
		web.load(URLRequest(url: homeURL))
	}

	func applicationWillTerminate(_ note: Notification) {
		nowPlaying.clear()
	}

	// MARK: - Web view

	private func buildWebView() {
		let cfg = WKWebViewConfiguration()

		// Without this the stream will not start until the user clicks, which
		// defeats the point of a dedicated app.
		cfg.mediaTypesRequiringUserActionForPlayback = []
		cfg.allowsAirPlayForMediaPlayback = true

		// Element fullscreen is off by default in WKWebView on macOS. This is
		// what the video's own control uses, so it stays enabled.
		if #available(macOS 12.3, *) {
			cfg.preferences.isElementFullscreenEnabled = true
		} else {
			cfg.preferences.setValue(true, forKey: "fullScreenEnabled")
		}

		// What a person means by fullscreen on a desktop is the window filling
		// the display, and a web view cannot resize the window it lives in.
		// Expanding an element inside the window is a different thing entirely:
		// the bars vanish and the window stays exactly where it was, which is
		// precisely the confusing half-result the page's own button produced.
		// So the page asks the shell over this channel, and the shell does what
		// the green button does.
		cfg.userContentController.add(self, name: "bbgFullscreen")
		// The second channel: everything to do with playback.
		cfg.userContentController.add(self, name: "bbgPlayer")
		// Before the page's own scripts run, so its first layout already knows
		// which menus this shell will draw for it.
		cfg.userContentController.addUserScript(WKUserScript(
			source: "window.__bbgShellVersion=\(shellVersion);",
			injectionTime: .atDocumentStart, forMainFrameOnly: true))

		// WebKit blocks the navigation on a Safe Browsing lookup before it will
		// paint. The destination here is a static file in our own repository,
		// so the check protects against nothing, while the lookup itself has to
		// reach a service that is slow or unreachable on the networks this app
		// runs on. Turning it off removes a round trip from every launch.
		cfg.preferences.isFraudulentWebsiteWarningEnabled = false

		// The default data store is persistent, which is what keeps the page's
		// stored source, quality and volume across launches - and what lets the
		// second launch reuse the cached copy of hls.js instead of refetching it.
		cfg.websiteDataStore = .default()

		web = ShellWebView(frame: .zero, configuration: cfg)
		web.navigationDelegate = self
		web.uiDelegate = self
		web.allowsBackForwardNavigationGestures = false
		web.allowsMagnification = false
		web.contextMenuProvider = { [weak self] in self?.pictureMenu() }
		web.onContextMenuClosed = { [weak self] in self?.pageCommand("hold", false) }

		// The web view has to be see-through, or it would paint over the picture
		// underneath it. The backdrop moves to the container view instead.
		//
		// The page itself is only transparent while a native player owns the
		// picture: without one it paints its own opaque background, so this is
		// safe either way.
		if #available(macOS 12.0, *) {
			web.underPageBackgroundColor = .clear
		}
		// The public property above sets the colour behind the page, but the view
		// still fills its own bounds opaquely first. This key is the long-standing
		// way to stop that, and there is no public equivalent.
		web.setValue(false, forKey: "drawsBackground")
	}

	// MARK: - Messages from the page

	func userContentController(
		_ controller: WKUserContentController, didReceive message: WKScriptMessage
	) {
		if message.name == "bbgFullscreen" {
			window.toggleFullScreen(nil)
			return
		}
		guard message.name == "bbgPlayer",
			let text = message.body as? String,
			let data = text.data(using: .utf8),
			let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
		else { return }
		handle(o)
	}

	private func handle(_ o: [String: Any]) {
		let a = (o["a"] as? String) ?? ""
		switch a {
		case "play":
			webSession = o["session"] as? Int
			startNative(
				url: (o["url"] as? String) ?? "",
				startMuted: (o["muted"] as? Bool) ?? false,
				volume: o["volume"] as? Double)
		case "stop":
			releasePlayer()
		case "rect":
			let x = (o["x"] as? Double) ?? 0
			let y = (o["y"] as? Double) ?? 0
			let w = (o["w"] as? Double) ?? 0
			let h = (o["h"] as? Double) ?? 0
			// A web view measures from the top left and AppKit from the bottom
			// left. Getting this wrong does not look wrong - it looks like the
			// picture is merely in the wrong place - so it is done in one line,
			// here, and nowhere else. Points, not pixels: a WKWebView's CSS pixel
			// is one point, and AppKit handles the backing scale itself.
			let host = window?.contentView?.bounds.height ?? 0
			stageRect = CGRect(x: x, y: host - (y + h), width: w, height: h)
			applyRect()
		case "mute":
			setMuted((o["on"] as? Bool) ?? false)
		case "toggle":
			toggleByViewer()
		case "live":
			jumpToLive()
		case "level":
			applyLevel((o["h"] as? Int) ?? Int((o["h"] as? Double) ?? -1))
		case "volume":
			if let v = o["v"] as? Double { player?.volume = Float(max(0, min(1, v))) }
		case "pip":
			togglePiP()
		case "chrome":
			applyChrome(o)
		case "menu":
			popUpPageMenu(o)
		case "sources":
			applySources(o)
		default:
			break
		}
	}

	// MARK: - Chrome reported by the page

	/// The page's chrome is showing or hidden.
	private func applyChrome(_ o: [String: Any]) {
		let visible = (o["visible"] as? Bool) ?? true
		let changed = visible != chromeVisible
		chromeVisible = visible
		if changed { fadeWindowButtons(visible) }
	}

	// MARK: - Menus the page asks for

	/// The source and quality menu, as a real menu.
	///
	/// The page describes the entries - as one list, or as sections each with
	/// a title - and where its button is. The menu opens upwards from the top
	/// of the button, because the button sits at the bottom of the window and
	/// a menu that opened downwards would run off it, and it lines up with
	/// whichever end of the button is nearer the window's edge.
	private func popUpPageMenu(_ o: [String: Any]) {
		var sections: [(title: String?, kind: String, items: [[String: Any]])] = []
		if let list = o["sections"] as? [[String: Any]] {
			for section in list {
				guard let kind = section["kind"] as? String,
					let items = section["items"] as? [[String: Any]], !items.isEmpty else { continue }
				sections.append((title: section["title"] as? String, kind: kind, items: items))
			}
		} else if let kind = o["kind"] as? String, let items = o["items"] as? [[String: Any]], !items.isEmpty {
			sections.append((title: nil, kind: kind, items: items))
		}
		guard !sections.isEmpty, let x = o["x"] as? Double, let y = o["y"] as? Double,
			let host = window.contentView
		else {
			pageCommand("hold", false)
			return
		}
		let width = (o["w"] as? Double) ?? 0
		let menu = NSMenu(title: "")
		menu.autoenablesItems = false
		menu.delegate = self
		let detailColumn = AppDelegate.detailColumn(for: sections.flatMap { $0.items })
		for (index, section) in sections.enumerated() {
			if index > 0 { menu.addItem(.separator()) }
			if let title = section.title, !title.isEmpty, sections.count > 1 {
				menu.addItem(AppDelegate.sectionHeader(title))
			}
			for entry in section.items {
				guard let id = entry["id"] as? String, let title = entry["title"] as? String else { continue }
				let item = NSMenuItem(title: title, action: #selector(pageMenuChose(_:)), keyEquivalent: "")
				item.target = self
				item.representedObject = "\(section.kind):\(id)"
				item.state = (entry["checked"] as? Bool) == true ? .on : .off
				if let detail = entry["detail"] as? String, !detail.isEmpty {
					item.attributedTitle = AppDelegate.menuTitle(title, detail: detail, column: detailColumn)
				}
				if let key = entry["key"] as? String, !key.isEmpty {
					item.keyEquivalent = key
					item.keyEquivalentModifierMask = [.command]
				}
				menu.addItem(item)
			}
		}
		// The page measures from the top left, AppKit from the bottom left. A
		// nil positioning item puts the menu's top left corner at the point, so
		// adding the menu's own height lifts it clear of the button.
		let buttonLeft = CGFloat(x), buttonWidth = CGFloat(width)
		let buttonTop: CGFloat = host.bounds.height - CGFloat(y)
		let size = menu.size
		let left: CGFloat = (o["align"] as? String) == "right"
			? buttonLeft + buttonWidth - size.width + 6
			: buttonLeft - 10
		let point = NSPoint(x: max(4, min(left, host.bounds.width - size.width - 4)),
							y: buttonTop + 6 + size.height)
		menu.popUp(positioning: nil, at: point, in: host)
	}

	/// A section title in a menu, in the system's own style where it has one.
	private static func sectionHeader(_ title: String) -> NSMenuItem {
		if #available(macOS 14.0, *) {
			return NSMenuItem.sectionHeader(title: title)
		}
		let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
		item.isEnabled = false
		item.attributedTitle = NSAttributedString(string: title, attributes: [
			.font: NSFont.systemFont(ofSize: NSFont.smallSystemFontSize, weight: .semibold),
			.foregroundColor: NSColor.secondaryLabelColor,
		])
		return item
	}

	@objc private func pageMenuChose(_ sender: NSMenuItem) {
		guard let pick = sender.representedObject as? String else { return }
		pageCommand("pick", pick)
	}

	/// Where the right-aligned detail column starts: far enough right for the
	/// longest title, so details line up like the shortcuts in a menu do.
	private static func detailColumn(for list: [[String: Any]]) -> CGFloat {
		let font = NSFont.menuFont(ofSize: 0)
		var widest: CGFloat = 0
		for entry in list {
			let title = (entry["title"] as? String) ?? ""
			let detail = (entry["detail"] as? String) ?? ""
			let w = (title as NSString).size(withAttributes: [.font: font]).width +
				(detail as NSString).size(withAttributes: [.font: font]).width
			widest = max(widest, w)
		}
		return max(180, widest + 40)
	}

	private static func menuTitle(_ title: String, detail: String, column: CGFloat) -> NSAttributedString {
		let font = NSFont.menuFont(ofSize: 0)
		let style = NSMutableParagraphStyle()
		style.tabStops = [NSTextTab(textAlignment: .right, location: column)]
		let text = NSMutableAttributedString(string: title, attributes: [.font: font, .paragraphStyle: style])
		text.append(NSAttributedString(string: "\t" + detail, attributes: [
			.font: font, .paragraphStyle: style, .foregroundColor: NSColor.secondaryLabelColor,
		]))
		return text
	}

	// While a menu is up the page must not fade its chrome out from under it.
	func menuWillOpen(_ menu: NSMenu) { pageCommand("hold", true) }
	func menuDidClose(_ menu: NSMenu) { pageCommand("hold", false) }

	/// The right-click menu on the picture: what the window can do, rather than
	/// WebKit's Reload and Inspect Element.
	private func pictureMenu() -> NSMenu {
		pageCommand("hold", true)
		let menu = NSMenu(title: "")
		func add(_ title: String, _ action: Selector, on: Bool = false, enabled: Bool = true) {
			let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
			item.target = self
			item.state = on ? .on : .off
			item.isEnabled = enabled
			menu.addItem(item)
		}
		let paused = player != nil && userPaused
		add(player == nil ? "\u{64ad}\u{653e}/\u{6682}\u{505c}" : paused ? "\u{64ad}\u{653e}" : "\u{6682}\u{505c}", #selector(menuPlayPause))
		add(player != nil && muted ? "\u{53d6}\u{6d88}\u{9759}\u{97f3}" : "\u{9759}\u{97f3}", #selector(menuMute))
		add("\u{56de}\u{5230}\u{76f4}\u{64ad}", #selector(menuLive))
		menu.addItem(.separator())
		if !sources.isEmpty {
			let holder = NSMenuItem(title: "\u{4fe1}\u{53f7}\u{6e90}", action: nil, keyEquivalent: "")
			let sub = NSMenu(title: "\u{4fe1}\u{53f7}\u{6e90}")
			for source in sources {
				let entry = NSMenuItem(title: source.name, action: #selector(menuSelectSource(_:)), keyEquivalent: "")
				entry.target = self
				entry.representedObject = source.id
				entry.state = source.id == currentSource ? .on : .off
				sub.addItem(entry)
			}
			holder.submenu = sub
			menu.addItem(holder)
			menu.addItem(.separator())
		}
		add("\u{753b}\u{4e2d}\u{753b}", #selector(togglePiP), on: pipWindow != nil, enabled: player != nil)
		add("\u{4fdd}\u{6301}\u{5728}\u{6700}\u{524d}\u{9762}", #selector(toggleFloat), on: floatOnTop)
		add(window.styleMask.contains(.fullScreen) ? "\u{9000}\u{51fa}\u{5168}\u{5c4f}\u{5e55}" : "\u{8fdb}\u{5165}\u{5168}\u{5c4f}\u{5e55}", #selector(menuFullScreen))
		menu.addItem(.separator())
		add("\u{4fe1}\u{53f7}\u{8be6}\u{60c5}", #selector(menuDetails))
		return menu
	}

	/// The Dock icon's menu: the two things worth doing without the window.
	func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
		let menu = NSMenu(title: "")
		let play = NSMenuItem(title: "\u{64ad}\u{653e}/\u{6682}\u{505c}", action: #selector(menuPlayPause), keyEquivalent: "")
		play.target = self
		menu.addItem(play)
		if !sources.isEmpty {
			menu.addItem(.separator())
			for source in sources {
				let entry = NSMenuItem(title: source.name, action: #selector(menuSelectSource(_:)), keyEquivalent: "")
				entry.target = self
				entry.representedObject = source.id
				entry.state = source.id == currentSource ? .on : .off
				menu.addItem(entry)
			}
		}
		return menu
	}

	/// The traffic lights go with the bars, so a picture left alone is only a
	/// picture. In fullscreen the system already hides them.
	private func fadeWindowButtons(_ visible: Bool, animated: Bool = true) {
		guard let window = window, !window.styleMask.contains(.fullScreen) else { return }
		let buttons: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
		let views = buttons.compactMap { window.standardWindowButton($0) }
		let alpha: CGFloat = visible ? 1 : 0
		guard animated else {
			views.forEach { $0.alphaValue = alpha }
			return
		}
		NSAnimationContext.runAnimationGroup { ctx in
			ctx.duration = 0.32
			views.forEach { $0.animator().alphaValue = alpha }
		}
	}

	/// The page's list of feeds, for the menu bar and for Now Playing.
	private func applySources(_ o: [String: Any]) {
		guard let list = o["list"] as? [[String: Any]] else { return }
		sources = list.compactMap { entry -> (id: String, name: String)? in
			guard let id = entry["id"] as? String, let name = entry["name"] as? String else { return nil }
			return (id: id, name: name)
		}
		currentSource = o["current"] as? String
		rebuildSourceMenu()
		// Tell the page the menu bar now owns Command-1 to Command-9.
		web.evaluateJavaScript("window.__bbgMenuSources=true", completionHandler: nil)
		updateNowPlaying()
	}

	private var currentSourceName: String? {
		sources.first { $0.id == currentSource }?.name
	}

	/// Run one of the page's Mac commands. Everything the menu bar and the
	/// media keys can do goes this way, so it behaves the same with either
	/// decoder and the page's own state never falls out of step.
	private func pageCommand(_ name: String, _ arg: Any? = nil) {
		var argument = "null"
		if let s = arg as? String { argument = jsQuote(s) }
		else if let b = arg as? Bool { argument = b ? "true" : "false" }
		else if let i = arg as? Int { argument = String(i) }
		let js = "window.__bbgMac&&window.__bbgMac.command(\(jsQuote(name)),\(argument))"
		web.evaluateJavaScript(js, completionHandler: nil)
	}

	// MARK: - Messages to the page

	private func send(_ payload: [String: Any]) {
		var message = payload
		if let webSession = webSession { message["session"] = webSession }
		guard let web = web,
			let data = try? JSONSerialization.data(withJSONObject: message),
			let text = String(data: data, encoding: .utf8)
		else { return }
		let js = "if(window.__bbgNativeEvent)window.__bbgNativeEvent(\(jsQuote(text)));"
		web.evaluateJavaScript(js, completionHandler: nil)
	}

	// MARK: - Native playback

	/// A new feed. Everything about the previous one - its ladder, its pinned
	/// rung - stops applying here.
	private func startNative(url: String, startMuted: Bool, volume: Double?) {
		// The viewer has taken the picture back. Declining here is all it takes:
		// the page treats a fallback as final and keeps playing on its own.
		if useWebDecoder {
			send(["t": "fallback", "permanent": true])
			return
		}
		guard let u = URL(string: url) else {
			send(["t": "fallback"])
			return
		}
		sourceGeneration = UUID()
		masterURL = u
		variantURLs = [:]
		variantBitrates = [:]
		pinnedHeight = 0
		sentTracks = false
		failures = 0
		// requestedHeight deliberately survives: a quality the viewer chose is a
		// standing preference, not something to forget because they changed feed.
		let initialVolume = volume.flatMap { $0.isFinite ? Float(min(1, max(0, $0))) : nil }
		open(u, startMuted: startMuted, preservePause: false, initialVolume: initialVolume)
		fetchVariants(u)
	}

	/// Point the player at one playlist - the master, or a single rung's own.
	private func open(_ u: URL, startMuted: Bool, preservePause: Bool = true, initialVolume: Float? = nil) {
		let startPaused = preservePause && userPaused
		let volume = initialVolume ?? player?.volume ?? 1
		releasePlayer(keepFloatingWindow: true)

		muted = startMuted
		everPlayed = false
		lastProgressAt = ProcessInfo.processInfo.systemUptime
		lastTickAt = lastProgressAt
		startupBeganAt = lastProgressAt
		lastStatsAt = 0
		lastPosition = .nan
		stalled = false
		settlingSince = nil
		bufferingShown = false
		seekingToLive = false
		healthySince = nil
		userPaused = startPaused
		governor.reset()

		let playerItem = NativeLivePlayback.makeItem(url: u, target: targetOffset)

		// If a height was picked but this playlist is the master - because the
		// ladder has not been read yet - a ceiling is at least better than
		// nothing until applyRequestedLevel can do the real thing.
		if requestedHeight > 0, pinnedHeight == 0 {
			playerItem.preferredMaximumResolution =
				CGSize(width: 0, height: CGFloat(requestedHeight))
		}

		let p = NativeLivePlayback.makePlayer(item: playerItem)
		p.isMuted = muted
		p.volume = volume

		let layer = AVPlayerLayer(player: p)
		// Never crop. The graphics package on this channel lives at the edges of
		// the frame: filling the box would cut off the ticker and the news band.
		layer.videoGravity = .resizeAspect
		// Black, not clear. When AVPlayerLayer briefly cannot supply a frame
		// during a display-link transition it shows its background colour.
		// Clear shows the window backdrop, producing a visible flicker.
		// Black is indistinguishable from the letterbox and far less jarring.
		layer.backgroundColor = NSColor.black.cgColor
		videoView.layer?.sublayers?.forEach { $0.removeFromSuperlayer() }
		videoView.layer?.addSublayer(layer)

		player = p
		item = playerItem
		playerLayer = layer
		pipView?.player = p
		videoView.isHidden = pipWindow != nil
		if pipWindow != nil { send(["t": "pip", "on": true]) }
		applyBackingScale()
		applyRect()

		send(["t": "loading", "msg": "\u{6b63}\u{5728}\u{8fde}\u{63a5} Bloomberg \u{76f4}\u{64ad}\u{2026}"])
		// Play immediately. The offset was declared above before the first frame
		// exists, so the framework positions the playhead correctly from the
		// start - no deferred play(), no reposition after the fact, no hitch.
		startStats(for: playerItem, layer: layer)
		if !userPaused { p.play() }
	}

	private func releasePlayer(keepFloatingWindow: Bool = false) {
		if !keepFloatingWindow { pipWindow?.close() }
		pipView?.player = nil
		stopStats()
		player?.pause()
		playerLayer?.removeFromSuperlayer()
		playerLayer = nil
		player = nil
		item = nil
		videoView?.isHidden = true
		userPaused = false
		governor.reset()
		// With no native player the page's own decoder may be playing, and
		// nothing here can tell whether it is paused; staying awake is the
		// safe side of that.
		setAwake(true)
	}

	private func setMuted(_ on: Bool) {
		muted = on
		player?.isMuted = on
	}

	/// A click during automatic buffering still means pause.
	private func toggleByViewer() {
		guard let p = player, let it = item else { return }
		userPaused.toggle()
		if userPaused {
			p.pause()
		} else if !seekingToLive && NativeLivePlayback.Timeline(item: it).expired {
			if !seekToLive(p, item: it) { p.play() }
		} else {
			p.play()
		}
	}

	private func jumpToLive() {
		guard let it = item, let p = player, NativeLivePlayback.canSeekToLive(it) else { return }
		governor.reset()
		userPaused = false
		seekToLive(p, item: it)
	}

	@discardableResult
	private func seekToLive(_ player: AVPlayer, item: AVPlayerItem) -> Bool {
		guard NativeLivePlayback.canSeekToLive(item), !seekingToLive else { return false }
		seekingToLive = true
		lastProgressAt = ProcessInfo.processInfo.systemUptime
		player.seek(to: .positiveInfinity) { [weak self, weak player] _ in
			DispatchQueue.main.async {
				guard let self = self, self.player === player else { return }
				self.seekingToLive = false
			}
		}
		player.play()
		return true
	}

	// MARK: - Quality

	/// A picked height, or -1 for automatic.
	private func applyLevel(_ h: Int) {
		requestedHeight = h > 0 ? h : 0
		applyRequestedLevel()
	}

	/// Honour the current pick.
	///
	/// The obvious route is preferredMaximumResolution, and it is not enough.
	/// That property is a ceiling, AVFoundation publishes no floor to go with
	/// it, and so a 1080p pick forbids nothing at all below 1080p: the adaptive
	/// logic remains free to sit on the bottom rung and be entirely compliant.
	///
	/// So the pick is enforced one level down instead. A master playlist names a
	/// separate media playlist for every rung; opening the chosen rung's own
	/// playlist gives the player a ladder with a single step on it, and there is
	/// no lower rung in existence to fall to. Automatic reopens the master and
	/// adapts across all of them as before.
	///
	/// Android has always worked this way - it constrains setMinVideoSize and
	/// setMaxVideoSize to the same height, which leaves one eligible track - so
	/// this also brings the two ends into agreement.
	///
	/// It brings one difference with it, though, and that difference was a bug.
	/// ExoPlayer keeps an escape hatch: when no track satisfies the constraints
	/// it plays something rather than nothing. A single-rung playlist has no
	/// such hatch, so a pinned rung the network cannot sustain used to sit and
	/// starve until the feed was unwatchable, while the same pick on a television
	/// quietly degraded. The governor now supplies the hatch: a pin that has
	/// starved for pinnedDegradeAfter seconds is dropped back to the master with
	/// the height kept as a ceiling. Changing rungs still costs a short
	/// reconnect, because it is a different URL.
	private func applyRequestedLevel() {
		guard let it = item else { return }

		if requestedHeight > 0 {
			if let variant = variantURLs[requestedHeight] {
				if pinnedHeight == requestedHeight { return }
				pinnedHeight = requestedHeight
				open(variant, startMuted: muted)
			} else {
				// The ladder has not arrived, or this feed has no such rung.
				// A ceiling is the only instrument available.
				it.preferredMaximumResolution =
					CGSize(width: 0, height: CGFloat(requestedHeight))
			}
			return
		}

		if pinnedHeight != 0, let master = masterURL {
			pinnedHeight = 0
			open(master, startMuted: muted)
			return
		}
		it.preferredMaximumResolution = .zero
		it.preferredPeakBitRate = 0
	}

	/// Give up on a pinned rung, keeping the height as a ceiling.
	///
	/// The ladder is forgotten along with the pin so that nothing re-pins from
	/// it, which is the same precaution reportError takes for the same reason.
	/// requestedHeight survives, so open() applies it as a ceiling and the
	/// viewer's pick still means as much as AVFoundation can be made to honour.
	private func degradeFromPin() {
		guard pinnedHeight != 0, let master = masterURL else { return }
		pinnedHeight = 0
		variantURLs = [:]
		variantBitrates = [:]
		open(master, startMuted: muted)
	}

	// MARK: - The variant ladder
	//
	// Read out of the master playlist directly, with URLSession and a few lines
	// of parsing.
	//
	// AVFoundation does expose the rungs as AVAsset.variants, but that property
	// only exists on macOS 13 while this app deploys back to 11.0, it means an
	// async property load - structured concurrency inside a plain two-target
	// swiftc invocation with no Xcode project behind it - and it does not hand
	// back the per-rung URL that the pinning above depends on. A master playlist
	// is a text file with one line of attributes and one line of address per
	// rung. Parsing it needs no availability check and gives us both.

	private func fetchVariants(_ url: URL) {
		let generation = sourceGeneration
		var request = URLRequest(url: url)
		request.timeoutInterval = 10
		let task = URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
			guard let data = data,
				let text = String(data: data, encoding: .utf8)
			else { return }
			let parsed = AppDelegate.parseMaster(text)
			if parsed.isEmpty { return }

			// Resolve each rung's address against the URL the playlist actually
			// came from, not the one that was asked for.
			//
			// These feeds are published on bloomberg.com and redirect to a CDN,
			// and the addresses inside a playlist are relative to wherever the
			// file landed. Resolving them against the request URL yields
			// perfectly plausible addresses on the wrong host, every one of them
			// a 404. Nothing about that failure names its cause: the player just
			// cannot open the rung, fails twice, and the whole native path is
			// handed back to hls.js.
			let base = response?.url ?? url

			// One entry per height, because the page's menu is a list of heights
			// - and where a feed offers the same height at more than one
			// bitrate, the richest of them. This feed publishes 720p twice, at
			// 1.5 and 2.4 Mbps, and lists the poorer one first: keeping the
			// first occurrence meant that choosing 720p pinned the viewer to the
			// worse of the two, with no way to reach the better one at all.
			var best: [Int: (h: Int, w: Int, bps: Int, uri: String)] = [:]
			for v in parsed {
				if v.h <= 0 { continue }
				if let existing = best[v.h], existing.bps >= v.bps { continue }
				best[v.h] = v
			}

			var list: [[String: Any]] = []
			var map: [Int: URL] = [:]
			var rates: [Int: Int] = [:]
			for h in best.keys.sorted(by: >) {
				guard let v = best[h] else { continue }
				list.append(["h": v.h, "w": v.w, "bps": v.bps])
				if v.bps > 0 { rates[v.h] = v.bps }
				if let resolved = URL(string: v.uri, relativeTo: base)?.absoluteURL {
					map[v.h] = resolved
				}
			}
			if list.isEmpty { return }

			DispatchQueue.main.async {
				guard let self = self, self.sourceGeneration == generation,
					self.player != nil, !self.sentTracks else { return }
				self.sentTracks = true
				self.variantURLs = map
				self.variantBitrates = rates
				self.send(["t": "tracks", "list": list])
				// A pick restored from storage arrives before the ladder does, and
				// until now could only be applied as a ceiling. It can be done
				// properly from here.
				self.applyRequestedLevel()
			}
		}
		task.resume()
	}

	/// Every rung: its resolution and bandwidth, and the address on the line
	/// after them.
	///
	/// A media playlist carries no EXT-X-STREAM-INF lines at all, in which case
	/// this returns nothing - which is correct, and is also what happens when a
	/// pinned rung's own playlist is fetched.
	private static func parseMaster(_ text: String) -> [(h: Int, w: Int, bps: Int, uri: String)] {
		var out: [(h: Int, w: Int, bps: Int, uri: String)] = []
		var pending: (h: Int, w: Int, bps: Int)?

		for rawLine in text.components(separatedBy: .newlines) {
			let line = rawLine.trimmingCharacters(in: .whitespaces)
			if line.isEmpty { continue }

			if line.hasPrefix("#EXT-X-STREAM-INF:") {
				let attrs = String(line.dropFirst("#EXT-X-STREAM-INF:".count))
				var width = 0
				var height = 0
				var bps = 0

				// Splitting on commas is wrong in general - CODECS="a,b" contains
				// one - but every attribute needed here is unquoted, so a
				// quoted-string flag is enough to keep the pieces aligned.
				var pieces: [String] = []
				var current = ""
				var inQuotes = false
				for ch in attrs {
					if ch == "\"" {
						inQuotes = !inQuotes
						continue
					}
					if ch == ",", !inQuotes {
						pieces.append(current)
						current = ""
						continue
					}
					current.append(ch)
				}
				pieces.append(current)

				for piece in pieces {
					guard let eq = piece.firstIndex(of: "=") else { continue }
					let key = piece[piece.startIndex..<eq]
						.trimmingCharacters(in: .whitespaces).uppercased()
					let value = piece[piece.index(after: eq)...]
						.trimmingCharacters(in: .whitespaces)

					if key == "RESOLUTION" {
						let parts = value.lowercased().components(separatedBy: "x")
						if parts.count == 2 {
							width = Int(parts[0]) ?? 0
							height = Int(parts[1]) ?? 0
						}
					} else if key == "BANDWIDTH" || (key == "AVERAGE-BANDWIDTH" && bps == 0) {
						bps = Int(value) ?? bps
					}
				}

				pending = (h: height, w: width, bps: bps)
				continue
			}

			// Any other tag line. Comments and tags cannot be a rung's address.
			if line.hasPrefix("#") { continue }

			// A plain line directly after the attributes is that rung's playlist.
			if let p = pending {
				out.append((h: p.h, w: p.w, bps: p.bps, uri: line))
				pending = nil
			}
		}
		return out
	}

	// MARK: - Playback sampling and telemetry

	private func startStats(for item: AVPlayerItem, layer: AVPlayerLayer) {
		stopStats()
		displayObserver = layer.observe(\.isReadyForDisplay, options: [.new]) { [weak self, weak layer] _, change in
			guard change.newValue == true else { return }
			DispatchQueue.main.async {
				guard let self = self, self.playerLayer === layer else { return }
				self.tick()
			}
		}
		stallObserver = NotificationCenter.default.addObserver(
			forName: .AVPlayerItemPlaybackStalled, object: item, queue: .main
		) { [weak self, weak item] _ in
			guard let self = self, self.item === item else { return }
			self.stalled = true
			self.tick()
		}
		let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in self?.tick() }
		timer.tolerance = 0.05
		RunLoop.main.add(timer, forMode: .common)
		statsTimer = timer
	}

	private func stopStats() {
		statsTimer?.invalidate()
		statsTimer = nil
		if let observer = stallObserver { NotificationCenter.default.removeObserver(observer) }
		stallObserver = nil
		displayObserver?.invalidate()
		displayObserver = nil
	}

	/// How far behind the actual broadcast the frame on screen is.
	///
	/// Not the same question as how far the playhead is from the end of the
	/// seekable range, and the difference is most of the answer. That end is
	/// merely the newest frame this player has been told about, and by the time
	/// it has been told, the studio has encoded it, packaged it into a segment
	/// that could not be published until it was complete, pushed it to a CDN and
	/// waited out a playlist refresh. Every one of those is real time the viewer
	/// is behind, and none of it is visible from the playlist geometry - so the
	/// old figure understated the truth by twenty to forty seconds and, once the
	/// playhead rode the edge, sat at 0.0s while the viewer was half a minute
	/// late.
	///
	/// EXT-X-PROGRAM-DATE-TIME is the stream's own account of when each segment
	/// happened, and currentDate() maps the playhead through it. Against the
	/// local clock that is the whole latency, end to end.
	///
	/// It rests on two things outside this app - the feed carrying the tag, and
	/// this Mac's clock being roughly right - so an implausible answer is
	/// discarded rather than shown, and a feed without the tag keeps the old
	/// measurement. The edge distance is reported alongside either way, because
	/// it is what the governor steers on and the two disagreeing is diagnostic
	/// rather than confusing.
	///
	/// One consequence is worth stating plainly, because an afternoon was lost
	/// to it: this figure is not comparable with the one the web player shows.
	/// hls.latency is measured to the end of the playlist, so it cannot see the
	/// publish delay at all and reads several seconds lower on the same picture
	/// at the same moment. Neither is wrong. They are answers to different
	/// questions, and only this one is the answer to the viewer's.
	private func trueLatency(_ it: AVPlayerItem) -> Double? {
		guard let stamp = it.currentDate() else { return nil }
		let seconds = Date().timeIntervalSince(stamp)
		guard seconds.isFinite, seconds > 0, seconds < latencyCeiling else { return nil }
		return seconds
	}

	/// The encoded bitrate of the picture on screen - and only ever that.
	///
	/// indicatedBitrate is the BANDWIDTH the master playlist declares for the
	/// rung in use, which is the honest answer whenever the master is open.
	/// When a rung is pinned the player has that rung's own media playlist
	/// open, and a media playlist carries no EXT-X-STREAM-INF at all, so the
	/// framework has nothing to report and returns zero.
	///
	/// What this used to do at that point was fall back to observedBitrate, and
	/// observedBitrate is not a property of the picture. It is how fast the
	/// segments arrived: network throughput. On this feed the richest rung
	/// declares 3.0 Mbps, so a rail reading 7.8 Mbps was reporting the line
	/// speed and saying nothing whatever about the quality - while the web
	/// decoder beside it, computing bytes over media duration, reported a real
	/// 2.8 Mbps for the same 1080p picture. Two quantities under one label, and
	/// every comparison drawn between the two platforms from them was worthless.
	///
	/// So: the framework's figure when it has one, the ladder's own declaration
	/// for the pinned rung when it does not, and nothing at all rather than a
	/// throughput wearing a bitrate's label. Throughput still travels to the
	/// page, under its own name, where it can be labelled for what it is.
	private func videoBitrate(_ event: AVPlayerItemAccessLogEvent?) -> Int? {
		if let event = event, event.indicatedBitrate > 0 {
			return Int(event.indicatedBitrate)
		}
		if pinnedHeight != 0, let declared = variantBitrates[pinnedHeight], declared > 0 {
			return declared
		}
		return nil
	}

	private func tick() {
		guard let p = player, let it = item else { return }

		if it.status == .failed {
			reportError(it.error?.localizedDescription ?? "")
			return
		}
		let clock = ProcessInfo.processInfo.systemUptime
		let timeline = NativeLivePlayback.Timeline(item: it)
		let seconds = timeline.position
		let control = p.timeControlStatus
		let slept = clock - lastTickAt > 3

		// AVPlayerView's transport controls can change intent without a page
		// message. Once AVPlayer owns buffering, waiting is distinct from pause.
		let previouslyPaused = userPaused
		userPaused = NativeLivePlayback.viewerPaused(previous: userPaused, started: everPlayed,
													seeking: seekingToLive, status: control)
		if userPaused != previouslyPaused {
			// A paused picture is a still frame, and a still frame should let
			// the display sleep like any other.
			setAwake(!userPaused)
			updateNowPlaying()
		}
		if userPaused || slept {
			lastProgressAt = clock
			startupBeganAt = clock
			healthySince = nil
			stalled = false
		} else if control == .playing && seconds.isFinite && lastPosition.isFinite && seconds - lastPosition > 0.05 {
			lastProgressAt = clock
			stalled = false
			if healthySince == nil { healthySince = clock }
			if let since = healthySince, clock - since >= 15 { failures = 0 }
		}
		lastPosition = seconds
		lastTickAt = clock

		let size = it.presentationSize
		let readyForDisplay = pipView?.isReadyForDisplay ?? playerLayer?.isReadyForDisplay ?? false
		if !everPlayed, readyForDisplay {
			everPlayed = true
			lastProgressAt = clock
			let wantsPlayback = !userPaused && (pipView == nil || control != .paused)
			NativeLivePlayback.firstFrame(player: p, item: it, wantsPlayback: wantsPlayback)
			send(["t": "playing"])
			updateNowPlaying()
		}
		if size.width > 0, size.height > 0 { matchAspect(size) }

		let elapsed = clock - (everPlayed ? lastProgressAt : startupBeganAt)
		if !userPaused && elapsed > (everPlayed ? 24 : startupDeadline) {
			reportError("\u{8d85}\u{65f6}")
			return
		}

		let waiting = everPlayed && !userPaused &&
			(stalled || control == .waitingToPlayAtSpecifiedRate || (control == .playing && elapsed >= 1.25))
		if waiting { healthySince = nil }
		if updateBuffering(waiting: waiting || seekingToLive, clock: clock) { lastStatsAt = 0 }
		let sample = PlaybackSample(
			bufferedAhead: timeline.buffer,
			behindLive: timeline.edge,
			liveWindow: timeline.window,
			started: everPlayed,
			viewerPaused: userPaused,
			playing: control == .playing && !seekingToLive,
			waiting: waiting && !seekingToLive,
			expired: timeline.expired,
			pinned: pinnedHeight != 0,
			canDropPin: masterURL != nil)

		switch governor.decide(sample, now: clock) {
		case .none:
			break
		case .catchUp(let rate):
			p.rate = Float(rate)
		case .endCatchUp:
			if p.rate > 1 { p.rate = 1 }
		case .rejoinLive:
			if seekToLive(p, item: it) { governor.recordRejoin() }
		case .dropPin:
			degradeFromPin()
			return
		}

		guard clock - lastStatsAt >= 0.9 || userPaused != previouslyPaused else { return }
		lastStatsAt = clock
		let ahead = timeline.buffer
		let behind = timeline.edge
		let window = timeline.window
		let wall = trueLatency(it)
		var payload: [String: Any] = ["t": "stats"]
		if let ahead = ahead { payload["buf"] = ahead }
		// What the rail calls latency is the distance to the broadcast, when the
		// feed publishes enough to know it, and the distance to the end of the
		// playlist when it does not. The edge distance travels alongside so the
		// page can show both and neither figure has to pretend to be the other.
		if let wall = wall {
			payload["lat"] = wall
			payload["true"] = true
		} else if let behind = behind {
			payload["lat"] = behind
			payload["true"] = false
		}
		if let behind = behind {
			payload["edge"] = behind
			payload["edgeKind"] = "seekable"
		}
		payload["target"] = governor.effectiveTarget(window: window)
		payload["rate"] = Double(p.rate)
		// A bitrate, or nothing at all. Never a throughput in its place - see
		// videoBitrate. The throughput travels under its own key so that the two
		// can never again be read as the same measurement.
		let access = it.accessLog()?.events.last
		if let bps = videoBitrate(access) { payload["bps"] = bps }
		if let throughput = access?.observedBitrate, throughput > 0 { payload["net"] = Int(throughput) }
		if size.width > 0 {
			payload["w"] = Int(size.width)
			payload["h"] = Int(size.height)
		}
		payload["muted"] = p.isMuted
		payload["volume"] = Double(p.volume)
		payload["pip"] = pipWindow != nil
		// AVPlayer's automatic wait keeps the pause control available.
		payload["paused"] = userPaused
		send(payload)
	}

	@discardableResult
	private func updateBuffering(waiting: Bool, clock: Double) -> Bool {
		if waiting {
			let since = settlingSince ?? clock
			settlingSince = since
			guard !bufferingShown, clock - since >= 0.75 else { return false }
			bufferingShown = true
			send(["t": "loading", "msg": "\u{6b63}\u{5728}\u{7f13}\u{51b2}\u{2026}"])
			return true
		}

		settlingSince = nil
		guard bufferingShown else { return false }
		bufferingShown = false
		send(["t": "playing"])
		return true
	}

	/// One failure is bad luck on a long path and the page will retry. Two in a
	/// row on the same feed means the native decoder cannot play it, so hand the
	/// picture back to hls.js instead of retrying forever.
	private func reportError(_ detail: String) {
		NSLog("Bloomberg Live playback: %@", detail)
		stopStats()

		// Unless a rung is pinned, in which case the pin is the first suspect and
		// giving up the whole native path is far too large a response to it. A
		// rung's own playlist is a second address that can be wrong, expire, or
		// simply be withdrawn by the feed while the master beside it stays
		// perfectly playable - and the viewer loses hardware decoding, HEVC and
		// the CORS-free path over a quality preference. So drop the pin, forget
		// this feed's ladder so nothing re-pins from it, and reopen the master.
		// The height stays requested and is applied as a ceiling from open().
		if pinnedHeight != 0, masterURL != nil {
			degradeFromPin()
			return
		}

		failures += 1
		if failures >= 2 {
			releasePlayer()
			send(["t": "fallback"])
			return
		}
		if let master = masterURL {
			open(master, startMuted: muted)
		} else {
			releasePlayer()
			send(["t": "fallback"])
		}
	}

	// MARK: - Geometry

	private func applyRect() {
		guard let v = videoView, stageRect.width > 1, stageRect.height > 1 else { return }
		// The page reports its stage after the fact, over IPC, so a picture
		// that followed only those reports trailed the window edge through a
		// live resize. On a Mac the stage is the whole window, and when the
		// report says so the view is simply pinned to the window instead and
		// AppKit resizes it in the same pass as everything else.
		let bounds = v.superview?.bounds ?? .zero
		let full = abs(stageRect.minX) < 2 && abs(stageRect.minY) < 2 &&
			abs(stageRect.width - bounds.width) < 2 && abs(stageRect.height - bounds.height) < 2
		// Layer geometry animates by default, which during a live resize shows up
		// as the picture lagging behind the window edge.
		CATransaction.begin()
		CATransaction.setDisableActions(true)
		v.autoresizingMask = full ? [.width, .height] : []
		v.frame = full ? bounds : stageRect
		playerLayer?.frame = v.bounds
		CATransaction.commit()
	}

	// MARK: - Aspect

	/// Hold the window to the picture's shape, as QuickTime Player does, so
	/// the picture reaches every edge and nothing is left to letterbox.
	private func matchAspect(_ size: CGSize) {
		let next = NSSize(width: size.width, height: size.height)
		guard abs(next.width / next.height - aspect.width / aspect.height) > 0.01 else { return }
		aspect = next
		window.aspectRatio = aspect
		if !window.styleMask.contains(.fullScreen) { fitToAspect(animate: true) }
	}

	/// Keep the width and the top edge, change the height - and stay on the
	/// visible part of the screen.
	private func fitToAspect(animate: Bool) {
		var frame = window.frame
		let visible = (window.screen ?? NSScreen.main)?.visibleFrame ?? frame
		var width = frame.width
		var height = (width * aspect.height / aspect.width).rounded()
		if height > visible.height {
			height = visible.height
			width = (height * aspect.width / aspect.height).rounded()
		}
		let top = frame.maxY
		frame.size = NSSize(width: width, height: height)
		frame.origin.y = min(top, visible.maxY) - height
		frame.origin.y = max(frame.origin.y, visible.minY)
		window.setFrame(frame, display: true, animate: animate)
	}

	/// The green button's zoom, held to the picture's shape.
	func windowWillUseStandardFrame(_ window: NSWindow, defaultFrame newFrame: NSRect) -> NSRect {
		guard window === self.window else { return newFrame }
		var width = newFrame.width
		var height = (width * aspect.height / aspect.width).rounded()
		if height > newFrame.height {
			height = newFrame.height
			width = (height * aspect.width / aspect.height).rounded()
		}
		return NSRect(x: newFrame.midX - width / 2, y: newFrame.maxY - height, width: width, height: height)
	}

	/// Draw the picture at the panel's resolution rather than at half of it.
	///
	/// A CALayer created in code defaults to a contentsScale of 1 and does not
	/// inherit the backing scale of the view it is added to - that inheritance
	/// only happens for the layer AppKit makes for a layer-backed view. The
	/// AVPlayerLayer here is added by hand, so on a Retina display it was
	/// rendering at half the panel's resolution and being scaled up, which reads
	/// as a soft, slightly smeared image beside the same feed on a 1:1
	/// television.
	///
	/// Called again whenever the window's backing properties change, which is
	/// also what happens when the window is dragged onto a display with a
	/// different scale factor.
	private func applyBackingScale() {
		let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
		videoView?.layer?.contentsScale = scale
		playerLayer?.contentsScale = scale
	}

	@objc private func windowChangedBackingProperties() {
		applyBackingScale()
	}

	// The window can also be taken fullscreen by routes the page knows nothing
	// about: the green button, the View menu, a trackpad gesture. Telling the
	// page either way is what keeps the bars, the rail label and the window in
	// agreement no matter which one was used.
	@objc private func windowWillEnterFullScreen() {
		// In fullscreen the system slides the title bar down on demand; buttons
		// left faded out would arrive invisible.
		[NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton]
			.compactMap { window.standardWindowButton($0) }
			.forEach { $0.alphaValue = 1 }
	}
	@objc private func windowEnteredFullScreen() { tellPage(cinema: true) }
	@objc private func windowLeftFullScreen() {
		tellPage(cinema: false)
		fadeWindowButtons(chromeVisible, animated: false)
	}

	private func tellPage(cinema on: Bool) {
		let js = "window.__bbgSetCinema && window.__bbgSetCinema(\(on ? "true" : "false"))"
		web.evaluateJavaScript(js, completionHandler: nil)
	}

	// MARK: - Window

	private func buildWindow() {
		let style: NSWindow.StyleMask = [
			.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView,
		]
		let initialFrame = NSRect(x: 0, y: 0, width: 1120, height: 630)

		window = NSWindow(
			contentRect: initialFrame,
			styleMask: style,
			backing: .buffered,
			defer: false)

		window.title = "Bloomberg Live"
		window.titleVisibility = .hidden
		window.titlebarAppearsTransparent = true
		window.backgroundColor = backdrop
		window.appearance = NSAppearance(named: .darkAqua)
		window.minSize = NSSize(width: 640, height: 360)
		window.isMovableByWindowBackground = true
		window.collectionBehavior.insert(.fullScreenPrimary)
		// Closing the window and reopening it from the Dock reuses this object.
		// Released on close, the reopen handler would message a freed window.
		window.isReleasedWhenClosed = false
		window.delegate = self
		// With a full size content view the frame and the content are the same
		// rectangle, so holding the frame to 16:9 holds the picture to it.
		window.aspectRatio = aspect
		window.tabbingMode = .disallowed
		if floatOnTop { window.level = .floating }

		// The web view goes inside a plain container and is pinned to all four
		// edges of it, rather than being handed to the window as its content view
		// directly.
		//
		// Handing a WKWebView over as the content view looks like it should be
		// enough, and in a plain resize it is. The fullscreen transition is not a
		// plain resize: the window is swapped onto a new, larger surface, and a
		// content view that carries neither an autoresizing mask nor any
		// constraint has nothing telling it to grow with it. It keeps the old
		// 1280x760 box. AppKit measures from the bottom left, so the old box stays
		// welded to the bottom left corner and the new space above and to the
		// right is left showing the window's own backdrop - the black band that
		// appeared over and to the right of the page. Four constraints remove the
		// ambiguity for every route into a resize: the green button, the View
		// menu, a trackpad gesture, the page's own button, or dragging an edge.
		let host = NSView(frame: initialFrame)
		host.autoresizesSubviews = true
		host.wantsLayer = true
		host.layer?.backgroundColor = backdrop.cgColor

		// The picture goes in first, so the web view is drawn over it. Its frame
		// is set from the rectangle the page reports and from nowhere else, which
		// is why it carries no constraints of its own.
		videoView = VideoView(frame: .zero)
		videoView.wantsLayer = true
		videoView.layer?.backgroundColor = NSColor.clear.cgColor
		// Never redraw the view's backing layer during window state changes
		// (active ↔ inactive). The default (.duringViewResize) can trigger
		// a layer rebuild that briefly detaches the AVPlayerLayer sublayer,
		// producing a visible flicker. The sublayer tree is set once and
		// managed by the player lifecycle, not by AppKit redraw policy.
		videoView.layerContentsRedrawPolicy = .onSetNeedsDisplay
		videoView.isHidden = true
		host.addSubview(videoView)

		web.translatesAutoresizingMaskIntoConstraints = false
		host.addSubview(web)
		NSLayoutConstraint.activate([
			web.leadingAnchor.constraint(equalTo: host.leadingAnchor),
			web.trailingAnchor.constraint(equalTo: host.trailingAnchor),
			web.topAnchor.constraint(equalTo: host.topAnchor),
			web.bottomAnchor.constraint(equalTo: host.bottomAnchor),
		])

		// Above everything: shown only while the page is being fetched or could
		// not be. It is opaque only when it has something to say.
		overlay = ConnectionOverlay(frame: initialFrame)
		overlay.autoresizingMask = [.width, .height]
		overlay.onRetry = { [weak self] in self?.retryLoad() }
		host.addSubview(overlay)

		window.contentView = host

		// The page's title, so the Window menu, Mission Control and the Dock
		// name what is on screen - including when it is reconnecting.
		titleObserver = web.observe(\.title, options: [.new]) { [weak self] web, _ in
			let title = web.title ?? ""
			self?.window.title = title.isEmpty ? "Bloomberg Live" : title
		}

		let centre = NotificationCenter.default
		centre.addObserver(
			self, selector: #selector(windowWillEnterFullScreen),
			name: NSWindow.willEnterFullScreenNotification, object: window)
		centre.addObserver(
			self, selector: #selector(windowEnteredFullScreen),
			name: NSWindow.didEnterFullScreenNotification, object: window)
		centre.addObserver(
			self, selector: #selector(windowLeftFullScreen),
			name: NSWindow.didExitFullScreenNotification, object: window)
		// Moving the window between a Retina display and an external one changes
		// the backing scale under a layer that was told the old one.
		centre.addObserver(
			self, selector: #selector(windowChangedBackingProperties),
			name: NSWindow.didChangeBackingPropertiesNotification, object: window)

		// Restore the previous size and position if there is one, and only fall
		// back to centring when there is not.
		let restored = window.setFrameUsingName("BloombergLiveMain")
		window.setFrameAutosaveName("BloombergLiveMain")
		if !restored { window.center() }
		// A frame saved by an earlier build carried two bars of chrome below
		// and above the picture. Bring it to the picture's shape.
		fitToAspect(animate: false)

		window.makeKeyAndOrderFront(nil)
		NSApp.activate(ignoringOtherApps: true)
	}

	// MARK: - Power

	/// A news channel that blanks out mid sentence is not a news channel - but
	/// one the viewer paused is a still frame, and holding the display awake
	/// over a still frame is just a screen that never sleeps.
	private func setAwake(_ on: Bool) {
		if on, awakeToken == nil {
			awakeToken = ProcessInfo.processInfo.beginActivity(
				options: [.idleDisplaySleepDisabled, .userInitiated],
				reason: "Playing a live video stream")
		} else if !on, let token = awakeToken {
			ProcessInfo.processInfo.endActivity(token)
			awakeToken = nil
		}
	}

	private func updateNowPlaying() {
		nowPlaying.update(source: currentSourceName, playing: player == nil || !userPaused)
	}

	// MARK: - Engine switch

	@objc private func toggleEngine() {
		useWebDecoder = !useWebDecoder
		UserDefaults.standard.set(useWebDecoder, forKey: engineDefaultsKey)
		updateEngineItem()

		if useWebDecoder {
			// Taking the picture away from AVFoundation and telling the page to
			// pick it up is all that is needed - no reload, no reconnect beyond
			// the one hls.js makes for itself.
			releasePlayer()
			send(["t": "fallback", "permanent": true])
			return
		}

		// Going back the other way is not symmetrical: the page treats a
		// fallback as final for the rest of its life, by design, so that a feed
		// the native decoder cannot play does not flap between the two. Reloading
		// is the honest way to let it forget.
		releasePlayer()
		web.reload()
	}

	private func updateEngineItem() {
		engineItem?.state = useWebDecoder ? .on : .off
	}

	// MARK: - Menu bar

	// Built by hand because the bundle carries no nib. Without a main menu the
	// standard shortcuts, including Command Q, simply do not exist.
	//
	// In Chinese, because everything else the viewer reads in this app is.
	// Shortcuts follow QuickTime Player where it has one for the same thing:
	// Command-Up and Command-Down for volume, Option-Command-Down to mute.
	private func buildMenuBar() {
		let main = NSMenu()

		func item(_ title: String, _ action: Selector?, _ key: String = "",
				  _ mods: NSEvent.ModifierFlags = [.command], target: AnyObject? = nil) -> NSMenuItem {
			let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
			i.keyEquivalentModifierMask = mods
			i.target = target
			return i
		}
		func submenu(_ title: String) -> NSMenu {
			let holder = NSMenuItem()
			main.addItem(holder)
			let menu = NSMenu(title: title)
			holder.submenu = menu
			return menu
		}

		let appMenu = submenu("Bloomberg Live")
		appMenu.addItem(item("\u{5173}\u{4e8e} Bloomberg Live", #selector(showAbout), target: self))
		appMenu.addItem(.separator())
		let services = item("\u{670d}\u{52a1}", nil)
		let servicesMenu = NSMenu(title: "\u{670d}\u{52a1}")
		services.submenu = servicesMenu
		NSApp.servicesMenu = servicesMenu
		appMenu.addItem(services)
		appMenu.addItem(.separator())
		appMenu.addItem(item("\u{9690}\u{85cf} Bloomberg Live", #selector(NSApplication.hide(_:)), "h"))
		appMenu.addItem(item("\u{9690}\u{85cf}\u{5176}\u{4ed6}", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]))
		appMenu.addItem(item("\u{5168}\u{90e8}\u{663e}\u{793a}", #selector(NSApplication.unhideAllApplications(_:))))
		appMenu.addItem(.separator())
		appMenu.addItem(item("\u{9000}\u{51fa} Bloomberg Live", #selector(NSApplication.terminate(_:)), "q"))

		// 播放
		let play = submenu("\u{64ad}\u{653e}")
		play.addItem(item("\u{64ad}\u{653e}/\u{6682}\u{505c}", #selector(menuPlayPause), target: self))
		play.addItem(item("\u{56de}\u{5230}\u{76f4}\u{64ad}", #selector(menuLive), "l", target: self))
		play.addItem(.separator())
		play.addItem(item("\u{589e}\u{5927}\u{97f3}\u{91cf}", #selector(menuVolumeUp), arrowKey(NSUpArrowFunctionKey), target: self))
		play.addItem(item("\u{51cf}\u{5c0f}\u{97f3}\u{91cf}", #selector(menuVolumeDown), arrowKey(NSDownArrowFunctionKey), target: self))
		play.addItem(item("\u{9759}\u{97f3}", #selector(menuMute), arrowKey(NSDownArrowFunctionKey), [.command, .option], target: self))
		play.addItem(.separator())
		play.addItem(item("\u{4fe1}\u{53f7}\u{8be6}\u{60c5}", #selector(menuDetails), "i", target: self))

		// 信号源, filled in from the page's own list once it reports one.
		sourceMenu = submenu("\u{4fe1}\u{53f7}\u{6e90}")
		rebuildSourceMenu()

		// 显示
		let view = submenu("\u{663e}\u{793a}")
		view.addItem(item("\u{8fdb}\u{5165}\u{5168}\u{5c4f}\u{5e55}", #selector(menuFullScreen), "f", [.command, .control], target: self))
		view.addItem(item("\u{753b}\u{4e2d}\u{753b}", #selector(togglePiP), "p", [.command, .option], target: self))
		view.addItem(item("\u{4fdd}\u{6301}\u{5728}\u{6700}\u{524d}\u{9762}", #selector(toggleFloat), "t", [.command, .option], target: self))
		view.addItem(item("\u{663e}\u{793a}\u{5e02}\u{573a}\u{65f6}\u{949f}", #selector(toggleClocks), target: self))
		view.addItem(.separator())
		let engine = item("\u{4f7f}\u{7528}\u{7f51}\u{9875}\u{89e3}\u{7801}\u{5668} (hls.js)", #selector(toggleEngine), "e", target: self)
		view.addItem(engine)
		engineItem = engine
		updateEngineItem()
		view.addItem(.separator())
		view.addItem(item("\u{91cd}\u{65b0}\u{8f7d}\u{5165}", #selector(reloadPage), "r", target: self))
		view.addItem(item("\u{5ffd}\u{7565}\u{7f13}\u{5b58}\u{91cd}\u{65b0}\u{8f7d}\u{5165}", #selector(hardReloadPage), "r", [.command, .shift], target: self))

		// 窗口
		let windowMenu = submenu("\u{7a97}\u{53e3}")
		windowMenu.addItem(item("\u{6700}\u{5c0f}\u{5316}", #selector(NSWindow.performMiniaturize(_:)), "m"))
		windowMenu.addItem(item("\u{7f29}\u{653e}", #selector(NSWindow.performZoom(_:))))
		windowMenu.addItem(item("\u{5173}\u{95ed}", #selector(NSWindow.performClose(_:)), "w"))
		windowMenu.addItem(.separator())
		windowMenu.addItem(item("\u{524d}\u{7f6e}\u{5168}\u{90e8}\u{7a97}\u{53e3}", #selector(NSApplication.arrangeInFront(_:))))

		NSApp.mainMenu = main
		NSApp.windowsMenu = windowMenu
	}

	private func rebuildSourceMenu() {
		guard let menu = sourceMenu else { return }
		menu.removeAllItems()
		if sources.isEmpty {
			let waiting = NSMenuItem(title: "\u{6b63}\u{5728}\u{8f7d}\u{5165}\u{2026}", action: nil, keyEquivalent: "")
			waiting.isEnabled = false
			menu.addItem(waiting)
			return
		}
		for (index, source) in sources.enumerated() {
			let key = index < 9 ? String(index + 1) : ""
			let entry = NSMenuItem(title: source.name, action: #selector(menuSelectSource(_:)), keyEquivalent: key)
			entry.keyEquivalentModifierMask = [.command]
			entry.target = self
			entry.representedObject = source.id
			entry.state = source.id == currentSource ? .on : .off
			menu.addItem(entry)
		}
	}

	@objc private func menuPlayPause() { pageCommand("play") }
	@objc private func menuLive() { pageCommand("live") }
	@objc private func menuVolumeUp() { pageCommand("volumeUp") }
	@objc private func menuVolumeDown() { pageCommand("volumeDown") }
	@objc private func menuMute() { pageCommand("mute") }
	@objc private func menuDetails() { pageCommand("details") }
	@objc private func menuFullScreen() { window.toggleFullScreen(nil) }
	@objc private func menuSelectSource(_ sender: NSMenuItem) {
		guard let id = sender.representedObject as? String else { return }
		pageCommand("source", id)
	}

	@objc private func toggleClocks() {
		hideClocks.toggle()
		UserDefaults.standard.set(hideClocks, forKey: clocksDefaultsKey)
		pageCommand("clocks", !hideClocks)
	}

	@objc private func toggleFloat() {
		floatOnTop.toggle()
		UserDefaults.standard.set(floatOnTop, forKey: floatDefaultsKey)
		window.level = floatOnTop ? .floating : .normal
		pageCommand("pinned", floatOnTop)
	}

	func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
		switch menuItem.action {
		case #selector(toggleFloat):
			menuItem.state = floatOnTop ? .on : .off
		case #selector(toggleClocks):
			menuItem.state = hideClocks ? .off : .on
		case #selector(menuFullScreen):
			menuItem.title = window.styleMask.contains(.fullScreen)
				? "\u{9000}\u{51fa}\u{5168}\u{5c4f}\u{5e55}" : "\u{8fdb}\u{5165}\u{5168}\u{5c4f}\u{5e55}"
		case #selector(togglePiP):
			menuItem.state = pipWindow != nil ? .on : .off
			return player != nil
		case #selector(menuPlayPause), #selector(menuLive), #selector(menuVolumeUp),
			 #selector(menuVolumeDown), #selector(menuMute), #selector(menuDetails),
			 #selector(menuSelectSource(_:)):
			return pageLoaded
		default:
			break
		}
		return true
	}

	@objc private func showAbout() {
		let credits = NSMutableAttributedString(
			string: "\u{5728} Mac \u{4e0a}\u{89c2}\u{770b} Bloomberg Television \u{516c}\u{5f00}\u{76f4}\u{64ad}\u{3002}\n\u{4e0e} Bloomberg L.P. \u{65e0}\u{5173}\u{3002}",
			attributes: [
				.font: NSFont.systemFont(ofSize: 11),
				.foregroundColor: NSColor.secondaryLabelColor,
			])
		let centred = NSMutableParagraphStyle()
		centred.alignment = .center
		credits.addAttribute(.paragraphStyle, value: centred, range: NSRange(location: 0, length: credits.length))
		NSApp.orderFrontStandardAboutPanel(options: [.credits: credits])
		NSApp.activate(ignoringOtherApps: true)
	}

	@objc private func reloadPage() {
		web.reload()
	}

	@objc private func hardReloadPage() {
		releasePlayer()
		web.reloadFromOrigin()
	}

	// MARK: - Navigation

	// Only fires for navigations, not for subresource loads, so the hls.js
	// fetch and the stream segments are unaffected by this check.
	func webView(
		_ webView: WKWebView,
		decidePolicyFor action: WKNavigationAction,
		decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
	) {
		guard let url = action.request.url else {
			decisionHandler(.allow)
			return
		}
		if url.host?.caseInsensitiveCompare(homeHost) == .orderedSame
			|| url.scheme == "about"
		{
			decisionHandler(.allow)
			return
		}
		NSWorkspace.shared.open(url)
		decisionHandler(.cancel)
	}

	// A reload leaves an orphaned player running behind a page that no longer
	// knows about it - audible, invisible, and impossible to stop.
	func webView(_ webView: WKWebView, didStartProvisionalNavigation nav: WKNavigation!) {
		releasePlayer()
	}

	func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
		pageLoaded = true
		retryTimer?.invalidate()
		retryTimer = nil
		overlay.hide()
		if window.styleMask.contains(.fullScreen) { tellPage(cinema: true) }
		if hideClocks { pageCommand("clocks", false) }
	}

	// MARK: - A page that did not arrive

	func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
				 withError error: Error) {
		pageFailed(error)
	}

	func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
		// After the page has committed its own player handles every failure
		// worth reporting; only a page that never finished is ours to show.
		if !pageLoaded { pageFailed(error) }
	}

	private func pageFailed(_ error: Error) {
		let ns = error as NSError
		// A navigation this app cancelled itself - an outside link handed to
		// the browser, or a reload replacing a load - is not a failure.
		if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
		if ns.domain == "WebKitErrorDomain" && ns.code == 102 { return }
		pageLoaded = false
		releasePlayer()
		overlay.showFailure(error)
		fadeWindowButtons(true, animated: false)
		chromeVisible = true
		// Keep trying on a slow clock as well, for networks that come back
		// without the path monitor noticing a change - a captive portal that
		// was just signed into, for one.
		if retryTimer == nil {
			let timer = Timer(timeInterval: 15, repeats: true) { [weak self] _ in self?.retryLoad() }
			RunLoop.main.add(timer, forMode: .common)
			retryTimer = timer
		}
	}

	private func retryLoad() {
		guard !pageLoaded else { return }
		overlay.showLoading()
		web.load(URLRequest(url: homeURL, cachePolicy: .reloadRevalidatingCacheData, timeoutInterval: 20))
	}

	private func watchNetwork() {
		let monitor = NWPathMonitor()
		monitor.pathUpdateHandler = { [weak self] path in
			guard path.status == .satisfied else { return }
			DispatchQueue.main.async {
				guard let self = self, self.overlay.isShowingFailure else { return }
				self.retryLoad()
			}
		}
		monitor.start(queue: DispatchQueue(label: "com.bbglive.network"))
		pathMonitor = monitor
	}

	/// The page's own process can be killed by the system under memory
	/// pressure, or crash. WebKit leaves the view blank when that happens,
	/// with the native picture still playing behind a page that no longer
	/// knows about it. Start again from the top instead.
	func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
		NSLog("Bloomberg Live: web content process ended; reloading")
		releasePlayer()
		pageLoaded = false
		overlay.showLoading()
		web.load(URLRequest(url: homeURL))
	}

	// target="_blank" would otherwise be swallowed silently.
	func webView(
		_ webView: WKWebView,
		createWebViewWith configuration: WKWebViewConfiguration,
		for action: WKNavigationAction,
		windowFeatures: WKWindowFeatures
	) -> WKWebView? {
		if let url = action.request.url { NSWorkspace.shared.open(url) }
		return nil
	}

	// MARK: - Lifecycle
	//
	// The app deliberately does NOT pause or resume the player across
	// active-state transitions. The root cause of the window-switching
	// stutter is architectural: AVPlayerLayer renders in-process, and
	// its internal display link pauses frame output when the app
	// resigns active. Calling player.pause() during this transition
	// compounds the problem — AVPlayerLayer briefly clears its contents
	// (a known macOS defect, flutter/flutter#135999), producing the
	// visible flicker on switch-away. Calling player.play() in
	// didBecomeActive re-establishes the decoding pipeline, producing
	// the second flicker on switch-back.
	//
	// The web decoder mode does not have this problem because hls.js
	// runs in the Web Content process (separate from the app), whose
	// display link is not affected by NSApplication's active state.
	//
	// The correct approach is to do nothing: let the player keep
	// running. When the display link pauses, the last frame is held
	// on screen. When it resumes, the video continues from the current
	// playhead — a single forward jump, which is the expected behaviour
	// for a live stream you looked away from. No pause, no flicker,
	// no seek, no repeat.

	// MARK: - Picture in Picture
	//
	// macOS does not expose AVPictureInPictureController (iOS/tvOS only).
	// Instead, a floating NSPanel with an AVPlayerView sharing the same
	// AVPlayer instance provides the same experience: a small, always-on-top
	// window that stays on screen across spaces and fullscreen transitions.
	//
	// The AVPlayerView owns its own AVPlayerLayer internally, so the
	// player renders to both the floating panel (when visible) and the
	// in-app videoView (when not hidden). Hiding videoView is enough to
	// avoid rendering the same frame twice.

	@objc private func togglePiP() {
		guard let p = player else { return }

		if let w = pipWindow, w.isVisible {
			w.close()
			return
		}

		let pipRect = NSRect(x: 0, y: 0, width: 432, height: 243)
		let style: NSWindow.StyleMask = [
			.titled, .closable, .resizable, .nonactivatingPanel, .fullSizeContentView,
		]
		let w = NSPanel(
			contentRect: pipRect, styleMask: style, backing: .buffered,
			defer: false)
		w.title = "Bloomberg Live"
		w.isReleasedWhenClosed = false
		w.titleVisibility = .hidden
		w.titlebarAppearsTransparent = true
		w.isFloatingPanel = true
		w.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
		w.level = .floating
		w.isMovableByWindowBackground = true
		w.contentMinSize = NSSize(width: 288, height: 162)
		w.contentAspectRatio = pipRect.size
		w.appearance = NSAppearance(named: .darkAqua)
		w.backgroundColor = backdrop

		let pv = AVPlayerView(frame: pipRect)
		pv.player = p
		pv.controlsStyle = .floating
		pv.autoresizingMask = [.width, .height]

		w.contentView = pv

		let restored = w.setFrameUsingName("BloombergLivePiP")
		let isOnScreen = NSScreen.screens.contains { $0.visibleFrame.intersects(w.frame) }
		if (!restored || !isOnScreen), let screen = window.screen ?? NSScreen.main {
			let sr = screen.visibleFrame
			w.setFrameOrigin(NSPoint(x: sr.maxX - w.frame.width - 18, y: sr.minY + 18))
		}
		w.setFrameAutosaveName("BloombergLivePiP")

		pipWindow = w
		pipView = pv
		videoView.isHidden = true
		w.orderFrontRegardless()
		send(["t": "pip", "on": true])
	}

	/// The user closed the PiP window themselves (red button), not via the
	/// toggle. Restore the in-app picture.
	@objc private func pipWindowWillClose(_ notification: Notification) {
		guard let w = notification.object as? NSWindow, w === pipWindow
		else { return }
		pipWindow = nil
		pipView?.player = nil
		pipView = nil
		videoView.isHidden = player == nil
		applyRect()
		applyBackingScale()
		send(["t": "pip", "on": false])
	}

	func applicationShouldTerminateAfterLastWindowClosed(_ app: NSApplication) -> Bool {
		return true
	}

	func applicationShouldHandleReopen(
		_ app: NSApplication, hasVisibleWindows flag: Bool
	) -> Bool {
		if !flag { window.makeKeyAndOrderFront(nil) }
		return true
	}
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()