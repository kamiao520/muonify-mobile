/* ============================================================
   island.js — dynamic island state machine
   priority: search > expanded > toast > idle
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;

  const HOLD_AFTER_TRACK = 3400;
  const TOAST_MS = 1900;

  class Island {
    constructor() {
      this.root = U.$('#island');
      this.trackEl = U.$('#island-track');
      this.titleEl = U.$('#island-title');
      this.subEl = U.$('#island-sub');
      this.coverEl = U.$('#island-cover');
      this.progressEl = U.$('#island-progress');
      this.inputEl = U.$('#island-input');
      this.toastText = U.$('#island-toast-text');
      this.toastIcon = U.$('#island-toast-icon');

      this.state = 'idle';
      this.userPinned = false;   // user opened it by clicking: it stays open
      this.expandTimer = 0;
      this.toastTimer = 0;
      this.searchOpen = false;

      this.bind();
    }

    bind() {
      // click toggles the card; hover deliberately does nothing so the hit
      // target never moves under the cursor
      this.root.addEventListener('click', (e) => {
        if (e.target.closest('button') || e.target.closest('input')) return;
        if (this.state === 'search') return;
        if (e.target.closest('.island__cover') && MU.player.current) {
          MU.bus.emit('ui:openLyrics');
          return;
        }
        this.togglePin();
      });

      // clicking anywhere else closes a pinned card / search
      document.addEventListener('click', (e) => {
        if (this.root.contains(e.target)) return;
        if (this.state === 'search') {
          this.closeSearch();
          return;
        }
        if (this.userPinned) {
          this.userPinned = false;
          if (this.state === 'expanded') this.collapse();
        }
      });

      U.$('#island-prev').addEventListener('click', (e) => {
        e.stopPropagation();
        MU.player.prev();
      });
      U.$('#island-next').addEventListener('click', (e) => {
        e.stopPropagation();
        MU.player.next();
      });
      U.$('#island-play').addEventListener('click', (e) => {
        e.stopPropagation();
        MU.player.toggle();
      });

      this.inputEl.addEventListener('input', U.debounce(() => {
        MU.bus.emit('search:query', this.inputEl.value.trim());
      }, 90));
      this.inputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          this.closeSearch();
        } else if (e.key === 'Enter') {
          MU.bus.emit('search:commit', this.inputEl.value.trim());
        }
      });

      MU.bus.on('player:track', (track) => this.syncTrack(track));
      MU.bus.on('player:playstate', (playing) => {
        this.root.dataset.playing = playing ? '1' : '0';
      });
      MU.bus.on('player:time', ({ current, duration }) => {
        if (duration > 0) {
          this.progressEl.style.width = Math.min(100, (current / duration) * 100) + '%';
        }
      });
    }

    togglePin() {
      // if the card is already open (auto-revealed by a track change), a click
      // pins it so the auto-collapse timer stops instead of being ignored
      if (this.state === 'expanded') {
        this.userPinned = true;
        clearTimeout(this.expandTimer);
        return;
      }
      this.userPinned = true;
      clearTimeout(this.expandTimer);
      clearTimeout(this.toastTimer);
      this.setState('expanded');
    }

    setState(next) {
      if (this.state === next) return;
      this.state = next;
      this.root.dataset.state = next;
    }

    syncTrack(track) {
      if (!track) {
        this.trackEl.textContent = 'Muonify';
        this.titleEl.textContent = '—';
        this.subEl.textContent = '—';
        this.coverEl.removeAttribute('src');
        this.progressEl.style.width = '0%';
        return;
      }
      this.trackEl.textContent = track.title || '未知歌曲';
      this.titleEl.textContent = track.title || '未知歌曲';
      this.subEl.textContent = [track.artist, track.album].filter(Boolean).join(' · ') || '未知歌手';
      const art = MU.tags.coverUrl(track);
      this.coverEl.src = art || MU.util.artPlaceholder(track, 128);
      this.progressEl.style.width = '0%';

      // auto reveal on track change, unless the user is searching or has it open
      if (this.state !== 'search' && !this.userPinned) {
        this.expand();
        this.scheduleCollapse(HOLD_AFTER_TRACK);
      }
    }

    expand() {
      if (this.state === 'search') return;
      clearTimeout(this.expandTimer);
      this.setState('expanded');
    }

    scheduleCollapse(ms) {
      clearTimeout(this.expandTimer);
      this.expandTimer = setTimeout(() => {
        if (this.userPinned) return;
        if (this.state === 'expanded') this.setState('idle');
      }, ms);
    }

    collapse() {
      clearTimeout(this.expandTimer);
      if (this.state === 'expanded' || this.state === 'toast') this.setState('idle');
    }

    openSearch() {
      this.searchOpen = true;
      this.setState('search');
      this.inputEl.value = '';
      setTimeout(() => this.inputEl.focus(), 120);
      MU.bus.emit('search:query', '');
    }

    closeSearch() {
      this.searchOpen = false;
      this.inputEl.blur();
      this.setState(this.userPinned ? 'expanded' : 'idle');
      MU.bus.emit('search:close');
    }

    /**
     * transient message in the pill
     * @param {string} text
     * @param {'info'|'volume'|'queue'|'mode'|'done'|'error'|'download'|'like'} kind
     * @param {number} [value] 0..1 for volume gauge
     */
    notify(text, kind, value) {
      if (this.state === 'search') return;
      // a pinned card must not shrink into a toast under the user's cursor
      if (this.userPinned && this.state === 'expanded') return;
      this.toastText.textContent = text;
      this.toastText.title = text;
      const iconName =
        {
          volume: value === 0 ? 'volume-mute' : 'volume',
          queue: 'queue',
          mode: 'repeat',
          done: 'sparkle',
          error: 'close',
          download: 'download',
          like: 'heart-fill',
          info: 'note',
        }[kind] || 'note';
      this.toastIcon.replaceChildren(U.icon(iconName));

      if (typeof value === 'number' && kind === 'volume') {
        const gauge = U.el('div', { class: 'island__gauge' });
        const bar = U.el('i');
        bar.style.width = Math.round(value * 100) + '%';
        gauge.appendChild(bar);
        this.toastIcon.replaceChildren(U.icon(iconName));
        this.toastIcon.appendChild(gauge);
      }

      this.setState('toast');
      clearTimeout(this.toastTimer);
      // 报错信息要留够阅读时间，普通提示维持原来的节奏
      const ms = kind === 'error' ? 3200 : TOAST_MS;
      this.toastTimer = setTimeout(() => {
        if (this.state === 'toast') this.setState(this.userPinned ? 'expanded' : 'idle');
      }, ms);
    }
  }

  MU.Island = Island;
})();
