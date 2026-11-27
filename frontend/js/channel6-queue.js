/**
 * Full-Stack Internet Radio Streaming System
 * Channel 6 Up Next Queue Controller (frontend/js/channel6-queue.js)
 * Implements real-time SSE synchronization, fallback polling, queue management, and modal interactions.
 */

(function () {
  'use strict';

  // State variables
  let queueState = null;
  let libraryTracks = [];
  let filteredTracks = [];
  const selectedTrackIds = new Set();

  let eventSource = null;
  let pollingTimer = null;
  let progressTimer = null;

  let localElapsedSeconds = 0;
  let localTotalSeconds = 0;
  let isPlaying = true;

  // DOM Elements
  const connectionStatusPill = document.getElementById('connectionStatusPill');
  const connectionStatusText = document.getElementById('connectionStatusText');
  const activeListenersCount = document.getElementById('activeListenersCount');
  const libraryCountText = document.getElementById('libraryCountText');

  const vinylArtwork = document.getElementById('vinylArtwork');
  const trackSourceBadge = document.getElementById('trackSourceBadge');
  const playbackModeLabel = document.getElementById('playbackModeLabel');
  const nowPlayingTitle = document.getElementById('nowPlayingTitle');
  const nowPlayingArtist = document.getElementById('nowPlayingArtist');
  const progressBarFill = document.getElementById('progressBarFill');
  const elapsedTimeText = document.getElementById('elapsedTimeText');
  const totalDurationText = document.getElementById('totalDurationText');

  const queueCountBadge = document.getElementById('queueCountBadge');
  const queueTable = document.getElementById('queueTable');
  const queueTableBody = document.getElementById('queueTableBody');
  const queueEmptyState = document.getElementById('queueEmptyState');

  // Modals
  const addSongsModal = document.getElementById('addSongsModal');
  const openAddModalBtn = document.getElementById('openAddModalBtn');
  const closeAddModalBtn = document.getElementById('closeAddModalBtn');
  const cancelAddModalBtn = document.getElementById('cancelAddModalBtn');
  const emptyStateAddBtn = document.getElementById('emptyStateAddBtn');
  const trackSearchInput = document.getElementById('trackSearchInput');
  const modalTrackListContainer = document.getElementById('modalTrackListContainer');
  const modalTrackCountText = document.getElementById('modalTrackCountText');
  const modalSelectedCountText = document.getElementById('modalSelectedCountText');
  const selectAllModalBtn = document.getElementById('selectAllModalBtn');
  const deselectAllModalBtn = document.getElementById('deselectAllModalBtn');
  const confirmAddTracksBtn = document.getElementById('confirmAddTracksBtn');
  const btnSelectedCount = document.getElementById('btnSelectedCount');

  const clearQueueModal = document.getElementById('clearQueueModal');
  const openClearModalBtn = document.getElementById('openClearModalBtn');
  const closeClearModalBtn = document.getElementById('closeClearModalBtn');
  const cancelClearModalBtn = document.getElementById('cancelClearModalBtn');
  const confirmClearQueueBtn = document.getElementById('confirmClearQueueBtn');

  const rescanBtn = document.getElementById('rescanBtn');
  const toastContainer = document.getElementById('toastContainer');

  /**
   * Formatting helpers
   */
  function formatSeconds(seconds) {
    if (isNaN(seconds) || seconds < 0) return '00:00';
    const s = Math.floor(seconds);
    const mins = Math.floor(s / 60);
    const secs = s % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/[&<>'"]/g, (tag) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    }[tag] || tag));
  }

  function showToast(message, type = 'info') {
    if (!toastContainer) return;
    const toast = document.createElement('div');
    toast.className = 'c6-toast';
    if (type === 'error') {
      toast.style.borderLeftColor = '#EF4444';
    } else if (type === 'success') {
      toast.style.borderLeftColor = '#2CE045';
    }
    toast.innerHTML = `<span>${escapeHtml(message)}</span>`;
    toastContainer.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, 3500);
  }

  /**
   * Admin Authentication Check
   */
  async function checkAdminAuth() {
    const user = await auth.getCurrentUser();
    if (!user || user.role !== 'admin') {
      showToast('Access restricted. Please sign in with an Administrator account.', 'error');
      setTimeout(() => {
        window.location.href = '/login.html';
      }, 1500);
      return false;
    }
    return true;
  }

  /**
   * Connection Status Indicator
   */
  function setConnectionStatus(status) {
    if (!connectionStatusPill || !connectionStatusText) return;
    connectionStatusPill.className = `c6-status-pill ${status}`;
    if (status === 'live') {
      connectionStatusText.textContent = 'Live Sync Active';
    } else if (status === 'polling') {
      connectionStatusText.textContent = 'Polling Active (5s)';
    } else {
      connectionStatusText.textContent = 'Reconnecting...';
    }
  }

  /**
   * Update UI from authoritative queue state
   */
  function updateQueueUI(state) {
    if (!state) return;
    queueState = state;

    // 1. Update Currently Playing
    const current = state.currentTrack;
    if (current) {
      nowPlayingTitle.textContent = current.title || 'Unknown Title';
      nowPlayingArtist.textContent = `${current.artist || 'Unknown Artist'}${current.album ? ` • ${current.album}` : ''}`;
      
      localTotalSeconds = current.durationSeconds || 0;
      localElapsedSeconds = typeof state.elapsedSeconds === 'number' ? state.elapsedSeconds : 0;
      totalDurationText.textContent = current.durationFormatted || formatSeconds(localTotalSeconds);
      elapsedTimeText.textContent = formatSeconds(localElapsedSeconds);

      const pct = localTotalSeconds > 0 ? Math.min(100, (localElapsedSeconds / localTotalSeconds) * 100) : 0;
      progressBarFill.style.width = `${pct}%`;

      if (vinylArtwork) vinylArtwork.classList.remove('paused');
    } else {
      nowPlayingTitle.textContent = 'Channel 6 Idle';
      nowPlayingArtist.textContent = 'No track currently active';
      progressBarFill.style.width = '0%';
      elapsedTimeText.textContent = '00:00';
      totalDurationText.textContent = '00:00';
      if (vinylArtwork) vinylArtwork.classList.add('paused');
    }

    // Source Badge
    const source = state.currentTrackSource || 'random';
    if (trackSourceBadge) {
      if (source === 'queue') {
        trackSourceBadge.className = 'c6-source-badge queue';
        trackSourceBadge.textContent = 'Up Next Queue';
      } else {
        trackSourceBadge.className = 'c6-source-badge random';
        trackSourceBadge.textContent = 'Shuffle Fallback';
      }
    }

    if (playbackModeLabel) {
      playbackModeLabel.textContent = `Mode: ${state.playbackModeLabel || (source === 'queue' ? 'Playing from Admin Queue' : 'Automatic Library Shuffle')}`;
    }

    if (activeListenersCount) {
      activeListenersCount.textContent = state.activeListeners || '0';
    }

    if (libraryCountText && typeof state.libraryCount === 'number') {
      libraryCountText.textContent = state.libraryCount;
    }

    // 2. Update Up Next Queue Table
    const queue = Array.isArray(state.queue) ? state.queue : [];
    if (queueCountBadge) {
      queueCountBadge.textContent = `${queue.length} ${queue.length === 1 ? 'song' : 'songs'}`;
    }

    if (queue.length === 0) {
      if (queueTable) queueTable.style.display = 'none';
      if (queueEmptyState) queueEmptyState.style.display = 'block';
    } else {
      if (queueTable) queueTable.style.display = 'table';
      if (queueEmptyState) queueEmptyState.style.display = 'none';
      renderQueueTable(queue);
    }
  }

  /**
   * Render Queue Table Rows
   */
  function renderQueueTable(queue) {
    if (!queueTableBody) return;

    queueTableBody.innerHTML = queue.map((item, index) => {
      const isFirst = index === 0;
      const isLast = index === queue.length - 1;
      const duration = item.durationFormatted || formatSeconds(item.durationSeconds || 0);
      const queuedAtFormatted = item.enqueuedAt ? new Date(item.enqueuedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : 'Pending';

      return `
        <tr data-item-id="${escapeHtml(item.id)}">
          <td>
            <span class="c6-order-badge">#${index + 1}</span>
          </td>
          <td>
            <div style="font-weight:700; color:var(--text-primary);">${escapeHtml(item.title)}</div>
            <div style="font-size:0.8rem; color:var(--text-secondary);">${escapeHtml(item.artist || 'Unknown Artist')}</div>
          </td>
          <td>
            <span style="font-size:0.85rem; color:var(--text-secondary);">${escapeHtml(item.album || '—')}</span>
          </td>
          <td>
            <code style="font-size:0.825rem; font-family:var(--font-mono);">${escapeHtml(duration)}</code>
          </td>
          <td>
            <span style="font-size:0.8rem; color:var(--text-muted);">${escapeHtml(queuedAtFormatted)}</span>
          </td>
          <td>
            <div class="c6-action-buttons" style="justify-content: flex-end;">
              <button type="button" class="btn-c6-icon move-up-btn" data-index="${index}" title="Move Up" ${isFirst ? 'disabled' : ''}>
                ▲
              </button>
              <button type="button" class="btn-c6-icon move-down-btn" data-index="${index}" title="Move Down" ${isLast ? 'disabled' : ''}>
                ▼
              </button>
              <button type="button" class="btn-c6-icon delete delete-item-btn" data-id="${escapeHtml(item.id)}" data-title="${escapeHtml(item.title)}" title="Remove from queue">
                ✕
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    attachQueueActionListeners(queue);
  }

  /**
   * Attach Action Listeners to Queue Items
   */
  function attachQueueActionListeners(queue) {
    // Move Up
    document.querySelectorAll('.move-up-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const index = parseInt(btn.getAttribute('data-index'), 10);
        if (index <= 0) return;

        const newOrder = [...queue];
        const temp = newOrder[index - 1];
        newOrder[index - 1] = newOrder[index];
        newOrder[index] = temp;

        const orderedItemIds = newOrder.map(item => item.id);
        try {
          btn.disabled = true;
          const updated = await apiClient.put('/admin/channel6/queue/reorder', { orderedItemIds });
          if (updated) updateQueueUI(updated);
        } catch (err) {
          showToast(err.message || 'Failed to reorder queue', 'error');
        }
      });
    });

    // Move Down
    document.querySelectorAll('.move-down-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const index = parseInt(btn.getAttribute('data-index'), 10);
        if (index >= queue.length - 1) return;

        const newOrder = [...queue];
        const temp = newOrder[index + 1];
        newOrder[index + 1] = newOrder[index];
        newOrder[index] = temp;

        const orderedItemIds = newOrder.map(item => item.id);
        try {
          btn.disabled = true;
          const updated = await apiClient.put('/admin/channel6/queue/reorder', { orderedItemIds });
          if (updated) updateQueueUI(updated);
        } catch (err) {
          showToast(err.message || 'Failed to reorder queue', 'error');
        }
      });
    });

    // Remove single item
    document.querySelectorAll('.delete-item-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const itemId = btn.getAttribute('data-id');
        const title = btn.getAttribute('data-title');
        try {
          btn.disabled = true;
          const updated = await apiClient.delete(`/admin/channel6/queue/${encodeURIComponent(itemId)}`);
          showToast(`Removed "${title}" from Up Next queue`, 'info');
          if (updated) updateQueueUI(updated);
        } catch (err) {
          showToast(err.message || 'Failed to remove song from queue', 'error');
        }
      });
    });
  }

  /**
   * Smooth Second-by-Second Progress Bar Ticker
   */
  function startProgressTicker() {
    if (progressTimer) clearInterval(progressTimer);
    progressTimer = setInterval(() => {
      if (!isPlaying || localTotalSeconds <= 0) return;
      localElapsedSeconds += 1;
      if (localElapsedSeconds > localTotalSeconds) {
        localElapsedSeconds = localTotalSeconds;
      }

      elapsedTimeText.textContent = formatSeconds(localElapsedSeconds);
      const pct = (localElapsedSeconds / localTotalSeconds) * 100;
      progressBarFill.style.width = `${Math.min(100, pct)}%`;
    }, 1000);
  }

  /**
   * Real-Time SSE Synchronization
   */
  function connectSSE() {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }

    const token = apiClient.getToken();
    // Resolve full SSE URL using API_BASE from api.js
    const sseUrl = `${API_BASE}/admin/channel6/queue/events?token=${encodeURIComponent(token || '')}`;

    try {
      setConnectionStatus('connecting');
      eventSource = new EventSource(sseUrl);

      eventSource.onopen = () => {
        setConnectionStatus('live');
        stopPolling();
      };

      eventSource.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data) {
            updateQueueUI(data);
          }
        } catch (err) {
          console.warn('[Channel6 SSE] Error parsing event payload:', err);
        }
      };

      eventSource.onerror = (err) => {
        console.warn('[Channel6 SSE] Connection interrupted, initiating polling fallback.');
        setConnectionStatus('polling');
        if (eventSource) {
          eventSource.close();
          eventSource = null;
        }
        startPolling();
      };
    } catch (err) {
      console.warn('[Channel6 SSE] Initialization failed, using polling fallback:', err);
      setConnectionStatus('polling');
      startPolling();
    }
  }

  /**
   * Polling Fallback (5 seconds)
   */
  function startPolling() {
    if (pollingTimer) return;
    pollingTimer = setInterval(async () => {
      try {
        const state = await apiClient.get('/admin/channel6/queue');
        if (state) updateQueueUI(state);
      } catch (err) {
        console.warn('[Channel6 Polling] Fetch error:', err.message);
      }
    }, 5000);
  }

  function stopPolling() {
    if (pollingTimer) {
      clearInterval(pollingTimer);
      pollingTimer = null;
    }
  }

  /**
   * Load Initial Queue State
   */
  async function loadInitialQueue() {
    try {
      const state = await apiClient.get('/admin/channel6/queue');
      if (state) updateQueueUI(state);
    } catch (err) {
      showToast('Unable to connect to Channel 6 streamer. It may be starting up.', 'error');
      setConnectionStatus('offline');
    }
  }

  /**
   * Load Library Tracks for Modal
   */
  async function loadLibraryTracks() {
    try {
      const response = await apiClient.get('/admin/channel6/tracks');
      libraryTracks = response && Array.isArray(response.tracks) ? response.tracks : [];
      filteredTracks = [...libraryTracks];

      if (libraryCountText) {
        libraryCountText.textContent = libraryTracks.length;
      }
    } catch (err) {
      console.warn('Error loading library tracks:', err);
    }
  }

  /**
   * Render Modal Track List
   */
  function renderModalTracks() {
    if (!modalTrackListContainer) return;

    if (modalTrackCountText) {
      modalTrackCountText.textContent = `${filteredTracks.length} tracks found`;
    }

    if (filteredTracks.length === 0) {
      modalTrackListContainer.innerHTML = `
        <div style="padding:2.5rem 1rem; text-align:center; color:var(--text-muted);">
          No matching tracks found in Channel 6 library.
        </div>
      `;
      return;
    }

    modalTrackListContainer.innerHTML = filteredTracks.map((t) => {
      const isSelected = selectedTrackIds.has(t.id);
      const duration = t.durationFormatted || formatSeconds(t.durationSeconds || 0);

      return `
        <div class="c6-track-select-row">
          <label style="display:flex; align-items:center; gap:0.75rem; flex:1; cursor:pointer; margin:0;">
            <input type="checkbox" class="track-select-checkbox" data-id="${escapeHtml(t.id)}" ${isSelected ? 'checked' : ''} style="width:16px; height:16px; cursor:pointer;">
            <div>
              <div style="font-weight:600; font-size:0.9rem; color:var(--text-primary);">${escapeHtml(t.title)}</div>
              <div style="font-size:0.78rem; color:var(--text-secondary);">${escapeHtml(t.artist || 'Unknown Artist')}${t.album ? ` &bull; ${escapeHtml(t.album)}` : ''}</div>
            </div>
          </label>
          <div style="display:flex; align-items:center; gap:0.85rem;">
            <code style="font-size:0.78rem; font-family:var(--font-mono); color:var(--text-muted);">${escapeHtml(duration)}</code>
            <button type="button" class="btn-sm btn-secondary quick-add-btn" data-id="${escapeHtml(t.id)}" data-title="${escapeHtml(t.title)}" style="font-size:0.75rem; padding:0.25rem 0.6rem;">
              + Queue
            </button>
          </div>
        </div>
      `;
    }).join('');

    // Checkbox toggles
    modalTrackListContainer.querySelectorAll('.track-select-checkbox').forEach((box) => {
      box.addEventListener('change', () => {
        const id = box.getAttribute('data-id');
        if (box.checked) {
          selectedTrackIds.add(id);
        } else {
          selectedTrackIds.delete(id);
        }
        updateModalSelectionControls();
      });
    });

    // Quick single-add button
    modalTrackListContainer.querySelectorAll('.quick-add-btn').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        const title = btn.getAttribute('data-title');
        try {
          btn.disabled = true;
          const updated = await apiClient.post('/admin/channel6/queue', { trackId: id });
          showToast(`Queued "${title}"`, 'success');
          if (updated) updateQueueUI(updated);
        } catch (err) {
          showToast(err.message || 'Failed to add song to queue', 'error');
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  function updateModalSelectionControls() {
    const count = selectedTrackIds.size;
    if (modalSelectedCountText) {
      modalSelectedCountText.textContent = `${count} selected`;
    }
    if (btnSelectedCount) {
      btnSelectedCount.textContent = count;
    }
    if (confirmAddTracksBtn) {
      confirmAddTracksBtn.disabled = count === 0;
    }
  }

  /**
   * Modal Event Handlers
   */
  function setupModals() {
    // Open Add Modal
    const openModal = async () => {
      if (libraryTracks.length === 0) {
        await loadLibraryTracks();
      }
      filteredTracks = [...libraryTracks];
      if (trackSearchInput) trackSearchInput.value = '';
      selectedTrackIds.clear();
      updateModalSelectionControls();
      renderModalTracks();
      if (addSongsModal) addSongsModal.style.display = 'flex';
      if (trackSearchInput) trackSearchInput.focus();
    };

    if (openAddModalBtn) openAddModalBtn.addEventListener('click', openModal);
    if (emptyStateAddBtn) emptyStateAddBtn.addEventListener('click', openModal);

    // Close Add Modal
    const closeAdd = () => {
      if (addSongsModal) addSongsModal.style.display = 'none';
      selectedTrackIds.clear();
      updateModalSelectionControls();
    };
    if (closeAddModalBtn) closeAddModalBtn.addEventListener('click', closeAdd);
    if (cancelAddModalBtn) cancelAddModalBtn.addEventListener('click', closeAdd);

    // Search filter
    if (trackSearchInput) {
      trackSearchInput.addEventListener('input', () => {
        const q = trackSearchInput.value.trim().toLowerCase();
        if (!q) {
          filteredTracks = [...libraryTracks];
        } else {
          filteredTracks = libraryTracks.filter(t => 
            (t.title && t.title.toLowerCase().includes(q)) ||
            (t.artist && t.artist.toLowerCase().includes(q)) ||
            (t.album && t.album.toLowerCase().includes(q))
          );
        }
        renderModalTracks();
      });
    }

    // Select All / Deselect All
    if (selectAllModalBtn) {
      selectAllModalBtn.addEventListener('click', () => {
        filteredTracks.forEach(t => selectedTrackIds.add(t.id));
        renderModalTracks();
        updateModalSelectionControls();
      });
    }

    if (deselectAllModalBtn) {
      deselectAllModalBtn.addEventListener('click', () => {
        selectedTrackIds.clear();
        renderModalTracks();
        updateModalSelectionControls();
      });
    }

    // Confirm Add Selected Tracks
    if (confirmAddTracksBtn) {
      confirmAddTracksBtn.addEventListener('click', async () => {
        if (selectedTrackIds.size === 0) return;
        const trackIds = Array.from(selectedTrackIds);

        try {
          confirmAddTracksBtn.disabled = true;
          confirmAddTracksBtn.textContent = 'Adding Songs...';

          const updated = await apiClient.post('/admin/channel6/queue', { trackIds });
          showToast(`Successfully added ${trackIds.length} song(s) to Up Next queue!`, 'success');
          closeAdd();
          if (updated) updateQueueUI(updated);
        } catch (err) {
          showToast(err.message || 'Failed to add songs to queue', 'error');
        } finally {
          confirmAddTracksBtn.disabled = false;
          confirmAddTracksBtn.innerHTML = `Add Selected to Queue (<span id="btnSelectedCount">0</span>)`;
        }
      });
    }

    // Clear Queue Modal Handlers
    if (openClearModalBtn) {
      openClearModalBtn.addEventListener('click', () => {
        if (clearQueueModal) clearQueueModal.style.display = 'flex';
      });
    }

    const closeClear = () => {
      if (clearQueueModal) clearQueueModal.style.display = 'none';
    };
    if (closeClearModalBtn) closeClearModalBtn.addEventListener('click', closeClear);
    if (cancelClearModalBtn) cancelClearModalBtn.addEventListener('click', closeClear);

    if (confirmClearQueueBtn) {
      confirmClearQueueBtn.addEventListener('click', async () => {
        try {
          confirmClearQueueBtn.disabled = true;
          const updated = await apiClient.delete('/admin/channel6/queue');
          showToast('Up Next queue cleared. Channel 6 will resume random playback.', 'info');
          closeClear();
          if (updated) updateQueueUI(updated);
        } catch (err) {
          showToast(err.message || 'Failed to clear queue', 'error');
        } finally {
          confirmClearQueueBtn.disabled = false;
        }
      });
    }

    // Rescan Library
    if (rescanBtn) {
      rescanBtn.addEventListener('click', async () => {
        try {
          rescanBtn.disabled = true;
          rescanBtn.textContent = 'Scanning...';
          const result = await apiClient.post('/admin/channel6/rescan');
          const count = result && typeof result.trackCount === 'number' ? result.trackCount : (result && result.tracks ? result.tracks.length : 'updated');
          showToast(`Music library rescanned: ${count} songs indexed.`, 'success');
          await loadLibraryTracks();
          const state = await apiClient.get('/admin/channel6/queue');
          if (state) updateQueueUI(state);
        } catch (err) {
          showToast(err.message || 'Failed to rescan library', 'error');
        } finally {
          rescanBtn.disabled = false;
          rescanBtn.textContent = 'Rescan Library';
        }
      });
    }

    // Close modals on backdrop click
    window.addEventListener('click', (e) => {
      if (e.target === addSongsModal) closeAdd();
      if (e.target === clearQueueModal) closeClear();
    });
  }

  /**
   * Initialization
   */
  async function init() {
    const isAuthed = await checkAdminAuth();
    if (!isAuthed) return;

    setupModals();
    startProgressTicker();
    await loadInitialQueue();
    await loadLibraryTracks();
    connectSSE();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
