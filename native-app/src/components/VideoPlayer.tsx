// ── Video player ─────────────────────────────────────────────────────────────
//
// Deliberately NOT inside a <Modal>. Minimising has to keep playback running,
// and a Modal unmounts its children when it closes — the <Video> would be torn
// down and restart from zero. So this is an in-tree overlay that morphs between
// fullscreen and a small floating window, keeping the same element alive.
// Living in the tree also means it sits inside the app's GestureHandlerRootView,
// which is what makes pinch-to-zoom work.
//
// It streams: playback starts as soon as enough has arrived rather than waiting
// for the whole file. The byte counter is derived — expo-av reports how many
// SECONDS are buffered, not bytes, so downloaded bytes are that fraction of the
// total size (fetched once with a HEAD request). It is an estimate, and the
// code says so rather than pretending to precision it doesn't have.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ActivityIndicator,
  Animated, PanResponder, Dimensions, Pressable,
} from 'react-native';
import { Video, ResizeMode, AVPlaybackStatus, Audio } from 'expo-av';
import { playbackReason, failureHint, isBackgroundAudioRefusal } from '../videoFailure';
// The mode the rest of the app leaves behind, so the retry below changes one
// thing about it and not the others.
import { PLAYBACK_MODE } from '../voiceRecorder';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { Ionicons } from '@expo/vector-icons';
import { C } from '../theme';
import { fmtBytes } from '../download';
import {
  msFromTouch, fraction, clampSeek, nextSpeed, speedLabel, canChangeSpeed,
  videoIsOpen, videoJustEnded, openTimedOut, OPEN_TIMEOUT_MS,
} from '../videoControls';
import { mediaSource } from '../mediaSource';

export type VideoItem = {
  id: number | string;
  url: string;
  name: string;
  /**
   * Where the file came from, when `url` is a copy saved on this device.
   *
   * Without it a local copy that will not play is a dead end: Retry replays
   * the same bytes, which fail the same way, for ever. See onLocalBroken.
   */
  remoteUrl?: string;
};

type Props = {
  item: VideoItem | null;
  /**
   * The copy saved on this device cannot be played — throw it away and fetch
   * it again.
   *
   * Reported with a photograph: "Saved on this device", and
   * java.io.EOFException, which is the player reaching the end of the file
   * before the container said it should — a truncated download. Retry only
   * bumped an attempt counter and played the SAME file, so the video was
   * permanently unplayable with a button on it promising otherwise.
   */
  onLocalBroken?: (item: VideoItem) => void;
  playlist: VideoItem[];
  minimized: boolean;
  onMinimize: () => void;
  onExpand: () => void;
  onClose: () => void;
  onSelect: (item: VideoItem) => void;
};

const MINI_W = 190;
const MINI_H = 112;

function fmtTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const mm = h ? String(m % 60).padStart(2, '0') : String(m);
  return `${h ? h + ':' : ''}${mm}:${String(s % 60).padStart(2, '0')}`;
}

export default function VideoPlayer({
  item, playlist, minimized, onMinimize, onExpand, onClose, onSelect, onLocalBroken,
}: Props) {
  const videoRef = useRef<Video>(null);
  const win = Dimensions.get('window');

  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(true);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  // What the player actually said, cleaned of anything identifying.
  //
  // This used to be thrown away at all three places a video can fail, leaving
  // one message for every cause — which is why two reports of "it will not
  // play" were answered by guessing. See ../videoFailure.ts.
  const [reason, setReason] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playableMs, setPlayableMs] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [fit, setFit] = useState<ResizeMode>(ResizeMode.CONTAIN);
  const [controls, setControls] = useState(true);
  const [scrubbing, setScrubbing] = useState(false);
  const [scrubMs, setScrubMs] = useState(0);
  // Wound back for the finish being reported now. A ref rather than state: it
  // is read and written inside the status handler, which arrives several times
  // a second, and a re-render per update would be a waste of a phone.
  const rewound = useRef(false);

  const index = item ? playlist.findIndex(p => String(p.id) === String(item.id)) : -1;
  const hasNext = index >= 0 && index < playlist.length - 1;
  const hasPrev = index > 0;

  // ── Total size, once per video ────────────────────────────────────────────
  const isLocal = !!item?.url?.startsWith('file://');
  useEffect(() => {
    if (!item?.url) return;
    let alive = true;
    setTotalBytes(0);
    // A downloaded copy is already whole — HEAD on a file:// URL means nothing.
    if (isLocal) return () => { alive = false; };
    fetch(item.url, { method: 'HEAD' })
      .then(r => {
        const len = parseInt(r.headers.get('content-length') || '0', 10);
        if (alive && len > 0) setTotalBytes(len);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [item?.url]);

  // A different video starts over.
  useEffect(() => {
    setReady(false); setFailed(false); setBuffering(true);
    setPosition(0); setDuration(0); setPlayableMs(0); setAttempt(0);
    setReason('');
    rewound.current = false;
  }, [item?.url]);

  // A deadline on opening.
  //
  // If nothing loads then nothing errors either, so without this the spinner
  // stays for the life of the screen with no Retry to press — killing the app
  // was the only way out, which is what was reported. Failing is a poor
  // outcome; it is a poor outcome somebody can act on.
  useEffect(() => {
    if (!item?.url || ready || failed) return;
    const t = setTimeout(() => {
      if (openTimedOut({ ready: false, failed: false, waitedMs: OPEN_TIMEOUT_MS })) {
        setFailed(true);
        // Distinct from an error: nothing failed, nothing arrived either.
        setReason('Timed out opening');
      }
    }, OPEN_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [item?.url, attempt, ready, failed]);

  // Auto-hide the controls while playing, so they don't sit over the picture.
  useEffect(() => {
    if (!controls || !playing || minimized) return;
    const t = setTimeout(() => setControls(false), 3200);
    return () => clearTimeout(t);
  }, [controls, playing, minimized]);

  const onStatus = useCallback((st: AVPlaybackStatus) => {
    if (!st.isLoaded) {
      if ((st as any).error) { setFailed(true); setReason(playbackReason((st as any).error)); }
      return;
    }
    setFailed(false);
    setBuffering(!!st.isBuffering);
    setPlaying(!!st.isPlaying);
    // ── Back to the start on finishing ───────────────────────────────────────
    //
    // The position is shown as zero rather than as the duration, and shown
    // from here rather than left to the seek's own status update: the update
    // this is handling says "at the end", so taking it at its word first would
    // put the bar hard right and the time on the full length for a frame
    // before the rewind landed. The video is over; the bar should say so.
    const ended = videoJustEnded(st);
    if (!scrubbing) setPosition(ended ? 0 : (st.positionMillis || 0));
    setDuration(st.durationMillis || 0);
    setPlayableMs((st as any).playableDurationMillis ?? 0);
    // Open means LOADED. Asking whether it had started playing meant a video
    // that opened but did not begin — audio focus held elsewhere, the play
    // call refused, simply paused at zero — was indistinguishable from one
    // that never opened, and the spinner sat over a working picture until the
    // app was killed. See videoControls.videoIsOpen.
    if (videoIsOpen(st)) setReady(true);
    // Finishing does NOT start the next one. Asked for, and right: a video
    // running on from the one somebody chose spends their data on something
    // they did not ask to watch, and on these connections that is the
    // expensive kind of surprise. The skip button beside the play button is
    // how you get to the next one.
    //
    // What finishing DOES do is wind back, so that the skip button is not the
    // only thing left to press.
    if (ended) {
      // Latched, and cleared again by playback actually running. A seek
      // produces a status update of its own, and on a player that still has
      // didJustFinish set on it an unlatched rewind would ask for the same
      // seek that provoked it — a loop with a device in it. Once per finish is
      // also simply what is meant.
      if (!rewound.current) {
        rewound.current = true;
        // PARKED at the start, not restarted from it — and the two have to be
        // asked for together.
        //
        // A bare setPositionAsync(0) would have replayed the video on the
        // spot, over and over. Nothing clears expo-av's shouldPlay flag when a
        // video finishes (SimpleExoPlayerData only emits didJustFinish), the
        // flag was set true by this element's shouldPlay prop, and a seek ends
        // in playPlayerWithRateAndMuteIfNecessary — which plays, because by
        // that flag it still should. An endless replay is the one outcome here
        // worse than doing nothing: it spends the data of people who pay for
        // it by the megabyte on a video they already watched.
        //
        // Writing shouldPlay false in the SAME call is what makes it a park:
        // the flag is read from this status before the seek, so the player is
        // put to sleep, moved to zero, and left there. Play then means play.
        videoRef.current?.setStatusAsync({ positionMillis: 0, shouldPlay: false }).catch(() => {});
      }
      // The controls hide themselves while playing, so by the end of a video
      // they are usually gone — and "tap play again" needs a play button to
      // tap. Bringing them back is part of the same request, not a separate
      // flourish: the auto-hide only runs while something is playing, so they
      // now stay up.
      setControls(true);
    } else if (st.isPlaying) {
      rewound.current = false;
    }
  }, [scrubbing]);

  const togglePlay = useCallback(() => {
    if (playing) { videoRef.current?.pauseAsync().catch(() => {}); return; }
    // A REFUSAL TO START IS NOT SILENCE.
    //
    // Reported as: the video opens, shows its first frame and its length, and
    // tapping play does nothing at all. Nothing is exactly what this did — the
    // rejection went into an empty catch, so a player that could not begin
    // looked identical to a button that had not been pressed.
    //
    // onError does not cover it: a file whose container parses and whose
    // first frame draws has already loaded, and what fails afterwards fails
    // here, when the decoder is actually asked for frames.
    videoRef.current?.playAsync().catch(async (e: any) => {
      const why = playbackReason(e);
      // ── The refusal that is not about the video ────────────────────────
      //
      // "AudioFocusNotAcquiredException: This experience is currently in the
      // background" — said while the person is looking at the player. expo-av
      // keeps a paused flag set on host pause and cleared on host resume, and
      // a resume that does not reach it leaves the flag stuck; the audio mode
      // this app leaves behind (voiceRecorder's, staysActiveInBackground
      // false) is what turns that stale flag into a refusal.
      //
      // Neither half is worth arguing with from here. Saying the audio may
      // continue in the background makes the check pass, and for this player
      // it is also true: it has a floating window that keeps playing, and the
      // app holds a foreground service. Tried ONCE — a second failure is a
      // real one and is shown.
      if (isBackgroundAudioRefusal(why)) {
        try {
          await Audio.setAudioModeAsync({ ...PLAYBACK_MODE, staysActiveInBackground: true });
          await videoRef.current?.playAsync();
          return;
        } catch (again: any) {
          setFailed(true);
          setReason(playbackReason(again) || why || 'The player refused to start');
          return;
        }
      }
      setFailed(true);
      setReason(why || 'The player refused to start');
    });
  }, [playing]);

  // Read through a ref, never from the closure. Everything below that touches
  // the duration runs inside a PanResponder built once on the first render,
  // where the video has not loaded and the duration is 0 — see
  // src/videoControls.ts for why that made the bar do nothing.
  const durationRef = useRef(0);
  durationRef.current = duration;

  function seekTo(ms: number) {
    videoRef.current?.setPositionAsync(clampSeek(ms, durationRef.current)).catch(() => {});
  }

  // ── Playback speed ────────────────────────────────────────────────────────
  const [rate, setRate] = useState(1);
  const cycleSpeed = useCallback(() => {
    const next = nextSpeed(rate);
    setRate(next);
    // `true` keeps the pitch corrected: at 1.5x without it everybody sounds
    // like a chipmunk, which is not what a speed control is for.
    videoRef.current?.setRateAsync(next, true).catch(() => {});
  }, [rate]);

  // ── Pinch zoom (fullscreen only) ──────────────────────────────────────────
  const [zoom, setZoom] = useState(1);
  const zoomStart = useRef(1);
  const pinch = Gesture.Pinch()
    .onStart(() => { zoomStart.current = zoom; })
    .onUpdate(e => setZoom(Math.min(4, Math.max(1, zoomStart.current * e.scale))))
    .enabled(!minimized)
    .runOnJS(true);

  // ── Draggable floating window ─────────────────────────────────────────────
  const pos = useRef(new Animated.ValueXY({ x: win.width - MINI_W - 12, y: 90 })).current;
  const dragResponder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 4 || Math.abs(g.dy) > 4,
      onPanResponderGrant: () => {
        pos.extractOffset();
      },
      onPanResponderMove: Animated.event([null, { dx: pos.x, dy: pos.y }], { useNativeDriver: false }),
      onPanResponderRelease: () => { pos.flattenOffset(); },
    }),
  ).current;

  const progressFrac = fraction(scrubbing ? scrubMs : position, duration);
  const bufferedFrac = fraction(playableMs, duration);
  // Bytes are inferred from how much of the DURATION is buffered — expo-av
  // does not report bytes. Honest approximation, not a real byte counter.
  const downloadedBytes = totalBytes ? Math.round(totalBytes * bufferedFrac) : 0;

  // ── Seek bar ──────────────────────────────────────────────────────────────
  const barW = useRef(0);
  // Declared before the PanResponder: its release handler reads the live value,
  // since the responder closes over the first render's state.
  const scrubMsRef = useRef(0);
  scrubMsRef.current = scrubMs;
  const seekResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (e) => {
        setScrubbing(true);
        setControls(true);
        setScrubMs(msFromTouch(e.nativeEvent.locationX, barW.current, durationRef.current));
      },
      onPanResponderMove: (e, g) => {
        const x = e.nativeEvent.locationX ?? g.moveX;
        setScrubMs(msFromTouch(x, barW.current, durationRef.current));
      },
      onPanResponderRelease: () => {
        seekTo(scrubMsRef.current);
        setScrubbing(false);
      },
    }),
  ).current;
  // Every hook above must run on every render. The early return used to sit
  // in the middle of them, so opening a video (item: null -> set) changed the
  // hook count between renders and React threw — which is the crash on tapping
  // a video in the chat.
  if (!item) return null;

  const videoEl = (
    <Video
      key={`${item.url}#${attempt}`}
      ref={videoRef}
      source={mediaSource(item.url)}
      style={StyleSheet.absoluteFill}
      resizeMode={fit}
      shouldPlay
      isLooping={false}
      progressUpdateIntervalMillis={300}
      onPlaybackStatusUpdate={onStatus}
      // The one callback that means "the first frame can be shown". It was
      // not being used at all, which is why a loaded-but-paused video had
      // nothing to announce itself with.
      onReadyForDisplay={() => setReady(true)}
      onError={(e: any) => { setFailed(true); setReason(playbackReason(e)); }}
    />
  );

  // ── Minimised: a small draggable window that keeps playing ────────────────
  if (minimized) {
    return (
      <Animated.View
        style={[s.mini, { transform: pos.getTranslateTransform() }]}
        {...dragResponder.panHandlers}
      >
        <View style={s.miniInner}>
          {videoEl}
          <Pressable style={StyleSheet.absoluteFill} onPress={onExpand} />
          <View style={s.miniBar}>
            <TouchableOpacity onPress={togglePlay} hitSlop={hit8}>
              <Ionicons name={playing ? 'pause' : 'play'} size={16} color="#fff" />
            </TouchableOpacity>
            <View style={s.miniTrack}>
              <View style={[s.miniFill, { width: `${Math.round(progressFrac * 100)}%` }]} />
            </View>
            <TouchableOpacity onPress={onClose} hitSlop={hit8}>
              <Ionicons name="close" size={16} color="#fff" />
            </TouchableOpacity>
          </View>
          {buffering && !failed && (
            <View style={s.centre} pointerEvents="none">
              <ActivityIndicator color="#fff" />
            </View>
          )}
        </View>
      </Animated.View>
    );
  }

  // ── Fullscreen ────────────────────────────────────────────────────────────
  return (
    <View style={s.full}>
      <GestureDetector gesture={pinch}>
        <View style={StyleSheet.absoluteFill}>
          <Animated.View style={[StyleSheet.absoluteFill, { transform: [{ scale: zoom }] }]}>
            {videoEl}
          </Animated.View>
          {/* Tap toggles the controls; double tap switches fit-to-screen. */}
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setControls(c => !c)}
            onLongPress={() => setFit(f => (f === ResizeMode.CONTAIN ? ResizeMode.COVER : ResizeMode.CONTAIN))}
          />
        </View>
      </GestureDetector>

      {(buffering || !ready) && !failed && (
        <View style={s.centre} pointerEvents="none">
          <ActivityIndicator size="large" color="#fff" />
          <Text style={s.centreText}>
            {isLocal
              ? 'Opening…'
              : totalBytes
              ? `${fmtBytes(downloadedBytes)} of ${fmtBytes(totalBytes)}`
              : ready ? 'Buffering…' : 'Loading…'}
          </Text>
        </View>
      )}

      {failed && (
        <View style={s.centre}>
          <Ionicons name="alert-circle-outline" size={46} color="#94a3b8" />
          <Text style={s.centreText}>Couldn’t play this video</Text>
          {/* What the player said. Two reports of "it will not play", from
              both ends, were answered by guessing because this line did not
              exist — the reason was thrown away at every point it arrived.
              Written to be legible in a photograph of a phone, which is how
              these reports reach me. */}
          {!!failureHint(reason) && <Text style={s.failHint}>{failureHint(reason)}</Text>}
          {!!reason && <Text style={s.failReason}>{reason}</Text>}
          <TouchableOpacity
            style={s.retry}
            onPress={() => {
              setFailed(false); setReady(false); setBuffering(true);
              // A local file that failed will fail again: the bytes do not
              // change between attempts. Hand it back to be discarded and
              // re-fetched, and only then try again.
              if (isLocal && item && onLocalBroken) onLocalBroken(item);
              setAttempt(a => a + 1);
            }}
          >
            <Text style={s.retryText}>
              {isLocal && onLocalBroken ? 'Download again' : 'Retry'}
            </Text>
          </TouchableOpacity>
        </View>
      )}

      {controls && (
        <>
          {/* Top bar: name, size, minimise, close */}
          <View style={s.topBar}>
            <TouchableOpacity onPress={onMinimize} style={s.iconBtn} hitSlop={hit8}>
              <Ionicons name="contract-outline" size={22} color="#fff" />
            </TouchableOpacity>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={s.title} numberOfLines={1}>{item.name}</Text>
              <Text style={s.sub} numberOfLines={1}>
                {isLocal ? 'Saved on this device' : totalBytes ? fmtBytes(totalBytes) : '…'}
                {!isLocal && totalBytes && bufferedFrac < 0.999
                  ? `  ·  ${fmtBytes(downloadedBytes)} downloaded`
                  : !isLocal && totalBytes ? '  ·  downloaded' : ''}
                {zoom > 1.01 ? `  ·  ${zoom.toFixed(1)}x` : ''}
              </Text>
            </View>
            <TouchableOpacity onPress={() => setZoom(z => (z > 1.01 ? 1 : 2))} style={s.iconBtn} hitSlop={hit8}>
              <Ionicons name={zoom > 1.01 ? 'search-outline' : 'search'} size={21} color="#fff" />
            </TouchableOpacity>
            <TouchableOpacity onPress={onClose} style={s.iconBtn} hitSlop={hit8}>
              <Ionicons name="close" size={24} color="#fff" />
            </TouchableOpacity>
          </View>

          {/* Bottom: seek bar with buffered-ahead, times, transport */}
          <View style={s.bottom}>
            <View
              style={s.trackWrap}
              onLayout={(e) => { barW.current = e.nativeEvent.layout.width; }}
              {...seekResponder.panHandlers}
            >
              <View style={s.track} />
              <View style={[s.buffered, { width: `${Math.round(bufferedFrac * 100)}%` }]} />
              <View style={[s.played, { width: `${Math.round(progressFrac * 100)}%` }]} />
              <View style={[s.knob, { left: `${Math.round(progressFrac * 100)}%` }]} />
            </View>

            <View style={s.timeRow}>
              <Text style={s.time}>{fmtTime(scrubbing ? scrubMs : position)}</Text>
              {/* Asked for: the video player should have speed control. On the
                  time row rather than in the transport, which is already five
                  buttons wide — and beside the duration, which is what the
                  speed is changing. Hidden until the video has a duration: a
                  rate cannot be applied to something still loading, and a
                  control that does nothing teaches people it does nothing. */}
              {canChangeSpeed(duration) && (
                <TouchableOpacity onPress={cycleSpeed} style={s.speedBtn} hitSlop={hit8}>
                  <Text style={[s.time, rate !== 1 && s.speedOn]}>{speedLabel(rate)}</Text>
                </TouchableOpacity>
              )}
              <Text style={s.time}>{fmtTime(duration)}</Text>
            </View>

            <View style={s.transport}>
              <TouchableOpacity
                onPress={() => hasPrev && onSelect(playlist[index - 1])}
                disabled={!hasPrev}
                style={s.iconBtn}
                hitSlop={hit8}
              >
                <Ionicons name="play-skip-back" size={24} color={hasPrev ? '#fff' : '#475569'} />
              </TouchableOpacity>

              <TouchableOpacity onPress={() => seekTo(position - 10000)} style={s.iconBtn} hitSlop={hit8}>
                <Ionicons name="play-back" size={24} color="#fff" />
              </TouchableOpacity>

              <TouchableOpacity onPress={togglePlay} style={s.playBtn}>
                <Ionicons name={playing ? 'pause' : 'play'} size={30} color="#0f172a" />
              </TouchableOpacity>

              <TouchableOpacity onPress={() => seekTo(position + 10000)} style={s.iconBtn} hitSlop={hit8}>
                <Ionicons name="play-forward" size={24} color="#fff" />
              </TouchableOpacity>

              <TouchableOpacity
                onPress={() => hasNext && onSelect(playlist[index + 1])}
                disabled={!hasNext}
                style={s.iconBtn}
                hitSlop={hit8}
              >
                <Ionicons name="play-skip-forward" size={24} color={hasNext ? '#fff' : '#475569'} />
              </TouchableOpacity>
            </View>

            {playlist.length > 1 && (
              <Text style={s.count}>{index + 1} / {playlist.length}</Text>
            )}
          </View>
        </>
      )}
    </View>
  );
}

const hit8 = { top: 8, bottom: 8, left: 8, right: 8 };

const s = StyleSheet.create({
  full: { ...StyleSheet.absoluteFillObject, backgroundColor: '#000', zIndex: 60 },
  centre: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', gap: 10 },
  centreText: { color: '#e2e8f0', fontSize: 13.5 },
  // The hint reads first and the raw reason sits under it, dimmer and
  // smaller: one is for the person, the other is for whoever they show it to.
  failHint: { color: '#cbd5e1', fontSize: 12.5, marginTop: 6, textAlign: 'center', paddingHorizontal: 24 },
  failReason: { color: '#7c8da3', fontSize: 11, marginTop: 4, textAlign: 'center', paddingHorizontal: 24 },
  retry: {
    marginTop: 4, paddingHorizontal: 24, paddingVertical: 9, borderRadius: 18,
    borderWidth: 1, borderColor: '#e2e8f0',
  },
  retryText: { color: '#e2e8f0', fontSize: 14, fontWeight: '700' },

  topBar: {
    position: 'absolute', top: 0, left: 0, right: 0,
    flexDirection: 'row', alignItems: 'center', gap: 6,
    paddingTop: 44, paddingHorizontal: 10, paddingBottom: 12,
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  title: { color: '#fff', fontSize: 14.5, fontWeight: '700' },
  sub: { color: '#94a3b8', fontSize: 11.5, marginTop: 2 },
  iconBtn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },

  bottom: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    paddingHorizontal: 16, paddingBottom: 26, paddingTop: 10,
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  trackWrap: { height: 26, justifyContent: 'center' },
  track: { height: 3, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.22)' },
  buffered: {
    position: 'absolute', height: 3, borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.42)',
  },
  played: { position: 'absolute', height: 3, borderRadius: 2, backgroundColor: C.accent },
  knob: {
    position: 'absolute', width: 13, height: 13, borderRadius: 7,
    backgroundColor: '#fff', marginLeft: -6,
  },
  timeRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 2 },
  // Padded rather than sized: the label swaps between "1×" and "1.25×", and a
  // fixed width would either clip the long one or leave a hole beside the short.
  speedBtn: { paddingHorizontal: 10, paddingVertical: 2 },
  speedOn: { color: C.accent ?? '#38bdf8', fontWeight: '700' },
  time: { color: '#cbd5e1', fontSize: 11.5, fontVariant: ['tabular-nums'] },
  transport: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: 14, marginTop: 8,
  },
  playBtn: {
    width: 58, height: 58, borderRadius: 29, backgroundColor: '#fff',
    alignItems: 'center', justifyContent: 'center',
  },
  count: { color: '#94a3b8', fontSize: 11.5, textAlign: 'center', marginTop: 8 },

  mini: {
    position: 'absolute', top: 0, left: 0, width: MINI_W, height: MINI_H, zIndex: 60,
  },
  miniInner: {
    flex: 1, borderRadius: 12, overflow: 'hidden', backgroundColor: '#000',
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)',
  },
  miniBar: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 8, paddingVertical: 6,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  miniTrack: { flex: 1, height: 2.5, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.25)' },
  miniFill: { height: 2.5, borderRadius: 2, backgroundColor: C.accent },
});
