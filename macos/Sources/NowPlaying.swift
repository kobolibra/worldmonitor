import AppKit
import MediaPlayer

/// The system's account of what this app is playing.
///
/// Without it the play/pause key on the keyboard, the AirPods tap, the Touch
/// Bar and the Now Playing module in Control Center all go to whichever app
/// last claimed them - usually Music - while a live channel is on screen. With
/// it they come here, and Control Center names the channel and the feed.
///
/// A live stream has no position to scrub and nothing to skip to, so every
/// command except play and pause is switched off rather than left to fail.
final class NowPlaying {
	var onToggle: (() -> Void)?
	var onPlay: (() -> Void)?
	var onPause: (() -> Void)?

	private var registered = false
	private var source: String?
	private var playing = false
	private lazy var artwork: MPMediaItemArtwork? = {
		guard let image = NSApp.applicationIconImage else { return nil }
		return MPMediaItemArtwork(boundsSize: image.size) { _ in image }
	}()

	func register() {
		guard !registered else { return }
		registered = true
		let commands = MPRemoteCommandCenter.shared()
		commands.togglePlayPauseCommand.addTarget { [weak self] _ in
			DispatchQueue.main.async { self?.onToggle?() }
			return .success
		}
		commands.playCommand.addTarget { [weak self] _ in
			DispatchQueue.main.async { self?.onPlay?() }
			return .success
		}
		commands.pauseCommand.addTarget { [weak self] _ in
			DispatchQueue.main.async { self?.onPause?() }
			return .success
		}
		for command in [commands.nextTrackCommand, commands.previousTrackCommand,
						commands.skipForwardCommand, commands.skipBackwardCommand,
						commands.seekForwardCommand, commands.seekBackwardCommand,
						commands.changePlaybackPositionCommand] as [MPRemoteCommand] {
			command.isEnabled = false
		}
	}

	func update(source: String? = nil, playing: Bool) {
		if let source = source { self.source = source }
		self.playing = playing
		var info: [String: Any] = [
			MPMediaItemPropertyTitle: "Bloomberg Television",
			MPMediaItemPropertyArtist: self.source.map { "\u{76f4}\u{64ad} \u{00b7} \($0)" } ?? "\u{76f4}\u{64ad}",
			MPNowPlayingInfoPropertyIsLiveStream: true,
			MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.video.rawValue,
			MPNowPlayingInfoPropertyPlaybackRate: playing ? 1.0 : 0.0,
		]
		if let artwork = artwork { info[MPMediaItemPropertyArtwork] = artwork }
		let center = MPNowPlayingInfoCenter.default()
		center.nowPlayingInfo = info
		center.playbackState = playing ? .playing : .paused
	}

	func clear() {
		let center = MPNowPlayingInfoCenter.default()
		center.nowPlayingInfo = nil
		center.playbackState = .stopped
	}
}
