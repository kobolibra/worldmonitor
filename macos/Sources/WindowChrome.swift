import AppKit
import WebKit

/// The web view, with one thing added: the strip along the top of the window
/// moves the window.
///
/// The window has no visible title bar - the picture runs under the traffic
/// lights - and the web view covers every point of it. WKWebView takes every
/// mouse down it is given and never reports itself as window background, so
/// without this the only way to move the window was to find the few points
/// the web view did not cover, and there are none.
///
/// The page keeps nothing clickable in that strip on a Mac (its title and
/// clocks are read, not pressed), so the strip can belong to the window
/// outright: a drag moves it, and a double click does whatever the viewer has
/// chosen in System Settings for a title bar double click. Movement is still
/// delivered to the page, which is what brings the hidden chrome back.
final class ShellWebView: WKWebView {
	/// Matches the height of the page's top scrim.
	var dragBand: CGFloat = 52

	private func inDragBand(_ event: NSEvent) -> Bool {
		guard let window = window, !window.styleMask.contains(.fullScreen),
			let content = window.contentView else { return false }
		let fromTop = content.bounds.height - event.locationInWindow.y
		return fromTop >= 0 && fromTop <= dragBand
	}

	override func mouseDown(with event: NSEvent) {
		guard inDragBand(event), let window = window else {
			super.mouseDown(with: event)
			return
		}
		if event.clickCount >= 2 {
			ShellWebView.titleBarDoubleClick(window)
			return
		}
		window.performDrag(with: event)
	}

	static func titleBarDoubleClick(_ window: NSWindow) {
		let action = UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") ?? "Maximize"
		switch action {
		case "Minimize": window.miniaturize(nil)
		case "None": break
		default: window.zoom(nil)
		}
	}
}

/// A real blur under the page's control capsule.
///
/// The page cannot blur the picture itself: the video is a native layer
/// beneath a transparent web view, and a CSS backdrop filter only samples what
/// the page painted. So the page reports the capsule's rectangle and this view
/// is placed exactly there, between the picture and the web view. Blending
/// within the window is what lets it sample the AVPlayerLayer underneath.
final class HUDGlass: NSVisualEffectView {
	private var radius: CGFloat = -1

	override init(frame: NSRect) {
		super.init(frame: frame)
		material = .hudWindow
		blendingMode = .withinWindow
		// Inactive windows normally flatten their materials. A television that
		// greys its controls whenever another window has focus looks broken.
		state = .active
		appearance = NSAppearance(named: .darkAqua)
		alphaValue = 0
		isHidden = true
	}

	required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

	// The web view above owns every event; this view only paints.
	override func hitTest(_ point: NSPoint) -> NSView? { nil }

	func place(_ rect: CGRect, cornerRadius: CGFloat) {
		CATransaction.begin()
		CATransaction.setDisableActions(true)
		frame = rect
		CATransaction.commit()
		if cornerRadius != radius {
			radius = cornerRadius
			maskImage = HUDGlass.roundedMask(radius: cornerRadius)
		}
	}

	/// A stretchable mask is how a visual effect view is given round corners;
	/// a corner radius on its layer is not reliably honoured by the material.
	private static func roundedMask(radius: CGFloat) -> NSImage {
		let r = max(0, radius)
		let edge = r * 2 + 1
		let image = NSImage(size: NSSize(width: edge, height: edge), flipped: false) { rect in
			NSColor.black.setFill()
			NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r).fill()
			return true
		}
		image.capInsets = NSEdgeInsets(top: r, left: r, bottom: r, right: r)
		image.resizingMode = .stretch
		return image
	}

	func show(_ on: Bool, animated: Bool = true) {
		if on { isHidden = false }
		let target: CGFloat = on ? 1 : 0
		guard animated else {
			alphaValue = target
			isHidden = !on
			return
		}
		NSAnimationContext.runAnimationGroup({ ctx in
			ctx.duration = 0.32
			ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.25, 0.8, 0.25, 1)
			self.animator().alphaValue = target
		}, completionHandler: { [weak self] in
			guard let self = self, !on, self.alphaValue == 0 else { return }
			self.isHidden = true
		})
	}
}

/// What the window shows when the page itself cannot be shown: first launch
/// with no network, a captive portal, a DNS failure. The page is loaded from
/// the network, so without this a failed load left an empty black window with
/// no word of explanation and no way to try again short of quitting.
final class ConnectionOverlay: NSView {
	var onRetry: (() -> Void)?

	private let spinner = NSProgressIndicator()
	private let icon = NSImageView()
	private let title = NSTextField(labelWithString: "")
	private let detail = NSTextField(wrappingLabelWithString: "")
	private let retry = NSButton(title: "\u{91cd}\u{8bd5}", target: nil, action: nil)
	private let stack = NSStackView()

	override init(frame: NSRect) {
		super.init(frame: frame)
		wantsLayer = true
		appearance = NSAppearance(named: .darkAqua)

		spinner.style = .spinning
		spinner.controlSize = .small
		spinner.isDisplayedWhenStopped = false

		if let symbol = NSImage(systemSymbolName: "wifi.exclamationmark", accessibilityDescription: nil) {
			icon.image = symbol
			icon.symbolConfiguration = NSImage.SymbolConfiguration(pointSize: 30, weight: .light)
		}
		icon.contentTintColor = .tertiaryLabelColor

		title.font = .systemFont(ofSize: 15, weight: .semibold)
		title.textColor = .labelColor
		title.alignment = .center

		detail.font = .systemFont(ofSize: 12)
		detail.textColor = .secondaryLabelColor
		detail.alignment = .center
		detail.preferredMaxLayoutWidth = 320

		retry.bezelStyle = .rounded
		retry.controlSize = .regular
		retry.target = self
		retry.action = #selector(retryPressed)

		stack.orientation = .vertical
		stack.alignment = .centerX
		stack.spacing = 10
		[spinner, icon, title, detail, retry].forEach { stack.addArrangedSubview($0) }
		stack.setCustomSpacing(16, after: detail)
		stack.translatesAutoresizingMaskIntoConstraints = false
		addSubview(stack)
		NSLayoutConstraint.activate([
			stack.centerXAnchor.constraint(equalTo: centerXAnchor),
			stack.centerYAnchor.constraint(equalTo: centerYAnchor),
			stack.widthAnchor.constraint(lessThanOrEqualToConstant: 360),
		])
	}

	required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

	/// The quiet state: a small spinner while the page is first fetched.
	func showLoading() {
		isHidden = false
		[icon, title, detail, retry].forEach { $0.isHidden = true }
		spinner.isHidden = false
		spinner.startAnimation(nil)
	}

	func showFailure(_ error: Error) {
		isHidden = false
		spinner.stopAnimation(nil)
		spinner.isHidden = true
		[icon, title, detail, retry].forEach { $0.isHidden = false }
		title.stringValue = "\u{65e0}\u{6cd5}\u{8fde}\u{63a5}\u{5230} Bloomberg Live"
		detail.stringValue = error.localizedDescription +
			"\n\u{7f51}\u{7edc}\u{6062}\u{590d}\u{540e}\u{4f1a}\u{81ea}\u{52a8}\u{91cd}\u{65b0}\u{8fde}\u{63a5}\u{3002}"
	}

	func hide() {
		spinner.stopAnimation(nil)
		isHidden = true
	}

	var isShowingFailure: Bool { !isHidden && !retry.isHidden }

	@objc private func retryPressed() { onRetry?() }
}

/// The view the picture is drawn in. Its player layer is added by hand, and a
/// hand-added layer does not follow its view's size; this keeps it following,
/// in the same transaction and with no implicit animation, so a live resize
/// never shows the picture catching up with the window.
final class VideoView: NSView {
	override func setFrameSize(_ newSize: NSSize) {
		super.setFrameSize(newSize)
		CATransaction.begin()
		CATransaction.setDisableActions(true)
		layer?.sublayers?.forEach { $0.frame = bounds }
		CATransaction.commit()
	}
}
