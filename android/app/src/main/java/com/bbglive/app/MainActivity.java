package com.bbglive.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.UiModeManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.Gravity;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.Timeline;
import androidx.media3.common.TrackGroup;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.common.Tracks;
import androidx.media3.common.VideoSize;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.ExoPlayer;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * A shell around the deployed Bloomberg Live page.
 *
 * The page is loaded from the network rather than bundled into assets. That is
 * a deliberate trade: the app is useless without a connection anyway (it is a
 * live stream), and loading remotely means every later fix to index.html shows
 * up here without anyone rebuilding or reinstalling the APK.
 *
 * The picture, however, is no longer the page's job.
 *
 * Inside a WebView, hls.js has to fetch every segment in JavaScript, remux it
 * to fragmented MP4 in JavaScript, and feed the result through Media Source
 * Extensions. That path cannot decode HEVC at all, it refuses any origin that
 * does not send a CORS header, and the remuxing itself costs real work on every
 * segment. ExoPlayer has none of those three problems: it hands the bytes to
 * the hardware decoder, it performs no CORS check, and it speaks HLS natively.
 * It is what the set-top box applications that play this channel well are
 * using, and the difference is not subtle.
 *
 * So the layout is a sandwich. The player draws into a TextureView at the
 * bottom of the stack; the WebView sits on top of it, transparent, and keeps
 * everything else - the header, the clocks, the source and quality menus, the
 * telemetry rail, the remote navigation.
 *
 * A TextureView rather than a SurfaceView on purpose. A SurfaceView punches a
 * hole through the window and is composited below it, which would demand a
 * transparent window background and a transparent theme, and would still be at
 * the mercy of how a particular television's compositor orders the two. A
 * TextureView is an ordinary view in the hierarchy: put it at index 0 and the
 * WebView is simply drawn over it. It costs a little more GPU and it is worth
 * every bit of that here, because none of this can be tested from where it is
 * written.
 *
 * The page decides where the picture goes. It is the only side that knows where
 * the stage sits between the two bars, so it measures that rectangle and sends
 * it over; this class only fits the video's aspect ratio inside it. And if the
 * native player cannot open a feed at all, it says so and the page falls back
 * to hls.js rather than showing a black screen.
 */
@OptIn(markerClass = UnstableApi.class)
public class MainActivity extends Activity {

	private static final String HOME = "https://kobolibra.github.io/worldmonitor/";
	private static final String HOME_HOST = "kobolibra.github.io";
	private static final int BACKDROP = 0xFF06070A;

	private static final long TARGET_OFFSET_MS = 18000L;
	private static final float MAX_LIVE_SPEED = 1.06f;
	private static final long START_TIMEOUT_MS = 20000L;
	private static final long REBUFFER_TIMEOUT_MS = 16000L;
	private static final long STABLE_PLAYBACK_MS = 15000L;

	private FrameLayout root;
	private WebView web;

	/** The view handed to us when the page enters HTML5 fullscreen. */
	private View customView;
	private WebChromeClient.CustomViewCallback customCallback;

	// ---- native playback ----
	private TextureView videoView;
	private ExoPlayer player;
	private final Handler ui = new Handler(Looper.getMainLooper());
	private Runnable statsTick;

	/** Stage rectangle in device pixels, as reported by the page. */
	private int stageX, stageY, stageW, stageH;
	private int videoW, videoH;
	private boolean muted;
	private int failures;
	private int webSession;
	private boolean rendered;
	private boolean positionNewStream;
	private boolean viewerPaused;
	private boolean foreground;
	private long backgroundAt;
	private long waitingSince;
	private long healthySince;

	@SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
	@Override
	protected void onCreate(Bundle saved) {
		super.onCreate(saved);

		// A news channel that blanks out after 30 seconds is not a news channel.
		getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

		root = new FrameLayout(this);
		// The backdrop is painted here now, because the two views above it are
		// both see-through: the TextureView only covers the stage rectangle, and
		// the WebView is transparent.
		root.setBackgroundColor(BACKDROP);

		videoView = new TextureView(this);
		videoView.setOpaque(true);
		videoView.setVisibility(View.GONE);
		// A remote must never land here: the picture is a focus target inside the
		// page, not in the view hierarchy.
		videoView.setFocusable(false);
		videoView.setFocusableInTouchMode(false);
		root.addView(videoView, new FrameLayout.LayoutParams(1, 1, Gravity.TOP | Gravity.START));

		web = new WebView(this);
		// Transparent whether or not the native player is running: the page paints
		// its own opaque background unless it has handed the picture over.
		web.setBackgroundColor(Color.TRANSPARENT);
		root.addView(web, new FrameLayout.LayoutParams(
				ViewGroup.LayoutParams.MATCH_PARENT,
				ViewGroup.LayoutParams.MATCH_PARENT));
		setContentView(root);

		// On a television the only input device is a remote, which arrives as
		// D-pad key events. Those events are delivered to whatever holds focus,
		// so if the WebView never takes focus the page never sees an arrow key
		// and none of its controls can be reached. This is the usual reason a
		// WebView app looks frozen to a remote while working fine under a touch
		// screen.
		web.setFocusable(true);
		web.setFocusableInTouchMode(true);
		web.requestFocus();

		WebSettings s = web.getSettings();
		s.setJavaScriptEnabled(true);
		// The page keeps the chosen source, quality and volume in localStorage.
		// Without this they reset on every launch.
		s.setDomStorageEnabled(true);
		// Without this the stream will not start until the user taps, which
		// defeats the point of a dedicated app.
		s.setMediaPlaybackRequiresUserGesture(false);
		s.setUseWideViewPort(true);
		s.setLoadWithOverviewMode(true);
		s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
		s.setJavaScriptCanOpenWindowsAutomatically(false);
		s.setSupportMultipleWindows(false);
		s.setAllowFileAccess(false);
		s.setAllowContentAccess(false);
		s.setBuiltInZoomControls(false);
		s.setDisplayZoomControls(false);
		s.setTextZoom(100);
		s.setCacheMode(WebSettings.LOAD_DEFAULT);

		// The manifest already disables Safe Browsing, but some vendor WebView
		// builds only honour it as a per instance setting, so both are set. The
		// check blocks the load on a reply from a Google service that is not
		// reachable here, and the page being loaded is a static file we publish
		// ourselves, so there is nothing for it to protect against.
		if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
			s.setSafeBrowsingEnabled(false);
		}

		// The channel the page uses to ask for playback. Only our own page is
		// ever loaded here, and any navigation off this host is handed to the
		// system browser before it can reach a WebView that has this attached.
		web.addJavascriptInterface(new Bridge(), "BbgPlayer");

		web.setWebViewClient(new WebViewClient() {
			@Override
			public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
				return route(r.getUrl());
			}

			@SuppressWarnings("deprecation")
			@Override
			public boolean shouldOverrideUrlLoading(WebView v, String url) {
				return route(Uri.parse(url));
			}

			/** Keep our own page inside the app; hand anything else to the browser. */
			private boolean route(Uri uri) {
				if (uri == null) return false;
				if (HOME_HOST.equalsIgnoreCase(uri.getHost())) return false;
				try {
					startActivity(new Intent(Intent.ACTION_VIEW, uri));
				} catch (Exception ignored) {
					// No browser installed. Swallowing beats crashing.
				}
				return true;
			}
		});

		web.setWebChromeClient(new WebChromeClient() {
			@Override
			public void onShowCustomView(View view, CustomViewCallback cb) {
				enterFullscreen(view, cb);
			}

			@Override
			public void onHideCustomView() {
				exitFullscreen();
			}
		});

		applyImmersive();

		if (saved != null) {
			web.restoreState(saved);
		} else {
			web.loadUrl(isTelevision() ? (HOME + "?tv=1") : HOME);
		}
	}

	// ------------------------------------------------------------------- bridge

	/**
	 * Everything arriving from the page. Every method hops to the main thread
	 * first: a JavascriptInterface call is delivered on a WebView worker thread,
	 * and both ExoPlayer and the view hierarchy insist on the main one.
	 */
	private class Bridge {
		@JavascriptInterface
		public void post(final String json) {
			if (json == null) return;
			ui.post(new Runnable() {
				@Override
				public void run() {
					handle(json);
				}
			});
		}
	}

	private void handle(String json) {
		JSONObject o;
		try {
			o = new JSONObject(json);
		} catch (Exception e) {
			return;
		}
		String a = o.optString("a", "");
		if ("play".equals(a)) {
			webSession = o.optInt("session", 0);
			startNative(o.optString("url", ""), o.optBoolean("muted", false));
		} else if ("stop".equals(a)) {
			releasePlayer();
		} else if ("rect".equals(a)) {
			double dpr = o.optDouble("dpr", 1.0);
			if (dpr <= 0) dpr = 1.0;
			stageX = (int) Math.round(o.optDouble("x", 0) * dpr);
			stageY = (int) Math.round(o.optDouble("y", 0) * dpr);
			stageW = (int) Math.round(o.optDouble("w", 0) * dpr);
			stageH = (int) Math.round(o.optDouble("h", 0) * dpr);
			layoutVideo();
		} else if (player == null) {
			// Everything below needs a player.
			return;
		} else if ("mute".equals(a)) {
			setMuted(o.optBoolean("on", false));
		} else if ("toggle".equals(a)) {
			viewerPaused = !viewerPaused;
			player.setPlayWhenReady(foreground && !viewerPaused);
		} else if ("live".equals(a)) {
			viewerPaused = false;
			goLive(player);
			player.setPlayWhenReady(foreground);
		} else if ("level".equals(a)) {
			applyLevel(o.optInt("h", -1));
		} else if ("volume".equals(a)) {
			float v = (float) o.optDouble("v", 1.0);
			player.setVolume(Math.max(0f, Math.min(1f, v)));
		}
	}

	/** Back to the page. Quoted as a JSON string, so no escaping can go wrong. */
	private void send(JSONObject o) {
		if (web == null || o == null) return;
		try {
			if (webSession > 0) o.put("session", webSession);
			final String js = "if(window.__bbgNativeEvent)window.__bbgNativeEvent("
					+ JSONObject.quote(o.toString()) + ");";
			web.evaluateJavascript(js, null);
		} catch (Exception ignored) {
		}
	}

	private void send(String type) {
		try {
			send(new JSONObject().put("t", type));
		} catch (Exception ignored) {
		}
	}

	// -------------------------------------------------------------- native player

	private void startNative(String url, boolean startMuted) {
		if (url == null || url.isEmpty()) {
			send("fallback");
			return;
		}
		releasePlayer();
		muted = startMuted;
		failures = 0;
		rendered = false;
		positionNewStream = true;
		viewerPaused = false;
		waitingSince = 0;
		healthySince = 0;
		videoW = 0;
		videoH = 0;

		try {
			// Buffer sizes in the same spirit as the web player: enough cushion to
			// ride out a bad minute on a long path, without sitting so far back
			// that the channel stops being live.
			DefaultLoadControl load = new DefaultLoadControl.Builder()
					.setBufferDurationsMs(20000, 60000, 2000, 5000)
					.build();

			player = new ExoPlayer.Builder(this)
					.setLoadControl(load)
					.build();
			player.setVideoTextureView(videoView);
			player.setVolume(muted ? 0f : 1f);
			player.addListener(new PlayerEvents(player));

			MediaItem item = new MediaItem.Builder()
					.setUri(Uri.parse(url))
					.setLiveConfiguration(new MediaItem.LiveConfiguration.Builder()
							.setTargetOffsetMs(TARGET_OFFSET_MS)
							.setMaxPlaybackSpeed(MAX_LIVE_SPEED)
							.build())
					.build();
			player.setMediaItem(item);
			player.prepare();
			player.setPlayWhenReady(foreground);
		} catch (RuntimeException | LinkageError error) {
			// A missing decoder, a device without the library, anything at all:
			// the page must not be left with nothing.
			releasePlayer();
			send("fallback");
			return;
		}

		videoView.setVisibility(View.VISIBLE);
		layoutVideo();
		startStats();
	}

	private void releasePlayer() {
		stopStats();
		ExoPlayer previous = player;
		player = null;
		if (previous != null) previous.release();
		if (videoView != null) videoView.setVisibility(View.GONE);
	}

	private void setMuted(boolean on) {
		muted = on;
		if (player != null) player.setVolume(on ? 0f : 1f);
	}

	/**
	 * A picked height is a real lock, not a ceiling that the adaptive logic may
	 * drift below whenever it feels like it - that behaviour was the single
	 * loudest complaint about the web player. Constraining minimum and maximum
	 * to the same height leaves exactly one rung eligible.
	 *
	 * ExoPlayer keeps one escape hatch of its own, and it is the right one: if
	 * no track satisfies the constraints at all, it plays something rather than
	 * nothing.
	 */
	private void applyLevel(int h) {
		if (player == null) return;
		try {
			TrackSelectionParameters.Builder b = player.getTrackSelectionParameters().buildUpon();
			if (h > 0) {
				b.setMaxVideoSize(Integer.MAX_VALUE, h);
				b.setMinVideoSize(0, h);
			} else {
				b.clearVideoSizeConstraints();
			}
			player.setTrackSelectionParameters(b.build());
		} catch (Exception ignored) {
		}
	}

	/** The variant ladder, so the page can offer the feed's real rungs. */
	private void sendTracks() {
		if (player == null) return;
		try {
			JSONArray list = new JSONArray();
			boolean[] seen = new boolean[8192];
			Tracks tracks = player.getCurrentTracks();
			for (Tracks.Group group : tracks.getGroups()) {
				if (group.getType() != C.TRACK_TYPE_VIDEO) continue;
				TrackGroup tg = group.getMediaTrackGroup();
				for (int i = 0; i < tg.length; i++) {
					Format f = tg.getFormat(i);
					int h = f.height;
					if (h <= 0 || h >= seen.length || seen[h]) continue;
					seen[h] = true;
					JSONObject t = new JSONObject();
					t.put("h", h);
					t.put("w", f.width > 0 ? f.width : 0);
					t.put("bps", f.bitrate > 0 ? f.bitrate : 0);
					list.put(t);
				}
			}
			if (list.length() == 0) return;
			send(new JSONObject().put("t", "tracks").put("list", list));
		} catch (Exception ignored) {
		}
	}

	private class PlayerEvents implements Player.Listener {
		private final ExoPlayer owner;

		PlayerEvents(ExoPlayer owner) {
			this.owner = owner;
		}

		@Override
		public void onPlaybackStateChanged(int state) {
			if (player != owner) return;
			if (state == Player.STATE_BUFFERING && !rendered) {
				send("loading");
			} else if (state == Player.STATE_READY && rendered) {
				send("playing");
			} else if (state == Player.STATE_ENDED) {
				recoverPlayback(owner, "Live stream ended");
			}
		}

		@Override
		public void onTimelineChanged(Timeline timeline, int reason) {
			if (player != owner || timeline.isEmpty() || !positionNewStream) return;
			Timeline.Window window = timeline.getWindow(owner.getCurrentMediaItemIndex(), new Timeline.Window());
			if (!window.isLive() || window.getDurationMs() <= 0) return;
			positionNewStream = false;
			long position = window.getDurationMs() - publishedOffset(window.getDurationMs());
			// Media3's configured target includes publishing lag when PDT is present.
			// Seed its live-speed controller with a position relative to the CDN window.
			if (Math.abs(position - owner.getCurrentPosition()) > 1500L) owner.seekTo(position);
		}

		@Override
		public void onRenderedFirstFrame() {
			if (player != owner) return;
			rendered = true;
			send("playing");
			sendTracks();
		}

		@Override
		public void onTracksChanged(Tracks tracks) {
			if (player == owner) sendTracks();
		}

		@Override
		public void onVideoSizeChanged(VideoSize size) {
			if (player != owner) return;
			videoW = size.width;
			videoH = size.height;
			layoutVideo();
		}

		@Override
		public void onPlayerError(PlaybackException error) {
			if (player == owner) recoverPlayback(owner, error.getErrorCodeName());
		}
	}

	// Keep the selected tracks, decoder surface and position controls attached
	// across a transient live-window or transport failure.
	private void recoverPlayback(ExoPlayer owner, String reason) {
		if (player != owner) return;
		Log.w("BloombergLive", reason);
		if (++failures >= 2) {
			releasePlayer();
			send("fallback");
			return;
		}
		healthySince = waitingSince = 0;
		rendered = false;
		positionNewStream = true;
		send("loading");
		if (owner.getPlaybackState() != Player.STATE_IDLE) owner.stop();
		owner.seekToDefaultPosition();
		owner.prepare();
		owner.setPlayWhenReady(foreground && !viewerPaused);
	}

	private void checkPlayback(long now) {
		ExoPlayer current = player;
		if (current == null || !foreground || viewerPaused) {
			waitingSince = healthySince = 0;
			return;
		}
		if (current.isPlaying() && rendered) {
			waitingSince = 0;
			if (healthySince == 0) healthySince = now;
			if (now - healthySince >= STABLE_PLAYBACK_MS) failures = 0;
			return;
		}
		healthySince = 0;
		if (waitingSince == 0) waitingSince = now;
		if (now - waitingSince >= (rendered ? REBUFFER_TIMEOUT_MS : START_TIMEOUT_MS)) {
			recoverPlayback(current, rendered ? "Live playback stalled" : "No first frame");
		}
	}

	private static long publishedOffset(long duration) {
		return Math.min(TARGET_OFFSET_MS, Math.max(0L, duration - 1000L));
	}

	private void goLive(ExoPlayer current) {
		Timeline timeline = current.getCurrentTimeline();
		if (!timeline.isEmpty() && current.isCurrentMediaItemLive()) {
			long duration = timeline.getWindow(current.getCurrentMediaItemIndex(), new Timeline.Window()).getDurationMs();
			if (duration > 0) {
				current.seekTo(duration - publishedOffset(duration));
				return;
			}
		}
		current.seekToDefaultPosition();
	}

	// ------------------------------------------------------------------ telemetry

	private void startStats() {
		stopStats();
		statsTick = new Runnable() {
			@Override
			public void run() {
				checkPlayback(SystemClock.elapsedRealtime());
				pushStats();
				if (statsTick == this) ui.postDelayed(this, 1000);
			}
		};
		ui.postDelayed(statsTick, 1000);
	}

	private void stopStats() {
		if (statsTick != null) {
			ui.removeCallbacks(statsTick);
			statsTick = null;
		}
	}

	private void pushStats() {
		if (player == null) return;
		try {
			JSONObject o = new JSONObject();
			o.put("t", "stats");

			long ahead = player.getTotalBufferedDuration();
			o.put("buf", Math.max(0L, ahead) / 1000.0);

			Timeline timeline = player.getCurrentTimeline();
			if (!timeline.isEmpty() && player.isCurrentMediaItemLive()) {
				Timeline.Window window = timeline.getWindow(player.getCurrentMediaItemIndex(), new Timeline.Window());
				long duration = window.getDurationMs();
				long edge = duration == C.TIME_UNSET ? C.TIME_UNSET
						: Math.max(0L, duration - player.getCurrentPosition());
				long wall = player.getCurrentLiveOffset();
				boolean stamped = window.windowStartTimeMs != C.TIME_UNSET && wall >= 0 && wall <= 300000L;
				if (edge != C.TIME_UNSET) o.put("edge", edge / 1000.0);
				if (stamped || edge != C.TIME_UNSET) o.put("lat", (stamped ? wall : edge) / 1000.0);
				o.put("true", stamped);
				o.put("target", (duration > 0 ? publishedOffset(duration) : TARGET_OFFSET_MS) / 1000.0);
			}

			Format f = player.getVideoFormat();
			if (f != null) {
				if (f.bitrate > 0) o.put("bps", f.bitrate);
				if (f.width > 0) o.put("w", f.width);
				if (f.height > 0) o.put("h", f.height);
			}
			o.put("muted", muted);
			o.put("paused", viewerPaused);
			send(o);
		} catch (Exception ignored) {
		}
	}

	// -------------------------------------------------------------------- layout

	/**
	 * Fit the picture inside the rectangle the page reported, preserving the
	 * feed's aspect ratio.
	 *
	 * A TextureView stretches whatever it is given to its own bounds, so without
	 * this the image would be distorted rather than letterboxed. Scaling up to
	 * fill instead would crop, and on this channel the crop would take the
	 * ticker along the bottom and the news band down the side - the parts of the
	 * frame this feed is watched for.
	 */
	private void layoutVideo() {
		if (videoView == null) return;
		if (stageW <= 0 || stageH <= 0) return;

		int w = stageW;
		int h = stageH;
		if (videoW > 0 && videoH > 0) {
			double ar = (double) videoW / (double) videoH;
			if (stageW / (double) stageH > ar) {
				h = stageH;
				w = (int) Math.round(stageH * ar);
			} else {
				w = stageW;
				h = (int) Math.round(stageW / ar);
			}
		}
		if (w <= 0 || h <= 0) return;

		FrameLayout.LayoutParams lp =
				new FrameLayout.LayoutParams(w, h, Gravity.TOP | Gravity.START);
		lp.leftMargin = stageX + (stageW - w) / 2;
		lp.topMargin = stageY + (stageH - h) / 2;
		videoView.setLayoutParams(lp);
	}

	// ------------------------------------------------------------------ television

	/**
	 * Whether this device is a television.
	 *
	 * The page cannot work this out for itself with any confidence: a TV box
	 * reports a perfectly ordinary Android user agent, and screen size alone
	 * does not distinguish a television from a large tablet. The host does know,
	 * so it says so in the query string and the page switches to a layout meant
	 * to be driven by a remote from across a room.
	 */
	private boolean isTelevision() {
		try {
			UiModeManager ui = (UiModeManager) getSystemService(Context.UI_MODE_SERVICE);
			if (ui != null && ui.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION) {
				return true;
			}
		} catch (Exception ignored) {
			// Fall through to the feature check.
		}
		try {
			PackageManager pm = getPackageManager();
			if (pm != null) {
				return pm.hasSystemFeature("android.software.leanback")
						|| pm.hasSystemFeature("android.hardware.type.television");
			}
		} catch (Exception ignored) {
			// Treat an unanswerable question as "not a television".
		}
		return false;
	}

	// ---------------------------------------------------------------- fullscreen

	/**
	 * The page's fullscreen button calls requestFullscreen() on the video.
	 * WebView does not act on that by itself - it hands the host app a view and
	 * expects the app to display it. A wrapper that omits this is the usual
	 * reason the fullscreen button in a WebView app appears to do nothing.
	 */
	private void enterFullscreen(View view, WebChromeClient.CustomViewCallback cb) {
		if (customView != null) {
			cb.onCustomViewHidden();
			return;
		}
		customView = view;
		customCallback = cb;
		view.setBackgroundColor(0xFF000000);
		root.addView(view, new FrameLayout.LayoutParams(
				ViewGroup.LayoutParams.MATCH_PARENT,
				ViewGroup.LayoutParams.MATCH_PARENT));
		web.setVisibility(View.GONE);
		// The fullscreen view now owns the screen, so it has to own the remote too.
		view.setFocusable(true);
		view.setFocusableInTouchMode(true);
		view.requestFocus();
		applyImmersive();
	}

	private void exitFullscreen() {
		if (customView == null) return;
		root.removeView(customView);
		customView = null;
		web.setVisibility(View.VISIBLE);
		web.requestFocus();
		if (customCallback != null) {
			customCallback.onCustomViewHidden();
			customCallback = null;
		}
		applyImmersive();
	}

	// -------------------------------------------------------------------- chrome

	@SuppressWarnings("deprecation")
	private void applyImmersive() {
		getWindow().getDecorView().setSystemUiVisibility(
				View.SYSTEM_UI_FLAG_LAYOUT_STABLE
						| View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
						| View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
						| View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
						| View.SYSTEM_UI_FLAG_FULLSCREEN
						| View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
	}

	@Override
	public void onWindowFocusChanged(boolean hasFocus) {
		super.onWindowFocusChanged(hasFocus);
		if (hasFocus) {
			applyImmersive();
			// Coming back from a system dialog or a home button trip, focus can
			// land on the decor view and the remote goes dead again.
			if (customView == null && web != null) web.requestFocus();
		}
	}

	// ------------------------------------------------------------------ lifecycle

	@Override
	public void onBackPressed() {
		if (customView != null) {
			exitFullscreen();
			return;
		}
		if (web != null && web.canGoBack()) {
			web.goBack();
			return;
		}
		super.onBackPressed();
	}

	@Override
	protected void onSaveInstanceState(Bundle out) {
		super.onSaveInstanceState(out);
		if (web != null) web.saveState(out);
	}

	@Override
	protected void onStart() {
		super.onStart();
		foreground = true;
		waitingSince = 0;
		if (player != null && !viewerPaused) {
			if (backgroundAt != 0 && SystemClock.elapsedRealtime() - backgroundAt >= 12000L
					&& player.isCurrentMediaItemLive()) {
				goLive(player);
			}
			player.setPlayWhenReady(true);
		}
		backgroundAt = 0;
	}

	@Override
	protected void onStop() {
		super.onStop();
		foreground = false;
		backgroundAt = SystemClock.elapsedRealtime();
		if (player != null) player.setPlayWhenReady(false);
	}

	@Override
	protected void onDestroy() {
		releasePlayer();
		if (web != null) {
			root.removeView(web);
			web.destroy();
			web = null;
		}
		super.onDestroy();
	}
}
