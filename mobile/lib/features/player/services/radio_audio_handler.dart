import 'dart:async';
import 'package:audio_service/audio_service.dart';
import 'package:audio_session/audio_session.dart';
import 'package:just_audio/just_audio.dart';
import '../../stations/domain/models/station.dart';
import '../domain/models/now_playing_info.dart';

/// Factory initializer creating the persistent system AudioService instance
Future<RadioAudioHandler> initAudioHandler() async {
  return await AudioService.init(
    builder: () => RadioAudioHandler(),
    config: const AudioServiceConfig(
      androidNotificationChannelId: 'com.pulsecast.radio.channel.audio',
      androidNotificationChannelName: 'PulseCast Radio Playback',
      androidNotificationOngoing: true,
      androidStopForegroundOnPause: true,
      androidNotificationIcon: 'mipmap/ic_launcher',
    ),
  );
}

/// Single persistent AudioHandler managing the internet radio lifecycle,
/// background playback, lock-screen controls, and reconnection logic.
class RadioAudioHandler extends BaseAudioHandler with SeekHandler {
  final AudioPlayer _player;
  final bool _hasInjectedPlayer;
  AudioPlayer? _channel6Player;

  Station? _currentStation;
  int _reconnectAttempts = 0;
  static const int _maxReconnectAttempts = 3;
  static const Duration _channel6StalePauseThreshold = Duration(seconds: 4);
  static const Duration _channel6ResumeWatchdogTimeout =
      Duration(milliseconds: 3500);

  Timer? _reconnectTimer;
  Timer? _channel6ResumeWatchdogTimer;
  Timer? _channel6PauseDisconnectTimer;
  DateTime? _channel6PausedAt;

  StreamSubscription<PlayerState>? _playerStateSubscription;
  StreamSubscription<PlaybackEvent>? _playbackEventSubscription;
  StreamSubscription<PlayerState>? _channel6StateSubscription;
  StreamSubscription<PlaybackEvent>? _channel6EventSubscription;

  // Stream generation token and mutex guard to prevent duplicate / concurrent initializations
  int _streamGeneration = 0;
  bool _isLoadingStream = false;
  double _volume = 1.0;

  final _errorController = StreamController<String?>.broadcast(sync: true);
  Stream<String?> get errorStream => _errorController.stream;

  final _reconnectingController = StreamController<bool>.broadcast(sync: true);
  Stream<bool> get reconnectingStream => _reconnectingController.stream;

  RadioAudioHandler({AudioPlayer? player, AudioPlayer? channel6Player})
      : _hasInjectedPlayer = player != null,
        _channel6Player = channel6Player,
        _player = player ??
            AudioPlayer(
              audioLoadConfiguration: const AudioLoadConfiguration(
                androidLoadControl: AndroidLoadControl(
                  minBufferDuration: Duration(seconds: 15),
                  maxBufferDuration: Duration(seconds: 30),
                  bufferForPlaybackDuration: Duration(milliseconds: 600),
                  bufferForPlaybackAfterRebufferDuration:
                      Duration(milliseconds: 1500),
                  prioritizeTimeOverSizeThresholds: true,
                ),
                darwinLoadControl: DarwinLoadControl(
                  preferredForwardBufferDuration: Duration(seconds: 15),
                  automaticallyWaitsToMinimizeStalling: true,
                ),
              ),
            ) {
    _initAudioSession();
    _listenToPlayerEvents();
    if (_channel6Player != null) {
      _listenToChannel6PlayerEvents(_channel6Player!);
    }
  }

  bool get _isChannel6Active => _currentStation?.isChannel6 == true;

  /// Returns the dedicated low-latency Channel 6 player in production,
  /// or falls back to the injected player during unit tests.
  AudioPlayer _getOrCreateChannel6Player() {
    if (_hasInjectedPlayer && _channel6Player == null) {
      return _player;
    }
    if (_channel6Player == null) {
      _channel6Player = AudioPlayer(
        audioLoadConfiguration: const AudioLoadConfiguration(
          androidLoadControl: AndroidLoadControl(
            minBufferDuration: Duration(milliseconds: 1500),
            maxBufferDuration: Duration(milliseconds: 5000),
            bufferForPlaybackDuration: Duration(milliseconds: 200),
            bufferForPlaybackAfterRebufferDuration: Duration(milliseconds: 400),
            prioritizeTimeOverSizeThresholds: true,
          ),
          darwinLoadControl: DarwinLoadControl(
            preferredForwardBufferDuration: Duration(seconds: 1),
            automaticallyWaitsToMinimizeStalling: false,
          ),
        ),
      );
      _channel6Player!.setVolume(_volume);
      _listenToChannel6PlayerEvents(_channel6Player!);
    }
    return _channel6Player!;
  }

  AudioPlayer get _activePlayer {
    if (_isChannel6Active && (!_hasInjectedPlayer || _channel6Player != null)) {
      return _getOrCreateChannel6Player();
    }
    return _player;
  }

  Station? get currentStation => _currentStation;
  bool get isPlaying => _activePlayer.playing;
  bool get isLoadingStream => _isLoadingStream;
  double get volume => _volume;

  Future<void> setVolume(double value) async {
    _volume = value.clamp(0.0, 1.0);
    await _player.setVolume(_volume);
    if (_channel6Player != null && !identical(_channel6Player, _player)) {
      await _channel6Player!.setVolume(_volume);
    }
  }

  Future<void> _initAudioSession() async {
    try {
      final session = await AudioSession.instance;
      await session.configure(const AudioSessionConfiguration.music());

      session.interruptionEventStream.listen((event) {
        if (event.begin) {
          switch (event.type) {
            case AudioInterruptionType.duck:
              _activePlayer.setVolume((_volume * 0.3).clamp(0.0, 1.0));
              break;
            case AudioInterruptionType.pause:
            case AudioInterruptionType.unknown:
              pause();
              break;
          }
        } else {
          switch (event.type) {
            case AudioInterruptionType.duck:
              _activePlayer.setVolume(_volume);
              break;
            case AudioInterruptionType.pause:
              play();
              break;
            case AudioInterruptionType.unknown:
              break;
          }
        }
      });

      session.becomingNoisyEventStream.listen((_) {
        // Unplugged headphones: pause radio playback
        pause();
      });
    } catch (_) {
      // Audio session initialization error fallback
    }
  }

  void _listenToPlayerEvents() {
    _playerStateSubscription = _player.playerStateStream.listen((state) {
      if (_isChannel6Active && (!_hasInjectedPlayer || _channel6Player != null)) {
        return;
      }
      _broadcastState();
    });

    _playbackEventSubscription = _player.playbackEventStream.listen(
      (_) {},
      onError: (Object error, StackTrace stackTrace) {
        if (_isChannel6Active &&
            (!_hasInjectedPlayer || _channel6Player != null)) {
          return;
        }
        if (_currentStation != null) {
          _handlePlaybackError(
            error.toString(),
            _resolveStreamUrlFor(_currentStation!),
            _streamGeneration,
          );
        }
      },
    );
  }

  void _listenToChannel6PlayerEvents(AudioPlayer ch6Player) {
    _channel6StateSubscription?.cancel();
    _channel6EventSubscription?.cancel();

    _channel6StateSubscription = ch6Player.playerStateStream.listen((state) {
      if (!_isChannel6Active) return;

      if (state.playing && state.processingState == ProcessingState.ready) {
        _channel6ResumeWatchdogTimer?.cancel();
      }

      // If Channel 6 was actively playing and the live HTTP socket hit EOF
      // (completed), reconnect near the live edge automatically.
      if (state.processingState == ProcessingState.completed &&
          !_isLoadingStream &&
          _currentStation != null &&
          _channel6PausedAt == null) {
        final gen = ++_streamGeneration;
        _loadAndPlayStream(
          _resolveStreamUrlFor(_currentStation!),
          generation: gen,
          playerOverride: ch6Player,
        );
        return;
      }

      _broadcastState();
    });

    _channel6EventSubscription = ch6Player.playbackEventStream.listen(
      (_) {},
      onError: (Object error, StackTrace stackTrace) {
        if (!_isChannel6Active || _currentStation == null) return;
        _channel6ResumeWatchdogTimer?.cancel();
        if (_channel6PausedAt != null) {
          // Idle socket closed while listener has playback paused: do not auto-play.
          return;
        }
        _handlePlaybackError(
          error.toString(),
          _resolveStreamUrlFor(_currentStation!),
          _streamGeneration,
          playerOverride: ch6Player,
        );
      },
    );
  }

  String _resolveStreamUrlFor(Station station) {
    final baseUrl = station.effectiveStreamUrl;
    if (!station.isChannel6 || baseUrl.isEmpty) {
      return baseUrl;
    }
    final parsed = Uri.tryParse(baseUrl);
    if (parsed == null || !parsed.hasScheme) {
      return baseUrl;
    }
    final params = Map<String, String>.from(parsed.queryParameters);
    params['_live'] = DateTime.now().millisecondsSinceEpoch.toString();
    return parsed.replace(queryParameters: params).toString();
  }

  void _broadcastState() {
    final activePlayer = _activePlayer;
    final playing = activePlayer.playing;
    final processingState = activePlayer.processingState;

    AudioProcessingState audioProcessingState;
    switch (processingState) {
      case ProcessingState.idle:
        // When Channel 6 is intentionally disconnected after >4s pause, preserve
        // ready/paused state so UI and notification controls display paused.
        audioProcessingState = (_isChannel6Active && _channel6PausedAt != null)
            ? AudioProcessingState.ready
            : AudioProcessingState.idle;
        break;
      case ProcessingState.loading:
        audioProcessingState = AudioProcessingState.loading;
        break;
      case ProcessingState.buffering:
        audioProcessingState = AudioProcessingState.buffering;
        break;
      case ProcessingState.ready:
        audioProcessingState = AudioProcessingState.ready;
        _reconnectAttempts = 0; // Reset on successful stream connection
        _reconnectingController.add(false);
        _isLoadingStream = false;
        break;
      case ProcessingState.completed:
        audioProcessingState = AudioProcessingState.completed;
        break;
    }

    playbackState.add(
      PlaybackState(
        controls: [
          if (playing) MediaControl.pause else MediaControl.play,
          MediaControl.stop,
        ],
        systemActions: const {},
        androidCompactActionIndices: const [0, 1],
        processingState: audioProcessingState,
        playing: playing,
        updatePosition: Duration.zero,
        bufferedPosition: Duration.zero,
        speed: 1.0,
      ),
    );
  }

  /// Switches to and streams a selected radio station exactly once
  Future<void> playStation(Station station, {NowPlayingInfo? metadata}) async {
    final targetPlayer = station.isChannel6
        ? _getOrCreateChannel6Player()
        : _player;

    // 1. Guard against duplicate calls while same station is already active or initializing
    if (_currentStation?.id == station.id) {
      if (_isLoadingStream ||
          targetPlayer.playing ||
          targetPlayer.processingState == ProcessingState.loading ||
          targetPlayer.processingState == ProcessingState.buffering) {
        return;
      }
      if (targetPlayer.processingState == ProcessingState.ready) {
        await play();
        return;
      }
    }

    // 2. Invalidate previous generation and cancel any pending retry timers
    final generation = ++_streamGeneration;
    _reconnectTimer?.cancel();
    _channel6ResumeWatchdogTimer?.cancel();
    _channel6PauseDisconnectTimer?.cancel();
    _channel6PausedAt = null;
    _reconnectAttempts = 0;
    _errorController.add(null);
    _reconnectingController.add(false);

    // Halt whichever player was previously active cleanly
    if (_player.playing) {
      await _player.pause();
    }
    if (_channel6Player != null &&
        !identical(_channel6Player, targetPlayer) &&
        (_channel6Player!.playing ||
            _channel6Player!.processingState != ProcessingState.idle)) {
      await _channel6Player!.stop();
    } else if (!identical(_player, targetPlayer) &&
        _player.processingState != ProcessingState.idle) {
      await _player.stop();
    }

    _currentStation = station;

    // 3. Update system notification & lock-screen media item
    final title = metadata?.displayTitle ?? station.name;
    final artist = metadata?.displaySubtitle ?? (station.genre ?? 'PulseCast Live');

    mediaItem.add(
      MediaItem(
        id: station.id.toString(),
        album: station.genre ?? 'Live Radio',
        title: title,
        artist: artist,
        artUri: (station.artworkUrl != null && station.artworkUrl!.startsWith('http'))
            ? Uri.tryParse(station.artworkUrl!)
            : null,
      ),
    );

    // 4. Initialize and start stream exactly once for this generation
    await _loadAndPlayStream(
      _resolveStreamUrlFor(station),
      generation: generation,
      playerOverride: targetPlayer,
    );
  }

  Future<void> _loadAndPlayStream(
    String streamUrl, {
    required int generation,
    AudioPlayer? playerOverride,
  }) async {
    if (generation != _streamGeneration) return;

    final targetPlayer = playerOverride ?? _activePlayer;
    _isLoadingStream = true;
    _broadcastLoadingState();

    try {
      // Use preload: false so ExoPlayer sets source immediately without blocking,
      // and play() initiates immediate streaming with fast buffer control.
      await targetPlayer.setUrl(streamUrl, preload: false);
      if (generation != _streamGeneration) return;

      await targetPlayer.play();
      if (generation != _streamGeneration) return;

      _errorController.add(null);
    } catch (e) {
      if (generation != _streamGeneration) return;

      final errStr = e.toString().toLowerCase();
      // Ignore normal connection cancellations caused by switching stations or fast reconnects
      if (errStr.contains('abort') ||
          errStr.contains('interrupted') ||
          errStr.contains('cancel')) {
        return;
      }

      _handlePlaybackError(
        e.toString(),
        streamUrl,
        generation,
        playerOverride: targetPlayer,
      );
    } finally {
      if (generation == _streamGeneration) {
        _isLoadingStream = false;
      }
    }
  }

  void _broadcastLoadingState() {
    playbackState.add(
      PlaybackState(
        controls: [MediaControl.stop],
        systemActions: const {},
        androidCompactActionIndices: const [0],
        processingState: AudioProcessingState.loading,
        playing: false,
      ),
    );
  }

  void _handlePlaybackError(
    String error,
    String streamUrl,
    int generation, {
    AudioPlayer? playerOverride,
  }) {
    if (generation != _streamGeneration) return;

    if (_reconnectAttempts < _maxReconnectAttempts) {
      _reconnectAttempts++;
      final delaySeconds = 2 * _reconnectAttempts; // Bounded backoff: 2s, 4s, 6s
      _reconnectingController.add(true);
      _errorController.add(
        'Stream interrupted. Reconnecting (attempt $_reconnectAttempts/$_maxReconnectAttempts)...',
      );

      _reconnectTimer?.cancel();
      _reconnectTimer = Timer(Duration(seconds: delaySeconds), () {
        if (generation == _streamGeneration && _currentStation != null) {
          final refreshUrl = _currentStation!.isChannel6
              ? _resolveStreamUrlFor(_currentStation!)
              : streamUrl;
          _loadAndPlayStream(
            refreshUrl,
            generation: generation,
            playerOverride: playerOverride,
          );
        }
      });
    } else {
      _reconnectingController.add(false);
      _errorController.add(
        'Unable to connect to "${_currentStation?.name ?? 'station'}". The stream may be currently offline.',
      );
      stop();
    }
  }

  /// Updates Now Playing metadata on active notification without interrupting stream
  void updateMetadata(NowPlayingInfo metadata) {
    if (_currentStation == null) return;
    final current = mediaItem.value;

    mediaItem.add(
      MediaItem(
        id: _currentStation!.id.toString(),
        album: _currentStation!.genre ?? 'Live Radio',
        title: metadata.displayTitle,
        artist: metadata.displaySubtitle,
        artUri: current?.artUri,
      ),
    );
  }

  @override
  Future<void> play() async {
    _errorController.add(null);
    _channel6ResumeWatchdogTimer?.cancel();
    _channel6PauseDisconnectTimer?.cancel();

    final station = _currentStation;
    final activePlayer = _activePlayer;

    if (station != null && station.isChannel6) {
      final pausedAt = _channel6PausedAt;
      _channel6PausedAt = null;
      final pausedDuration =
          pausedAt != null ? DateTime.now().difference(pausedAt) : null;
      final state = activePlayer.processingState;

      final needsFreshLiveConnect = state == ProcessingState.idle ||
          state == ProcessingState.completed ||
          (pausedDuration != null &&
              pausedDuration > _channel6StalePauseThreshold);

      if (needsFreshLiveConnect) {
        final gen = ++_streamGeneration;
        await _loadAndPlayStream(
          _resolveStreamUrlFor(station),
          generation: gen,
          playerOverride: activePlayer,
        );
        return;
      }

      // Brief pause (<4s) with intact connection & fresh buffer: resume immediately (<50ms)
      // Arm a watchdog in case Tailscale/TCP dropped silently while paused.
      final resumeGen = _streamGeneration;
      _channel6ResumeWatchdogTimer = Timer(_channel6ResumeWatchdogTimeout, () {
        if (resumeGen != _streamGeneration ||
            !_isChannel6Active ||
            _channel6PausedAt != null) {
          return;
        }
        final curState = activePlayer.processingState;
        // Only reconnect if truly stalled: not playing and not ready
        if (!activePlayer.playing && curState != ProcessingState.ready) {
          final gen = ++_streamGeneration;
          unawaited(
            _loadAndPlayStream(
              _resolveStreamUrlFor(station),
              generation: gen,
              playerOverride: activePlayer,
            ),
          );
        }
      });

      await activePlayer.play();
      return;
    }

    // Standard behaviour for Stations 1-5 & 7 (unchanged)
    if (station != null && activePlayer.processingState == ProcessingState.idle) {
      final gen = ++_streamGeneration;
      await _loadAndPlayStream(station.effectiveStreamUrl, generation: gen);
    } else {
      await activePlayer.play();
    }
  }

  @override
  Future<void> pause() async {
    _reconnectTimer?.cancel();
    _channel6ResumeWatchdogTimer?.cancel();
    _channel6PauseDisconnectTimer?.cancel();
    if (_isLoadingStream) {
      _streamGeneration++;
      _isLoadingStream = false;
    }
    _reconnectingController.add(false);
    if (_isChannel6Active) {
      _channel6PausedAt = DateTime.now();
      // Keep socket open for brief pauses (<4s) so resumption is instantaneous (<50ms).
      // If paused for >4s, disconnect the live HTTP socket to avoid stale audio backlog,
      // save bandwidth and battery, and cleanly reconnect fresh near live edge on play.
      _channel6PauseDisconnectTimer = Timer(_channel6StalePauseThreshold, () {
        if (_isChannel6Active && _channel6PausedAt != null) {
          _channel6Player?.stop();
        }
      });
    }
    await _activePlayer.pause();
  }

  @override
  Future<void> stop() async {
    _streamGeneration++;
    _isLoadingStream = false;
    _reconnectTimer?.cancel();
    _channel6ResumeWatchdogTimer?.cancel();
    _channel6PauseDisconnectTimer?.cancel();
    _channel6PausedAt = null;
    _reconnectingController.add(false);
    _currentStation = null;
    mediaItem.add(null);
    await _player.stop();
    if (_channel6Player != null && !identical(_channel6Player, _player)) {
      await _channel6Player!.stop();
    }
    _broadcastState();
  }

  Future<void> dispose() async {
    _streamGeneration++;
    _isLoadingStream = false;
    _reconnectTimer?.cancel();
    _channel6ResumeWatchdogTimer?.cancel();
    _channel6PauseDisconnectTimer?.cancel();
    _channel6PausedAt = null;
    _playerStateSubscription?.cancel();
    _playbackEventSubscription?.cancel();
    _channel6StateSubscription?.cancel();
    _channel6EventSubscription?.cancel();
    if (!_errorController.isClosed) {
      _errorController.close();
    }
    if (!_reconnectingController.isClosed) {
      _reconnectingController.close();
    }
    _player.dispose();
    if (_channel6Player != null && !identical(_channel6Player, _player)) {
      _channel6Player!.dispose();
    }
  }
}
