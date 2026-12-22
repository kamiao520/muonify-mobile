/* ============================================================
   views.js — page renderers
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;
  const L = () => MU.library;

  const PAGE_SIZE = 300;

  /* 页面源是 https://localhost，封面 http:// 会被混合内容拦掉 */
  function httpsSrc(u) {
    const s = String(u || '');
    return s.indexOf('http://') === 0 ? 'https://' + s.slice(7) : s;
  }

  /* ---------------- shared bits ---------------- */

  /* 首页那张续播卡以前只在创建时画一次按钮文案，播起来了还写着「继续播放」。
     这里按「当前歌 + 正在播」统一刷新所有 hero 播放按钮，监听只注册一次，
     不随 render 次数累积。 */
  let heroBound = false;
  function syncHeroPlay() {
    const playing = !!(MU.player && MU.player.playing);
    const curId = MU.player && MU.player.current ? MU.player.current.id : '';
    document.querySelectorAll('.hero__play').forEach((btn) => {
      // dataset 永远是字符串，current.id 可能来自不同来源，统一按字符串比
      const active = !!(playing && curId && String(btn.dataset.trackId) === String(curId));
      btn.classList.toggle('is-playing', active);
      const label = btn.querySelector('span');
      if (label) label.textContent = active ? '暂停' : btn.dataset.idle || '播放';
    });
  }
  function bindHeroPlay() {
    if (heroBound) return;
    heroBound = true;
    MU.bus.on('player:playstate', syncHeroPlay);
    MU.bus.on('player:track', syncHeroPlay);
  }

  function placeholder(track, cls) {
    const d = U.el('div', { class: cls || 'card__placeholder' });
    const title = String((track && (track.title || track.name)) || '?');
    const ch = Array.from(title)[0] || '?';
    // 单色主题：占位块走同一套中性灰，不再按 id 算色相
    d.appendChild(U.icon('note', 'ph-ic'));
    d.appendChild(U.el('span', { class: 'ph-letter', text: ch.toUpperCase() }));
    return d;
  }

  function coverNode(track, cls) {
    const wrap = U.el('div', { class: cls || 'card__art' });
    const url = track ? (MU.sources && MU.sources.coverFor ? MU.sources.coverFor(track) : '') || MU.tags.coverUrl(track) : '';
    if (url) {
      const img = U.el('img', { src: url, alt: '', loading: 'lazy' });
      /* 专辑封面来自系统媒体库，没封面的专辑会 404。
         不接住的话就是一个破图图标，比占位块难看多了。 */
      img.addEventListener('error', () => {
        if (wrap.isConnected) wrap.replaceChildren(placeholder(track));
      }, { once: true });
      wrap.appendChild(img);
    } else {
      wrap.appendChild(placeholder(track));
      // 平台没给图：去别的音源找一张，找到了原地换上去（不整页刷新）
      if (track && track.isRemote && MU.sources && MU.sources.ensureCover) {
        MU.sources.ensureCover(track).then((u) => {
          if (!u || !wrap.isConnected) return;
          const img = U.el('img', { src: u, alt: '', loading: 'lazy' });
          /* 补回来的图也可能 404（音源给的 album_img 有时是占位图地址），
             接不住的话这一格从占位块变成破图，更难看。 */
          img.addEventListener('error', () => {
            if (wrap.isConnected) wrap.replaceChildren(placeholder(track));
          }, { once: true });
          wrap.replaceChildren(img);
        });
      }
    }
    return wrap;
  }

  function iconBtn(name, title, onClick, extraClass) {
    const b = U.el('button', { class: 'icon-btn ' + (extraClass || ''), title });
    b.appendChild(U.icon(name));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick(e);
    });
    return b;
  }

  function statusOf(track) {
    const liked = MU.library.isLiked(track.id);
    return { liked };
  }

  /* ---------------- song table ---------------- */

  function renderSongTable(tracks, opts) {
    opts = opts || {};
    /* 窄屏只出「序号 / 标题 / 时长」三列。
       用 CSS 隐藏专辑和操作列行不通：table-layout:fixed 仍按列网格分配宽度，
       display:none 的 th 照样各占一份，实测把标题列压到 59px、歌名宽度算成 0。
       所以直接在 DOM 层不生成。 */
    const compact = window.matchMedia('(max-width: 480px)').matches;
    const showAlbum = !opts.hideAlbum && !compact;
    const showActs = !compact;

    const wrap = U.el('div');
    const table = U.el('table', { class: 'table' });
    const thead = U.el('thead');
    const htr = U.el('tr');
    htr.appendChild(U.el('th', { class: 'c-idx', text: '#' }));
    htr.appendChild(U.el('th', { text: '标题' }));
    if (showAlbum) htr.appendChild(U.el('th', { class: 'c-album', text: '专辑', style: 'width:26%' }));
    htr.appendChild(U.el('th', { class: 'c-dur', text: '时长' }));
    if (showActs) htr.appendChild(U.el('th', { class: 'c-acts' }));
    thead.appendChild(htr);

    /* 列宽交给 colgroup：fixed 布局下它的优先级高于 th 上的 width，
       是唯一能稳定压住分配的行为（靠 th width:auto 会让剩余空间分不出去）。
       必须排在 thead 之前 —— HTML 规定的 table 子元素顺序是
       caption → colgroup → thead → tbody → tfoot，顺序错了规则会时灵时不灵。 */
    const cols = U.el('colgroup');
    cols.appendChild(U.el('col', { style: 'width:26px' }));
    cols.appendChild(U.el('col'));
    if (showAlbum) cols.appendChild(U.el('col', { style: 'width:26%' }));
    cols.appendChild(U.el('col', { style: 'width:48px' }));
    if (showActs) cols.appendChild(U.el('col', { style: 'width:84px' }));
    table.appendChild(cols);
    table.appendChild(thead);

    const tbody = U.el('tbody');
    let shown = 0;

    const paintRow = (track, i) => {
      const tr = U.el('tr', { class: 'song' });
      tr.dataset.id = track.id;

      const idxTd = U.el('td', { class: 'song__idx' });
      const idxSpan = U.el('span', { text: String(i + 1) });
      idxTd.appendChild(idxSpan);
      idxTd.appendChild(U.icon('play'));
      tr.appendChild(idxTd);

      const mainTd = U.el('td');
      const main = U.el('div', { class: 'song__main' });
      main.appendChild(coverNode(track, 'song__art'));
      const textWrap = U.el('div', { class: 'song__text' });
      const title = U.el('div', { class: 'song__title truncate', text: track.title || track.name });
      const artist = U.el('div', { class: 'song__artist truncate', text: track.artist || '未知歌手' });
      textWrap.appendChild(title);
      textWrap.appendChild(artist);
      main.appendChild(textWrap);
      mainTd.appendChild(main);
      tr.appendChild(mainTd);

      if (showAlbum) {
        tr.appendChild(U.el('td', { class: 'song__album truncate', text: track.album || '—' }));
      }

      tr.appendChild(U.el('td', { class: 'song__dur', text: track.duration ? U.fmtTime(track.duration) : '—' }));

      if (showActs) {
        const actsTd = U.el('td', { class: 'song__acts-cell' });
        const acts = U.el('div', { class: 'song__acts' });
        const likeBtn = iconBtn(MU.library.isLiked(track.id) ? 'heart-fill' : 'heart', '喜欢', () => {
          const nowLiked = MU.library.toggleLike(track);
          likeBtn.replaceChildren(U.icon(nowLiked ? 'heart-fill' : 'heart'));
          likeBtn.classList.toggle('is-liked', nowLiked);
          refreshRowLikes();
        });
        if (MU.library.isLiked(track.id)) likeBtn.classList.add('is-liked');
        acts.appendChild(likeBtn);
        acts.appendChild(iconBtn('plus-circle', '加入队列', () => MU.player.enqueueLast(track)));
        acts.appendChild(iconBtn('more', '更多', (e) => openTrackMenu(e, track)));
        actsTd.appendChild(acts);
        tr.appendChild(actsTd);
      }

      tr.addEventListener('click', () => {
        playTrackIn(track, tracks);
      });
      tr.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openTrackMenu(e, track);
      });
      return tr;
    };

    function refreshRowLikes() {
      for (const tr of tbody.children) {
        const id = tr.dataset.id;
        const btn = tr.querySelector('.song__acts .icon-btn');
        if (btn) {
          const liked = MU.library.isLiked(id);
          btn.replaceChildren(U.icon(liked ? 'heart-fill' : 'heart'));
          btn.classList.toggle('is-liked', liked);
        }
      }
      syncCurrentRows();
    }

    const chunk = (start) => {
      const frag = document.createDocumentFragment();
      const end = Math.min(tracks.length, start + PAGE_SIZE);
      for (let i = start; i < end; i++) frag.appendChild(paintRow(tracks[i], i));
      tbody.appendChild(frag);
      shown = end;
      if (shown < tracks.length) {
        const moreRow = U.el('tr');
        const td = U.el('td', { colspan: String(opts.hideAlbum ? 4 : 5) });
        const moreBtn = U.el('button', { class: 'btn', style: 'margin:16px auto 0;display:flex', text: `显示更多 (${tracks.length - shown})` });
        moreBtn.addEventListener('click', () => {
          moreRow.remove();
          chunk(shown);
        });
        td.appendChild(moreBtn);
        moreRow.appendChild(td);
        tbody.appendChild(moreRow);
      }
    };
    chunk(0);

    table.appendChild(tbody);
    wrap.appendChild(table);

    if (!tracks.length) {
      return emptyBlock(opts.emptyTitle || '这里还没有歌曲', opts.emptyDesc || '添加音乐文件夹后，歌曲会自动出现在这里');
    }
    liveTables.add(wrap);
    return wrap;
  }

  /* 正在显示的表格只保留一个「高亮当前行」的同步入口。
     以前每张表都往 bus 挂一个监听且从不摘掉：每进一次音乐库就多一份闭包
     把整张表（最多 300 行 DOM）钉在内存里，切歌时还要把历史表全扫一遍。
     现在 bus 上只有一个模块级监听，页面被替换后由 pruneTables() 回收。 */
  const liveTables = new Set();

  function pruneTables() {
    for (const wrap of liveTables) {
      if (!wrap.isConnected) liveTables.delete(wrap);
    }
  }

  MU.bus.on('player:track', () => {
    pruneTables();
    syncCurrentRows();
  });

  function syncCurrentRows() {
    const cur = MU.player && MU.player.current;
    const id = cur ? cur.id : '';
    for (const table of U.$$('.table')) {
      for (const tr of table.querySelectorAll('tbody tr.song')) {
        tr.classList.toggle('is-current', tr.dataset.id === id);
      }
    }
  }

  function emptyBlock(title, desc, actionLabel, action) {
    const wrap = U.el('div', { class: 'empty' });
    const ic = U.el('div', { class: 'empty__icon' });
    ic.appendChild(U.icon('note'));
    wrap.appendChild(ic);
    wrap.appendChild(U.el('div', { class: 'empty__title', text: title }));
    wrap.appendChild(U.el('div', { class: 'empty__desc', text: desc }));
    if (actionLabel && action) {
      const btn = U.el('button', { class: 'btn btn--primary', text: actionLabel, style: 'margin-top:6px' });
      btn.addEventListener('click', action);
      wrap.appendChild(btn);
    }
    return wrap;
  }

  /* ---------------- play helpers ---------------- */

  function playTrackIn(track, list) {
    const queue = (list && list.length ? list : [track]).slice();
    // 上下文里不一定有这首歌（比如从首页推荐卡直接播）。索引必须和真正在播的那首对上，
    // 以前找不到就退回 0，结果队列指向别的歌，按「下一首」等于原地打转。
    let i = queue.findIndex((t) => t && t.id === track.id);
    if (i < 0) {
      queue.unshift(track);
      i = 0;
    }
    MU.player.setQueue(queue, i);
    MU.player.load(track, true);
    MU.player.pushRecent(track);
    MU.bus.emit('library:recentChanged');
  }

  function playAll(list, startIndex) {
    if (!list || !list.length) return;
    const i = typeof startIndex === 'number' ? startIndex : 0;
    MU.player.setQueue(list.slice(), i);
    MU.player.load(list[i], true);
    MU.player.pushRecent(list[i]);
    MU.island.notify('播放 ' + list.length + ' 首歌曲', 'info');
  }

  /* ---------------- context menu ---------------- */

  function openTrackMenu(e, track) {
    const items = [
      { icon: 'play', label: '立即播放', fn: () => playTrackIn(track, MU.player.queue.length ? MU.player.queue : [track]) },
      { icon: 'queue', label: '下一首播放', fn: () => MU.player.enqueueNext(track) },
      { icon: 'plus-circle', label: '加入队列', fn: () => MU.player.enqueueLast(track) },
      { sep: true },
      {
        icon: MU.library.isLiked(track.id) ? 'heart-fill' : 'heart',
        label: MU.library.isLiked(track.id) ? '取消喜欢' : '喜欢',
        fn: () => {
          MU.library.toggleLike(track);
          MU.bus.emit('library:like', { id: track.id });
        },
      },
      { icon: 'lyrics', label: '查看歌词', fn: () => { playTrackIn(track, [track]); setTimeout(() => MU.lyricsView.openStage(), 260); } },
    ];
    // 在线歌曲没有本地文件，这条菜单对它没意义
    if (window.muonium && window.muonium.isElectron && !track.isRemote) {
      items.push({ sep: true });
      items.push({ icon: 'folder', label: '在文件夹中显示', fn: () => window.muonium.openExternal('file://' + track.path.replace(/\\/g, '/')) });
    }
    MU.bus.emit('ui:contextmenu', { x: e.clientX, y: e.clientY, items });
  }

  /* ---------------- views ---------------- */

  function greeting() {
    const h = new Date().getHours();
    if (h < 6) return '夜深了';
    if (h < 11) return '早上好';
    if (h < 14) return '中午好';
    if (h < 18) return '下午好';
    return '晚上好';
  }

  function heroCard(track, opts) {
    opts = opts || {};
    if (!track) {
      // 本地库空的时候，首页对只用在线音源的人就是一块空地。
      // 有音源就改成在线入口，别一直推销「添加文件夹」。
      const online = !!(MU.sources && MU.sources.available());
      const hero = U.el('div', { class: 'hero glass hero--empty' });
      const art = U.el('div', { class: 'hero__art' });
      art.appendChild(U.el('div', { class: 'card__placeholder' }, U.icon(online ? 'playlist' : 'note')));
      hero.appendChild(art);
      const info = U.el('div', { class: 'hero__info' });
      info.appendChild(U.el('div', { class: 'hero__kind', text: online ? '在线音源' : '准备就绪' }));
      info.appendChild(U.el('div', { class: 'hero__title', text: online ? '从你的歌单开始' : '把音乐放进来' }));
      info.appendChild(
        U.el('div', {
          class: 'hero__meta',
          text: online
            ? '音源已登录，打开账号歌单或搜一首歌；本地文件夹也能加。'
            : 'Muonify 读取文件名、标签和内嵌封面，并匹配逐字歌词。',
        })
      );
      const actions = U.el('div', { class: 'hero__actions' });
      if (online) {
        const open = U.el('button', { class: 'btn btn--primary' }, [U.icon('playlist'), U.el('span', { text: '打开我的歌单' })]);
        open.addEventListener('click', () => MU.bus.emit('ui:navigate', 'online'));
        actions.appendChild(open);
        const find = U.el('button', { class: 'btn' }, [U.icon('search'), U.el('span', { text: '搜索在线歌曲' })]);
        find.addEventListener('click', () => {
          if (phonePortrait() || !MU.island || !MU.island.openSearch) MU.bus.emit('ui:navigate', 'search');
          else MU.island.openSearch();
        });
        actions.appendChild(find);
      } else {
        const add = U.el('button', { class: 'btn btn--primary' }, [U.icon('folder'), U.el('span', { text: '添加音乐文件夹' })]);
        add.addEventListener('click', () => MU.bus.emit('ui:addFolder'));
        actions.appendChild(add);
        if (MU.demoTracks && MU.demoTracks.length) {
          const demo = U.el('button', { class: 'btn' }, [U.icon('sparkle'), U.el('span', { text: '先听听示例' })]);
          demo.addEventListener('click', () => {
            const n = MU.library.loadDemo();
            if (n) {
              MU.island.notify(`已载入 ${n} 首示例曲目`, 'done');
              setTimeout(() => MU.views.playAll(MU.library.lib.tracks.filter((t) => t.isDemo)), 120);
            }
          });
          actions.appendChild(demo);
        }
      }
      info.appendChild(actions);
      hero.appendChild(info);
      return hero;
    }

    // hero--flat：竖屏首页把它铺平成「方形圆角封面 + 文字 + 圆形按钮」，不再套卡片框
    const hero = U.el('div', { class: 'hero glass glass--accent hero--flat' });
    const artWrap = U.el('div', { class: 'hero__art' });
    const url = (MU.sources && MU.sources.coverFor ? MU.sources.coverFor(track) : '') || MU.tags.coverUrl(track);
    if (url) {
      const img = U.el('img', { src: url, alt: '' });
      // 系统媒体库里没有这张专辑的封面时会 404，回退到占位块
      img.addEventListener('error', () => {
        if (artWrap.isConnected) artWrap.replaceChildren(placeholder(track));
      }, { once: true });
      artWrap.appendChild(img);
    } else {
      artWrap.appendChild(placeholder(track));
      if (track.isRemote && MU.sources && MU.sources.ensureCover) {
        MU.sources.ensureCover(track).then((u) => {
          if (!u || !artWrap.isConnected) return;
          const img = U.el('img', { src: u, alt: '' });
          img.addEventListener('error', () => {
            if (artWrap.isConnected) artWrap.replaceChildren(placeholder(track));
          }, { once: true });
          artWrap.replaceChildren(img);
        });
      }
    }
    hero.appendChild(artWrap);

    const info = U.el('div', { class: 'hero__info' });
    info.appendChild(U.el('div', { class: 'hero__kind', text: opts.resume ? '继续播放' : '从这里开始' }));
    info.appendChild(U.el('div', { class: 'hero__title truncate', text: track.title || track.name }));
    info.appendChild(U.el('div', { class: 'hero__meta truncate', text: U.subtitleOf(track) || '未知歌手' }));

    const actions = U.el('div', { class: 'hero__actions' });
    /**
     * 播放上下文：要挑一个「包含这首歌、而且不止一首」的列表，
     * 否则按下一首就会原地打转。首页给的是「最近播放」，顺理成章往下切。
     */
    const contextList = () => {
      for (const l of [opts.list || [], MU.player.queue]) {
        if (l.length > 1 && l.some((t) => t && t.id === track.id)) return l;
      }
      const base = (opts.list || []).filter((t) => t && t.id !== track.id);
      return [track].concat(base);
    };
    // 眉标已经写了「继续播放」，按钮别再重复一遍
    const idleLabel = '播放';
    const playBtn = U.el('button', { class: 'btn btn--primary hero__play' }, [
      U.icon('play', 'ic--play'),
      U.icon('pause', 'ic--pause'),
      U.el('span', { text: idleLabel }),
    ]);
    playBtn.dataset.trackId = String(track.id || '');
    playBtn.dataset.idle = idleLabel;
    playBtn.addEventListener('click', () => {
      const list = contextList();
      const i = list.findIndex((t) => t && t.id === track.id);
      const same = !!(MU.player.current && MU.player.current.id === track.id);
      const queueOk =
        same &&
        MU.player.queue.length > 1 &&
        !!(MU.player.queue[MU.player.index] && MU.player.queue[MU.player.index].id === track.id);
      if (same && queueOk) {
        MU.player.toggle();
        return;
      }
      if (same) {
        // 正在播这首但队列是残的（只有它自己或者索引错位）：只重建队列，别把播放打断
        MU.player.setQueue(list, i >= 0 ? i : 0);
        MU.player.play();
        return;
      }
      playTrackIn(track, list);
    });
    actions.appendChild(playBtn);
    const lyrBtn = U.el('button', { class: 'btn hero__lyric' }, [U.icon('lyrics'), U.el('span', { text: '歌词' })]);
    lyrBtn.addEventListener('click', () => {
      if (!(MU.player.current && MU.player.current.id === track.id)) playTrackIn(track, contextList());
      setTimeout(() => MU.lyricsView.openStage(), 200);
    });
    actions.appendChild(lyrBtn);
    info.appendChild(actions);
    hero.appendChild(info);
    // 建好就对一次状态：如果这首歌此刻正在播，按钮直接是「暂停」
    bindHeroPlay();
    syncHeroPlay();
    // hero 这时候还没挂进文档，立即同步看不到按钮；下一帧再对一次
    requestAnimationFrame(syncHeroPlay);
    return hero;
  }

  function cardGrid(items, onOpen, labelFn, subFn) {
    const shelf = U.el('div', { class: 'shelf' });
    for (const item of items) {
      const card = U.el('button', { class: 'card' });
      const art = coverNode(item.trackRef || item, 'card__art');
      const play = U.el('div', { class: 'card__play' });
      play.appendChild(U.icon('play'));
      art.appendChild(play);
      card.appendChild(art);
      const t = U.el('div', { class: 'card__title truncate', text: labelFn(item) });
      const s = U.el('div', { class: 'card__sub truncate', text: subFn(item) });
      card.appendChild(t);
      card.appendChild(s);
      card.addEventListener('click', () => onOpen(item, card));
      shelf.appendChild(card);
    }
    return shelf;
  }

  function section(title, moreLabel, moreFn, content) {
    const sec = U.el('div', { class: 'section' });
    const head = U.el('div', { class: 'section__head' });
    head.appendChild(U.el('div', { class: 'section__title', text: title }));
    const tools = U.el('div', { class: 'section__tools' });
    head.appendChild(tools);
    if (moreLabel) {
      const m = U.el('button', { class: 'section__more' }, [U.el('span', { text: moreLabel }), U.icon('chevron-right')]);
      m.addEventListener('click', moreFn);
      tools.appendChild(m);
    }
    sec.appendChild(head);
    sec.appendChild(content);
    sec._tools = tools;
    return sec;
  }

  /* 给一个渲染好的网格加「只露一行，其余收起」：平台当天给多少就渲染多少，
     默认只显示一行，点「展开全部」再放开；窗口宽度变化时重算一行几张。 */
  function foldable(grid, total, unit) {
    const cards = () => Array.from(grid.children);
    const state = { expanded: false };
    const label = U.el('span', { text: '展开全部 ' + total + ' ' + (unit || '首') });
    const btn = U.el('button', { class: 'section__more daily-toggle', type: 'button' }, [
      label,
      U.icon('chevron-down'),
    ]);

    function collapse() {
      for (const c of cards()) c.classList.remove('is-folded');
      const first = cards()[0];
      if (!first) return 0;
      const top = first.offsetTop;
      let n = 0;
      while (n < cards().length && cards()[n].offsetTop === top) n++;
      for (let i = n; i < cards().length; i++) cards()[i].classList.add('is-folded');
      return n;
    }
    function sync() {
      if (state.expanded) {
        for (const c of cards()) c.classList.remove('is-folded');
        btn.classList.add('is-open');
        label.textContent = '收起';
        btn.hidden = false;
        return;
      }
      const n = collapse();
      btn.classList.remove('is-open');
      label.textContent = '展开全部 ' + total + ' ' + (unit || '首');
      // 一行就能放下时不需要折叠按钮
      btn.hidden = n >= total;
    }
    btn.addEventListener('click', () => {
      state.expanded = !state.expanded;
      sync();
    });
    const onResize = U.debounce(() => {
      if (!grid.isConnected) {
        window.removeEventListener('resize', onResize);
        return;
      }
      if (!state.expanded) sync();
    }, 120);
    window.addEventListener('resize', onResize);
    return { btn, sync };
  }

  /* 卡片网格版：list 交给 cardGrid 渲染，再套折叠 */
  function collapsibleGrid(list, onOpen, labelFn, subFn, unit) {
    const grid = cardGrid(list, onOpen, labelFn, subFn);
    const f = foldable(grid, list.length, unit);
    return { grid, btn: f.btn, sync: f.sync };
  }

  /* ---------------- 首页平铺组件（网易云主界面式） ----------------
     不是卡片堆：继续播放平铺、歌曲用列表行、歌单/榜单用三列封面网格、
     热词用胶囊；分组只靠留白 + 标题行，不再给每块套玻璃卡片。 */

  function phonePortrait() {
    return !!(U.isPhoneLayout && U.isPhoneLayout()) && window.matchMedia('(orientation: portrait)').matches;
  }

  function fmtCount(n) {
    n = Number(n) || 0;
    if (n <= 0) return '';
    if (n >= 1e8) return (n / 1e8).toFixed(1).replace(/\.0$/, '') + '亿';
    if (n >= 1e4) return (n / 1e4).toFixed(1).replace(/\.0$/, '') + '万';
    return String(n);
  }

  /* 首页副标题只留问候语：来源、登录态不再写在标题下面（界面已经够满） */
  function sourceSubText(hi) {
    return hi || '';
  }

  /* ---------------- 首页「猜你喜欢」渐变封面卡 ----------------
     结构只有三样：渐变封面底、左上「猜你喜欢」+ 歌名—歌手、右侧封面。
     没有换一首、播放键、来源说明、歌词入口；整卡点按 = 用本源推荐列表起播并打开播放界面。 */
  /* 猜你喜欢取数：
     1) 源端给了原生猜你喜欢（酷狗私人 FM / 网易云心动模式 / QQ 雷达）→ 用它的第 1 首；
     2) 没有就回落到「第一个曲目板块按日期轮换」：同一天固定、零点后换下一首。
     返回 { items, idx }，队列用 queueFrom 从 idx 处绕一圈。 */
  function guessDayNum() {
    const d = new Date();
    return Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(2020, 0, 1)) / 86400000);
  }
  function guessPick(r, dayNum) {
    if (r && r.guess && Array.isArray(r.guess.items) && r.guess.items.length) {
      return { items: r.guess.items.slice(), idx: 0 };
    }
    const secs = discSections(r);
    const named = secs.find(
      (s) =>
        s &&
        s.kind === 'tracks' &&
        Array.isArray(s.items) &&
        s.items.length &&
        /猜你喜欢|心动模式/.test(s.title || '')
    );
    if (named) return { items: named.items.slice(), idx: 0 };
    const first = secs.find((s) => s && s.kind === 'tracks' && Array.isArray(s.items) && s.items.length);
    if (!first) return null;
    const items = first.items.slice();
    const day = dayNum == null ? guessDayNum() : dayNum;
    const idx = items.length > 1 ? ((day % items.length) + items.length) % items.length : 0;
    return { items, idx };
  }
  function queueFrom(items, idx) {
    if (!idx) return items.slice();
    return items.slice(idx).concat(items.slice(0, idx));
  }

  function guessCard() {
    const card = U.el('button', { class: 'guess-card is-loading', type: 'button', 'aria-label': '猜你喜欢' });
    const bg = U.el('span', { class: 'guess-card__bg', 'aria-hidden': 'true' });
    const art = U.el('span', { class: 'guess-card__art', 'aria-hidden': 'true' });
    const info = U.el('span', { class: 'guess-card__m' });
    const title = U.el('span', { class: 'guess-card__title', text: '猜你喜欢' });
    const song = U.el('span', { class: 'guess-card__song', text: '' });
    info.appendChild(title);
    info.appendChild(song);
    card.appendChild(bg);
    card.appendChild(info);
    card.appendChild(art);

    let mode = 'loading'; // loading | ready | login | retry
    let list = [];
    let alive = true;
    let autoRetried = false;

    const setCover = (track) => {
      const url = (MU.sources && MU.sources.coverFor ? MU.sources.coverFor(track) : '') || (track && track.cover) || '';
      if (url) {
        card.style.setProperty('--gk-cover', `url("${String(url).replace(/"/g, '%22')}")`);
        const img = U.el('img', { src: url, alt: '', loading: 'lazy' });
        img.addEventListener('error', () => {
          card.classList.add('is-noart');
          art.replaceChildren(U.icon('disc'));
        }, { once: true });
        art.replaceChildren(img);
      } else {
        card.classList.add('is-noart');
        art.replaceChildren(U.icon('disc'));
        if (track && track.isRemote && MU.sources && MU.sources.ensureCover) {
          MU.sources.ensureCover(track).then((u) => {
            if (!alive || !u || !card.isConnected) return;
            card.classList.remove('is-noart');
            card.style.setProperty('--gk-cover', `url("${String(u).replace(/"/g, '%22')}")`);
            const img = U.el('img', { src: u, alt: '', loading: 'lazy' });
            art.replaceChildren(img);
          }).catch(() => {});
        }
      }
    };

    const paintEmpty = (kind, text) => {
      mode = kind;
      card.classList.remove('is-loading', 'is-ready');
      card.classList.add('is-empty');
      list = [];
      song.textContent = text;
      art.replaceChildren(U.icon(kind === 'login' ? 'user' : 'sparkle'));
      card.classList.remove('is-noart');
    };

    const load = (force) => {
      const sid = MU.sources && MU.sources.activeId ? MU.sources.activeId() : '';
      if (!sid || !MU.sources.discovery) {
        paintEmpty('retry', '暂时没有推荐，点按重试');
        return;
      }
      mode = 'loading';
      card.classList.add('is-loading');
      card.classList.remove('is-empty', 'is-ready');
      song.textContent = '';
      MU.sources
        .discovery(sid, force ? { force: true } : undefined)
        .then((r) => {
          if (!alive || !card.isConnected) return;
          if ((MU.sources.activeId() || '') !== sid) return;
          const pick = r && r.ok !== false ? guessPick(r) : null;
          if (pick && pick.items.length) {
            list = queueFrom(pick.items, pick.idx);
            const t = list[0];
            card.style.setProperty('--gk-cover', '');
            card.classList.remove('is-noart');
            art.replaceChildren();
            setCover(t);
            song.textContent = [t.title || '未知曲目', t.artist || ''].filter(Boolean).join(' — ');
            card.classList.remove('is-loading', 'is-empty');
            card.classList.add('is-ready');
            mode = 'ready';
            return;
          }
          const err = (r && r.error) || '';
          if (/登录|授权|token/i.test(err)) {
            paintEmpty('login', `登录${MU.sources.nameOf(sid) || '音源'}后看猜你喜欢`);
            return;
          }
          // 冷启动首个外网请求可能超时：先自动补拉一次，别让首屏直接变成重试态
          if (!force && !autoRetried) {
            autoRetried = true;
            setTimeout(() => {
              if (alive && card.isConnected) load(true);
            }, 2200);
            return;
          }
          // 可能是没登录拿不到个性化推荐：问一次登录态，给出对应的提示
          MU.sources
            .loginStatus(sid)
            .then((st) => {
              if (!alive || !card.isConnected) return;
              if (st && st.loggedIn === false) paintEmpty('login', `登录${MU.sources.nameOf(sid) || '音源'}后看猜你喜欢`);
              else paintEmpty('retry', '暂时没有推荐，点按重试');
            })
            .catch(() => {
              if (alive && card.isConnected) paintEmpty('retry', '暂时没有推荐，点按重试');
            });
        })
        .catch(() => {
          if (!alive || !card.isConnected) return;
          if (!force && !autoRetried) {
            autoRetried = true;
            setTimeout(() => {
              if (alive && card.isConnected) load(true);
            }, 2200);
            return;
          }
          paintEmpty('retry', '暂时没有推荐，点按重试');
        });
    };

    card.addEventListener('click', () => {
      if (mode === 'ready' && list.length) {
        const t = list[0];
        playTrackIn(t, list.slice());
        if (MU.nowPlay && MU.nowPlay.open) MU.nowPlay.open();
        return;
      }
      if (mode === 'login') {
        if (MU.SourcePanel && MU.SourcePanel.open) MU.SourcePanel.open({ onClose: () => load(true) });
        return;
      }
      if (mode === 'retry') load(true);
    });

    load(false);
    return card;
  }

  /** 分页追加去重：按 id 去重、保留先到顺序（接口重复页不会再叠一遍） */
  function appendUnique(loaded, next) {
    const seen = new Set((loaded || []).map((x) => String(x && x.id)));
    for (const t of next || []) {
      const id = String(t && t.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      loaded.push(t);
    }
    return loaded;
  }

  /** 可视区批量补封面：对缺封面的远端曲目调源端 covers（一次 ≤30 首），回来原地换图 */
  function hydrateCovers(wrap, list) {
    if (!MU.sources || !MU.sources.batchCovers || !list || !list.length) return;
    const bySource = new Map();
    for (const s of list) {
      if (!s || !s.isRemote || !s.sourceId) continue;
      if (MU.sources.coverFor && MU.sources.coverFor(s)) continue;
      if (!bySource.has(s.sourceId)) bySource.set(s.sourceId, []);
      bySource.get(s.sourceId).push(s);
    }
    for (const [sid, arr] of bySource) {
      const todo = arr.slice(0, 30);
      MU.sources
        .batchCovers(sid, todo)
        .then((n) => {
          if (!n || !wrap.isConnected) return;
          for (const s of todo) {
            const url = MU.sources.coverFor ? MU.sources.coverFor(s) : s.cover;
            if (!url) continue;
            wrap.querySelectorAll('[data-cover-id]').forEach((el) => {
              if (el.dataset.coverId !== String(s.id) || el.querySelector('img')) return;
              const ph = el.querySelector('.card__placeholder');
              const img = U.el('img', { src: httpsSrc(url), alt: '', loading: 'lazy' });
              img.addEventListener('error', () => {
                if (img.isConnected && ph) img.replaceWith(placeholder(s));
              }, { once: true });
              if (ph) el.replaceChild(img, ph);
              else el.insertBefore(img, el.firstChild);
            });
          }
        })
        .catch(() => {});
    }
  }

  /** 加载骨架：竖列 3 行 ×2 列 / 卡片 3 张，替换「正在读取在线内容…」灰字 */
  function shelfSkeleton(kind) {
    const sec = U.el('section', { class: 'flat-sec skel-sec' });
    sec.appendChild(U.el('div', { class: 'skel-line skel-title' }));
    const box = U.el('div', { class: kind === 'cards' ? 'skel-cards' : 'skel-cols' });
    if (kind === 'cards') {
      for (let i = 0; i < 3; i++) {
        const c = U.el('div', { class: 'skel-card' });
        c.appendChild(U.el('div', { class: 'skel-art' }));
        c.appendChild(U.el('div', { class: 'skel-line' }));
        box.appendChild(c);
      }
    } else {
      for (let i = 0; i < 2; i++) {
        const col = U.el('div', { class: 'skel-col' });
        for (let j = 0; j < 3; j++) {
          const r = U.el('div', { class: 'skel-row' });
          r.appendChild(U.el('div', { class: 'skel-art skel-art--sm' }));
          const m = U.el('div', { class: 'skel-m' });
          m.appendChild(U.el('div', { class: 'skel-line' }));
          m.appendChild(U.el('div', { class: 'skel-line skel-line--short' }));
          r.appendChild(m);
          col.appendChild(r);
        }
        box.appendChild(col);
      }
    }
    sec.appendChild(box);
    return sec;
  }

  /** 横滑竖列曲目架：一列 3 首，右滑露出下一列；圆点表示当前列；无「更多」 */
  function shelfTracksSection(s, sourceId) {
    const sec = U.el('section', { class: 'flat-sec' });
    const head = U.el('div', { class: 'flat-sec__head' });
    const left = U.el('div', { class: 'flat-sec__t', text: s.title || '推荐' });
    if (s.hint) left.appendChild(U.el('span', { class: 'flat-sec__hint', text: s.hint }));
    head.appendChild(left);
    const items = s.items || [];
    const cols = Math.ceil(items.length / 3);
    const dots = U.el('span', { class: 'shelf-dots', 'aria-hidden': 'true' });
    if (cols > 1) {
      for (let i = 0; i < cols; i++) dots.appendChild(U.el('i', i === 0 ? { class: 'on' } : {}));
      head.appendChild(dots);
    }
    sec.appendChild(head);
    const rail = U.el('div', { class: 'shelf-rail' });
    for (let i = 0; i < items.length; i += 3) {
      const col = U.el('div', { class: 'shelf-col' });
      for (let j = i; j < i + 3 && j < items.length; j++) {
        const t = items[j];
        const row = U.el('div', { class: 'shelf-row', role: 'button', tabindex: '0' });
        const art = coverNode(t, 'shelf-row__art');
        art.dataset.coverId = String(t.id);
        row.appendChild(art);
        const m = U.el('div', { class: 'shelf-row__m' });
        m.appendChild(U.el('div', { class: 'shelf-row__t truncate', text: t.title || '未知曲目' }));
        m.appendChild(U.el('div', { class: 'shelf-row__a truncate', text: t.artist || '未知歌手' }));
        row.appendChild(m);
        if (MU.sources && MU.sources.likeSong) row.appendChild(onlineLikeNode(t));
        const play = () => MU.sources.play(t, items);
        row.addEventListener('click', play);
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            play();
          }
        });
        col.appendChild(row);
      }
      rail.appendChild(col);
    }
    sec.appendChild(rail);
    if (cols > 1) {
      let raf = 0;
      rail.addEventListener(
        'scroll',
        () => {
          if (raf) return;
          raf = requestAnimationFrame(() => {
            raf = 0;
            const col = rail.querySelector('.shelf-col');
            if (!col) return;
            const step = col.offsetWidth + 12;
            const idx = Math.max(0, Math.min(cols - 1, Math.round(rail.scrollLeft / step)));
            Array.prototype.forEach.call(dots.children, (d, i) => d.classList.toggle('on', i === idx));
          });
        },
        { passive: true }
      );
    }
    if (MU.sources && MU.sources.ensureLikedIds && sourceId) MU.sources.ensureLikedIds(sourceId);
    bindOnlineLikes();
    hydrateCovers(rail, items);
    return sec;
  }

  /** 横滑卡片架（排行榜 / 推荐歌单）：卡片宽 118，只留封面 + 播放量角标 + 名称，无副标题、无「更多」 */
  function shelfCardsSection(s, sourceId, sourceName) {
    const sec = U.el('section', { class: 'flat-sec' });
    const head = U.el('div', { class: 'flat-sec__head' });
    head.appendChild(U.el('div', { class: 'flat-sec__t', text: s.title || '推荐' }));
    sec.appendChild(head);
    const rail = U.el('div', { class: 'shelf-cards' });
    for (const item of (s.items || []).slice(0, 12)) {
      const card = U.el('button', { class: 'shelf-card', type: 'button' });
      const art = coverNode(item, 'shelf-card__art');
      const cnt = fmtCount(item.playCount || item.playcount);
      if (cnt) art.appendChild(U.el('span', { class: 'shelf-card__cnt', text: cnt }));
      card.appendChild(art);
      card.appendChild(U.el('div', { class: 'shelf-card__name', text: item.name || item.title || '未命名' }));
      card.addEventListener('click', () => {
        MU.hero.begin(card);
        const listId =
          item.kind === 'playlist' || item.kind === 'audiusPlaylist'
            ? String(item.id)
            : item.listId || (item.kind === 'rank' ? 'rank:' + item.id : String(item.id));
        MU.bus.emit('ui:navigate', {
          view: 'onlineList',
          params: {
            sourceId: item.sourceId || sourceId,
            listId,
            name: item.name,
            count: Number(item.count) || 0,
            sourceName,
            cover: item.cover,
          },
        });
      });
      rail.appendChild(card);
    }
    sec.appendChild(rail);
    return sec;
  }

  function flatSection(title, opts) {
    opts = opts || {};
    const sec = U.el('section', { class: 'flat-sec' });
    const head = U.el('div', { class: 'flat-sec__head' });
    const left = U.el('div', { class: 'flat-sec__t', text: title });
    if (opts.hint) left.appendChild(U.el('span', { class: 'flat-sec__hint', text: opts.hint }));
    head.appendChild(left);
    if (opts.moreLabel && opts.onMore) {
      const m = U.el('button', { class: 'flat-sec__more', type: 'button' }, [
        U.el('span', { text: opts.moreLabel }),
        U.icon('chevron-right'),
      ]);
      m.addEventListener('click', opts.onMore);
      head.appendChild(m);
    }
    sec.appendChild(head);
    return sec;
  }

  /** 曲目列表行：小方封面 + 歌名 + 歌手 + 时长；超过 4 行折起，可展开 */
  function flatTrackList(list, onPlay, unit) {
    const wrap = U.el('div', { class: 'flat-list' });
    const rows = [];
    let n = 0;
    for (const s of list) {
      n += 1;
      const row = U.el('button', { class: 'flat-song', type: 'button' });
      row.appendChild(U.el('span', { class: 'flat-song__idx', text: String(n).padStart(2, '0') }));
      row.appendChild(coverNode(s, 'flat-song__art'));
      const m = U.el('div', { class: 'flat-song__m' });
      const title = U.el('div', { class: 'flat-song__title truncate', text: s.title || '未知曲目' });
      if (s.raw && Number(s.raw.payType) > 0) title.appendChild(U.el('span', { class: 'flat-song__tag', text: 'VIP' }));
      m.appendChild(title);
      const sub = [s.artist || '未知歌手', s.album || ''].filter(Boolean).join(' · ');
      m.appendChild(U.el('div', { class: 'flat-song__sub truncate', text: sub }));
      row.appendChild(m);
      if (s.duration) row.appendChild(U.el('span', { class: 'flat-song__dur', text: U.fmtTime(s.duration) }));
      row.addEventListener('click', () => onPlay(s, list));
      wrap.appendChild(row);
      rows.push(row);
    }
    if (rows.length > 4) {
      for (let i = 4; i < rows.length; i++) rows[i].classList.add('is-folded');
      const more = U.el('button', { class: 'flat-more', type: 'button' }, [
        U.el('span', { text: `查看全部 ${rows.length} ${unit || '首'}` }),
      ]);
      more.addEventListener('click', () => {
        const open = more.classList.toggle('is-open');
        for (let i = 4; i < rows.length; i++) rows[i].classList.toggle('is-folded', !open);
        more.querySelector('span').textContent = open ? '收起' : `查看全部 ${rows.length} ${unit || '首'}`;
      });
      wrap.appendChild(more);
    }
    return wrap;
  }

  /** 封面网格：三列方形圆角封面 + 名称 + 副标题，无外层卡片边框 */
  function flatCardGrid(items, onOpen, labelFn, subFn) {
    const grid = U.el('div', { class: 'flat-grid' });
    for (const item of items) {
      const card = U.el('button', { class: 'flat-card', type: 'button' });
      const art = coverNode(item, 'flat-card__art');
      const cnt = fmtCount(item.playCount || item.playcount);
      if (cnt) art.appendChild(U.el('span', { class: 'flat-card__cnt', text: cnt }));
      card.appendChild(art);
      card.appendChild(U.el('div', { class: 'flat-card__name', text: labelFn(item) }));
      const sub = subFn(item);
      if (sub) card.appendChild(U.el('div', { class: 'flat-card__sub truncate', text: sub }));
      card.addEventListener('click', () => onOpen(item, card));
      grid.appendChild(card);
    }
    return grid;
  }

  /** 音源 discovery 返回 → sections 数组（新协议优先，旧字段兜底） */
  function discSections(r) {
    if (r && Array.isArray(r.sections)) {
      return r.sections.filter((s) => s && Array.isArray(s.items) && s.items.length);
    }
    const out = [];
    if (r && r.daily && r.daily.length) out.push({ id: 'daily', title: '每日推荐', hint: '每天更新', kind: 'tracks', items: r.daily });
    if (r && r.picks && r.picks.list && r.picks.list.length) {
      out.push({ id: 'picks', title: r.picks.title || '精选', hint: r.picks.hint || '', kind: 'tracks', items: r.picks.list });
    }
    if (r && r.ranks && r.ranks.length) out.push({ id: 'ranks', title: '排行榜', kind: 'cards', items: r.ranks });
    if (r && r.recommends && r.recommends.length) out.push({ id: 'recommends', title: '推荐歌单', kind: 'cards', items: r.recommends });
    if (r && r.hot && r.hot.length) out.push({ id: 'hot', title: '热搜', kind: 'chips', items: r.hot });
    return out;
  }

  function playHotKeyword(kw) {
    // 竖屏：进独立搜索页并带上关键词；桌面仍走灵动岛搜索
    if (phonePortrait() || !MU.island || !MU.island.openSearch) {
      MU.bus.emit('ui:navigate', { view: 'search', params: { query: kw } });
      return;
    }
    MU.island.openSearch();
    setTimeout(() => {
      const inp = document.querySelector('#island-input');
      if (!inp) return;
      inp.value = kw;
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    }, 220);
  }

  /** 竖屏首页的在线发现区：按 sections 依次渲染，不写死五个区块。
      冷启动首个外网请求可能较慢，允许某几个板块先到先显示，2.2 秒后强制重拉一次补齐。 */
  function flatDiscoveryShelf() {
    const wrap = U.el('div', { class: 'disc-shelf' });
    const showSkeleton = () => {
      wrap.replaceChildren(shelfSkeleton('tracks'), shelfSkeleton('cards'));
    };
    showSkeleton();
    let retried = false;
    // 首页只算曲目架 + 卡片架（热搜已移到搜索页）
    const EXPECT = { kugou: 4, netease: 3, qq: 3, audius: 2, spotify: 2 };

    function paint(r) {
      wrap.replaceChildren();
      const sourceId = r.sourceId || MU.sources.activeId();
      const sourceName = r.sourceName || MU.sources.nameOf(sourceId) || '';
      const sections = discSections(r);
      for (const s of sections) {
        if (s.kind === 'tracks') wrap.appendChild(shelfTracksSection(s, sourceId));
        else if (s.kind === 'cards') wrap.appendChild(shelfCardsSection(s, sourceId, sourceName));
      }
      // 板块比该音源常规数量少（冷启动有子请求超时）：稍后强制重拉一次补齐
      const expect = EXPECT[sourceId] || 0;
      if (!retried && expect && sections.length < expect) {
        retried = true;
        setTimeout(() => {
          if (!wrap.isConnected) return;
          MU.sources
            .discovery(sourceId, { force: true })
            .then((r2) => {
              if (!wrap.isConnected || !r2 || r2.ok === false) return;
              if (discSections(r2).length > discSections(r).length) paint(r2);
            })
            .catch(() => {});
        }, 2200);
      }
    }

    function retryLater() {
      if (retried) return false;
      retried = true;
      showSkeleton();
      setTimeout(() => {
        if (!wrap.isConnected) return;
        MU.sources
          .discovery(undefined, { force: true })
          .then((r2) => {
            if (!wrap.isConnected) return;
            if (!r2 || r2.ok === false || !discSections(r2).length) {
              wrap.replaceChildren(
                U.el('div', { class: 'flat-note', text: (r2 && r2.error) || '在线内容读取失败，稍后再试' })
              );
              return;
            }
            paint(r2);
          })
          .catch(() => {
            if (wrap.isConnected) {
              wrap.replaceChildren(U.el('div', { class: 'flat-note', text: '在线内容读取失败，稍后再试' }));
            }
          });
      }, 1800);
      return true;
    }
    /* 先拿到的可能是上次存的快照：后台刷新回来后（source:discovery）悄悄换掉，
       位置不动，只重画这几个架子。离开首页自动退订。 */
    const offDisc = MU.bus.on('source:discovery', (p) => {
      if (!wrap.isConnected) {
        if (typeof offDisc === 'function') offDisc();
        return;
      }
      if (!p || !p.data) return;
      const cur = MU.sources.activeId();
      if (p.sourceId && cur && String(p.sourceId) !== String(cur)) return;
      if (discSections(p.data).length) paint(p.data);
    });
    MU.sources
      .discovery()
      .then((r) => {
        if (!wrap.isConnected) return;
        if (!r || r.ok === false || !discSections(r).length) {
          if (retryLater()) return;
          wrap.replaceChildren(U.el('div', { class: 'flat-note', text: (r && r.error) || '这个音源暂时没有首页推荐' }));
          return;
        }
        paint(r);
      })
      .catch(() => {
        if (retryLater()) return;
        if (wrap.isConnected) {
          wrap.replaceChildren(U.el('div', { class: 'flat-note', text: '在线内容读取失败，稍后再试' }));
        }
      });
    return wrap;
  }

  /** 把本地专辑 / 在线歌单之类统一塞进三列网格（首页平铺用） */
  function flatPlaylistSection(title, items, onOpen, opts) {
    const sec = flatSection(title, opts || {});
    const grid = flatCardGrid(
      items,
      onOpen,
      (p) => p.name || p.title || '未命名',
      (p) => p.intro || p.sub || (p.count ? `${p.count} 首` : '')
    );
    sec.appendChild(grid);
    return sec;
  }

  /* ---------------- home ---------------- */

  /** 本地库为空时首页的在线歌单区块：异步填充，切走就丢弃 */
  function onlineShelf() {
    const holder = U.el('div', { class: 'shelf' });
    holder.appendChild(U.el('div', { class: 'view__sub', text: '正在读取账号歌单…' }));
    const sec = section('我的歌单', '全部', () => MU.bus.emit('ui:navigate', 'online'), holder);
    MU.sources
      .playlists()
      .then((list) => {
        if (!sec.isConnected) return;
        holder.replaceChildren();
        const ok = (list || []).filter((p) => p && !p.error);
        if (!ok.length) {
          holder.appendChild(U.el('div', { class: 'view__sub', text: '没有读到歌单，去「在线歌单」看看登录状态。' }));
          return;
        }
        for (const p of ok) holder.appendChild(playlistCard(p));
        const f = foldable(holder, ok.length, '个');
        sec._tools.appendChild(f.btn);
        requestAnimationFrame(() => {
          if (holder.isConnected) f.sync();
        });
      })
      .catch(() => {
        if (sec.isConnected) holder.replaceChildren(U.el('div', { class: 'view__sub', text: '读取账号歌单失败' }));
      });
    return sec;
  }

  /* 在线发现：每日推荐 / 排行榜 / 推荐歌单 / 热搜。内容都从「当前音源」取，
     换音源就换一套；哪个音源没实现对应能力，对应区块直接不出现。
     返回四个独立区块，首页按「每日推荐 → 最近播放 → 榜单/歌单 → 热搜」摆。 */
  function discoveryShelf() {
    const dailyHolder = U.el('div');
    dailyHolder.appendChild(U.el('div', { class: 'view__sub', text: '正在读取在线内容…' }));
    // 注意：collapsibleGrid 自己就是 .shelf（grid 容器），holder 只能是普通 div，
    // 再套一层 .shelf 会变成「网格里放网格」，卡片全被挤成一列。
    /* 精选：标题和副标题都由音源给（酷狗叫「热门精选」，网易云另有叫法），
       没数据整块隐藏。上游 1.6 加的板块，移植版之前漏了。 */
    const pickHolder = U.el('div');
    const rankHolder = U.el('div');
    const recHolder = U.el('div');
    const hotHolder = U.el('div', { class: 'hotwords' });

    const dailySec = section('每日推荐', '', null, dailyHolder);
    dailySec.querySelector('.section__title').appendChild(U.el('span', { class: 'section__hint', text: '每天更新' }));
    const pickSec = section('精选', '', null, pickHolder);
    const rankSec = section('排行榜', '', null, rankHolder);
    const recSec = section('推荐歌单', '', null, recHolder);
    const hotSec = section('热搜', '', null, hotHolder);

    MU.sources
      .discovery()
      .then((r) => {
        if (!dailySec.isConnected) return;
        if (!r || r.ok === false) {
          dailySec.remove();
          pickSec.remove();
          rankSec.remove();
          recSec.remove();
          hotSec.remove();
          return;
        }

        if (r.daily && r.daily.length) {
          const list = r.daily;
          const dg = collapsibleGrid(list, (t) => MU.sources.play(t, list), (t) => t.title || t.name, (t) => t.artist || '未知歌手', '首');
          dailyHolder.replaceChildren(dg.grid);
          dailySec._tools.appendChild(dg.btn);
          // 先挂进页面量出一行有几张，再折叠
          requestAnimationFrame(() => {
            if (dg.grid.isConnected) dg.sync();
          });
        } else dailySec.remove();

        if (r.picks && r.picks.list && r.picks.list.length) {
          const list = r.picks.list;
          const titleEl = pickSec.querySelector('.section__title');
          if (titleEl && r.picks.title) titleEl.textContent = r.picks.title;
          if (titleEl && r.picks.hint) {
            titleEl.appendChild(U.el('span', { class: 'section__hint', text: r.picks.hint }));
          }
          const pg = collapsibleGrid(
            list,
            (t) => MU.sources.play(t, list),
            (t) => t.title || t.name,
            (t) => t.artist || '未知歌手',
            '首'
          );
          pickHolder.replaceChildren(pg.grid);
          pickSec._tools.appendChild(pg.btn);
          requestAnimationFrame(() => {
            if (pg.grid.isConnected) pg.sync();
          });
        } else pickSec.remove();

        if (r.ranks && r.ranks.length) {
          // 榜单当虚拟歌单：宿主按 rank:<id> 取曲目，详情页直接复用。
          // 网易云的榜本身就是歌单，kind=playlist，直接按歌单 id 读。
          const rg = collapsibleGrid(
            r.ranks,
            (rk, card) => {
              MU.hero.begin(card);
              MU.bus.emit('ui:navigate', {
                view: 'onlineList',
                params: {
                  sourceId: r.sourceId,
                  listId: rk.kind === 'playlist' ? rk.id : 'rank:' + rk.id,
                  name: rk.name,
                  count: 0,
                  sourceName: r.sourceName,
                  cover: rk.cover,
                },
              });
            },
            (rk) => rk.name,
            (rk) => rk.intro || '榜单',
            '个'
          );
          rankHolder.replaceChildren(rg.grid);
          rankSec._tools.appendChild(rg.btn);
          requestAnimationFrame(() => {
            if (rg.grid.isConnected) rg.sync();
          });
        } else rankSec.remove();

        if (r.recommends && r.recommends.length) {
          const pg = collapsibleGrid(
            r.recommends,
            (p, card) => {
              MU.hero.begin(card);
              MU.bus.emit('ui:navigate', {
                view: 'onlineList',
                params: {
                  sourceId: r.sourceId,
                  listId: p.id,
                  name: p.name,
                  count: Number(p.count) || 0,
                  sourceName: r.sourceName,
                  cover: p.cover,
                },
              });
            },
            (p) => p.name,
            (p) => p.intro || '推荐歌单',
            '个'
          );
          recHolder.replaceChildren(pg.grid);
          recSec._tools.appendChild(pg.btn);
          requestAnimationFrame(() => {
            if (pg.grid.isConnected) pg.sync();
          });
        } else recSec.remove();

        if (r.hot && r.hot.length) {
          hotHolder.replaceChildren();
          for (const kw of r.hot) {
            const chip = U.el('button', { class: 'hotword' }, [U.el('span', { text: kw })]);
            chip.addEventListener('click', () => {
              MU.island.openSearch();
              // 搜索框由灵动岛自己清空，填词要等它打开后
              setTimeout(() => {
                const inp = document.querySelector('#island-input');
                if (!inp) return;
                inp.value = kw;
                inp.dispatchEvent(new Event('input', { bubbles: true }));
              }, 220);
            });
            hotHolder.appendChild(chip);
          }
        } else hotSec.remove();
      })
      .catch(() => {
        dailySec.remove();
        pickSec.remove();
        rankSec.remove();
        recSec.remove();
        hotSec.remove();
      });

    return { daily: dailySec, picks: pickSec, ranks: rankSec, recommends: recSec, hot: hotSec };
  }

  /* ---------------- 搜索页（独立视图，竖屏入口） ----------------
     空查询态 = 历史搜索 chips + 双列热搜榜；输入后 = 在线结果 + 本地结果。
     历史存 localStorage['muonify.searchHistory']：最多 20 条、去重、最新在前。
     热搜来自当前音源（MU.sources.hot），拿不到简介就不显示简介那一行。 */
  const SEARCH_HISTORY_KEY = 'muonify.searchHistory';
  let searchHotCache = { sid: '', at: 0, list: [] };

  function readSearchHistory() {
    try {
      const raw = window.localStorage.getItem(SEARCH_HISTORY_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr)
        ? arr.filter((x) => typeof x === 'string' && x.trim()).slice(0, 20)
        : [];
    } catch (e) {
      return [];
    }
  }
  function writeSearchHistory(list) {
    try {
      window.localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify((list || []).slice(0, 20)));
    } catch (e) {}
  }
  function pushSearchHistory(kw) {
    const q = String(kw || '').trim();
    if (!q) return readSearchHistory();
    const next = [q].concat(readSearchHistory().filter((x) => x !== q)).slice(0, 20);
    writeSearchHistory(next);
    return next;
  }
  function localSearch(keyword) {
    const q = String(keyword || '').trim().toLowerCase();
    if (!q) return [];
    const all = (L() && L().lib && L().lib.tracks) || [];
    return all
      .filter((t) => {
        const hay = [t.title || t.name, t.artist, t.album].filter(Boolean).join(' ').toLowerCase();
        return hay.indexOf(q) >= 0;
      })
      .slice(0, 30);
  }

  function searchSkeleton(rows) {
    const box = U.el('div', { class: 'search-skel' });
    for (let i = 0; i < (rows || 4); i++) {
      const r = U.el('div', { class: 'search-skel__row' });
      r.appendChild(U.el('div', { class: 'skel-art skel-art--sm' }));
      const m = U.el('div', { class: 'skel-m' });
      m.appendChild(U.el('div', { class: 'skel-line' }));
      m.appendChild(U.el('div', { class: 'skel-line skel-line--short' }));
      r.appendChild(m);
      box.appendChild(r);
    }
    return box;
  }

  function renderSearch(root, params) {
    const view = U.el('div', { class: 'view search-view' });
    const sid = (MU.sources && MU.sources.activeId && MU.sources.activeId()) || '';
    const sourceName = (MU.sources && MU.sources.nameOf && MU.sources.nameOf(sid)) || '';
    const online = !!(MU.sources && MU.sources.available && MU.sources.available());

    /* 顶部一行：圆返回键 + 胶囊输入框（内嵌放大镜 / 细环 loading / 清除）+「搜索」 */
    const bar = U.el('div', { class: 'search-bar' });
    const back = U.el('button', { class: 'search-bar__back', type: 'button', 'aria-label': '返回' });
    back.appendChild(U.icon('back'));
    bar.appendChild(back);
    const field = U.el('div', { class: 'search-bar__field' });
    field.appendChild(U.icon('search'));
    const input = U.el('input', {
      type: 'search',
      placeholder: '搜索歌曲、歌手、专辑',
      autocomplete: 'off',
      enterkeyhint: 'search',
      'aria-label': '搜索',
    });
    field.appendChild(input);
    const ring = U.el('span', { class: 'search-bar__ring', 'aria-hidden': 'true' });
    field.appendChild(ring);
    const clear = U.el('button', { class: 'search-bar__clear', type: 'button', 'aria-label': '清空输入' });
    clear.appendChild(U.icon('close'));
    field.appendChild(clear);
    bar.appendChild(field);
    const goBtn = U.el('button', { class: 'search-bar__go', type: 'button', text: '搜索' });
    bar.appendChild(goBtn);
    view.appendChild(bar);

    const body = U.el('div', { class: 'search-body' });
    view.appendChild(body);
    root.replaceChildren(view);

    let reqSeq = 0;
    let debounce = 0;

    /* 空态 ↔ 结果态交叉淡入：旧内容绝对定位淡出，新内容上移淡入，不整页闪 */
    function swap(next) {
      const cur = body.firstElementChild;
      if (cur) {
        cur.classList.add('is-leaving');
        setTimeout(() => {
          if (cur.isConnected) cur.remove();
        }, 200);
      }
      next.classList.add('is-entering');
      body.appendChild(next);
      requestAnimationFrame(() => requestAnimationFrame(() => next.classList.remove('is-entering')));
    }

    function paintHot(box, items) {
      const left = U.el('div', { class: 'search-hot__col' });
      const right = U.el('div', { class: 'search-hot__col' });
      const half = Math.ceil(items.length / 2);
      items.forEach((it, i) => {
        const rank = i + 1;
        const row = U.el('button', { class: 'search-hot__row', type: 'button' });
        row.appendChild(
          U.el('span', {
            class: 'search-hot__no' + (rank <= 3 ? ' is-top' : ''),
            text: String(rank),
          })
        );
        const m = U.el('span', { class: 'search-hot__m' });
        m.appendChild(U.el('span', { class: 'search-hot__kw truncate', text: it.keyword }));
        // 酷狗 hot_tab 的 reason 经常与关键词完全相同：同词只显示一行，不重复造简介
        const reason = it.reason && it.reason !== it.keyword ? it.reason : '';
        if (reason) m.appendChild(U.el('span', { class: 'search-hot__rs truncate', text: reason }));
        row.appendChild(m);
        row.addEventListener('click', () => {
          input.value = it.keyword;
          submit(it.keyword);
        });
        (i < half ? left : right).appendChild(row);
      });
      box.replaceChildren(left, right);
    }

    function loadHot(box) {
      if (!online) {
        box.replaceChildren(U.el('div', { class: 'search-note', text: '未连接在线音源，现在只能搜索本地歌曲' }));
        return;
      }
      if (searchHotCache.sid === sid && searchHotCache.list.length && Date.now() - searchHotCache.at < 3600e3) {
        paintHot(box, searchHotCache.list);
        return;
      }
      const seq = reqSeq;
      MU.sources
        .hot(sid)
        .then((list) => {
          if (!box.isConnected || seq !== reqSeq) return;
          const arr = (list || [])
            .map((x) => {
              if (!x) return null;
              if (typeof x === 'string') return { keyword: x, reason: '' };
              return {
                keyword: String(x.keyword || x.name || x.first || '').trim(),
                reason: String(x.reason || x.desc || x.description || '').trim(),
              };
            })
            .filter((x) => x && x.keyword)
            .slice(0, 12);
          searchHotCache = { sid, at: Date.now(), list: arr };
          if (!arr.length) {
            box.replaceChildren(U.el('div', { class: 'search-note', text: '这个音源暂时没有热搜榜' }));
            return;
          }
          paintHot(box, arr);
        })
        .catch(() => {
          if (box.isConnected) box.replaceChildren(U.el('div', { class: 'search-note', text: '热搜读取失败' }));
        });
    }

    function buildEmpty() {
      const wrap = U.el('div', { class: 'search-empty' });
      const history = readSearchHistory();
      if (history.length) {
        const sec = U.el('section', { class: 'search-sec' });
        const head = U.el('div', { class: 'search-sec__head' });
        head.appendChild(U.el('span', { class: 'search-sec__t', text: '历史搜索' }));
        const clr = U.el('button', { class: 'search-sec__clr', type: 'button', text: '清空' });
        clr.addEventListener('click', () => {
          writeSearchHistory([]);
          swap(buildEmpty());
        });
        head.appendChild(clr);
        sec.appendChild(head);
        const chips = U.el('div', { class: 'search-chips' });
        history.forEach((kw, i) => {
          const chip = U.el('span', {
            class: 'search-chip',
            role: 'button',
            tabindex: '0',
            style: `--i:${Math.min(i, 12)}`,
          });
          chip.appendChild(U.el('span', { class: 'search-chip__t truncate', text: kw }));
          const del = U.el('button', { class: 'search-chip__x', type: 'button', 'aria-label': '删除这条历史' });
          del.appendChild(U.icon('close'));
          del.addEventListener('click', (e) => {
            e.stopPropagation();
            writeSearchHistory(readSearchHistory().filter((x) => x !== kw));
            swap(buildEmpty());
          });
          chip.appendChild(del);
          chip.addEventListener('click', () => {
            input.value = kw;
            submit(kw);
          });
          chips.appendChild(chip);
        });
        sec.appendChild(chips);
        wrap.appendChild(sec);
      }

      const hotSec = U.el('section', { class: 'search-sec' });
      const hotHead = U.el('div', { class: 'search-sec__head' });
      hotHead.appendChild(U.el('span', { class: 'search-sec__t', text: '热搜榜' }));
      if (online) hotHead.appendChild(U.el('span', { class: 'search-sec__h', text: '每小时更新' }));
      hotSec.appendChild(hotHead);
      const hotBox = U.el('div', { class: 'search-hot' });
      hotBox.appendChild(searchSkeleton(4));
      hotSec.appendChild(hotBox);
      wrap.appendChild(hotSec);
      loadHot(hotBox);
      return wrap;
    }

    function buildResults(q, onlineList, local, loading, errMsg) {
      const wrap = U.el('div', { class: 'search-results' });
      if (online) {
        const sec = U.el('section', { class: 'search-sec search-sec--online' });
        const head = U.el('div', { class: 'search-sec__head' });
        head.appendChild(U.el('span', { class: 'search-sec__t', text: '在线' }));
        if (sourceName) head.appendChild(U.el('span', { class: 'search-sec__h', text: '· ' + sourceName }));
        if (!loading && onlineList) {
          head.appendChild(
            U.el('span', {
              class: 'search-sec__cnt',
              text: onlineList.length ? `找到 ${onlineList.length} 首` : '',
            })
          );
        }
        sec.appendChild(head);
        if (loading) {
          sec.appendChild(searchSkeleton(3));
        } else if (onlineList && onlineList.length) {
          sec.appendChild(renderOnlineList(onlineList, { singleSource: true }));
        } else {
          sec.appendChild(U.el('div', { class: 'search-note', text: errMsg || `没有找到「${q}」相关的在线歌曲` }));
        }
        wrap.appendChild(sec);
      } else if (!loading) {
        wrap.appendChild(
          U.el('section', { class: 'search-sec' }, [
            U.el('div', { class: 'search-sec__head' }, [U.el('span', { class: 'search-sec__t', text: '在线' })]),
            U.el('div', { class: 'search-note', text: '未连接在线音源，只能搜索本地歌曲' }),
          ])
        );
      }

      if (local && local.length) {
        const sec = U.el('section', { class: 'search-sec search-sec--local' });
        const head = U.el('div', { class: 'search-sec__head' });
        head.appendChild(U.el('span', { class: 'search-sec__t', text: '本地' }));
        head.appendChild(U.el('span', { class: 'search-sec__h', text: '· ' + local.length + ' 首' }));
        sec.appendChild(head);
        const box = U.el('div', { class: 'search-local' });
        for (const t of local) {
          const row = U.el('button', { class: 'search-local__row', type: 'button' });
          row.appendChild(coverNode(t, 'search-local__art'));
          const m = U.el('div', { class: 'search-local__m' });
          m.appendChild(U.el('div', { class: 'search-local__t truncate', text: t.title || t.name || '未知曲目' }));
          m.appendChild(
            U.el('div', {
              class: 'search-local__s truncate',
              text: [t.artist || '未知歌手', t.album || ''].filter(Boolean).join(' · '),
            })
          );
          row.appendChild(m);
          if (t.duration) row.appendChild(U.el('span', { class: 'search-local__d', text: U.fmtTime(t.duration) }));
          row.addEventListener('click', () => playTrackIn(t, local));
          box.appendChild(row);
        }
        sec.appendChild(box);
        wrap.appendChild(sec);
      }

      if (!loading && online && (!onlineList || !onlineList.length) && (!local || !local.length)) {
        wrap.appendChild(U.el('div', { class: 'search-empty-tip', text: '换个关键词试试，或切到别的音源' }));
      }
      return wrap;
    }

    function syncClear() {
      clear.classList.toggle('is-on', !!input.value.trim());
    }

    function showEmpty() {
      reqSeq += 1;
      field.classList.remove('is-loading');
      swap(buildEmpty());
    }

    function run(kw, record) {
      const q = String(kw == null ? input.value : kw).trim();
      if (!q) {
        showEmpty();
        return;
      }
      if (record !== false) pushSearchHistory(q);
      syncClear();
      const seq = ++reqSeq;
      const local = localSearch(q);
      field.classList.add('is-loading');
      swap(buildResults(q, null, local, true));
      if (!online) {
        field.classList.remove('is-loading');
        if (seq === reqSeq) swap(buildResults(q, [], local, false));
        return;
      }
      MU.sources
        .search(q)
        .then((list) => {
          if (!view.isConnected || seq !== reqSeq) return;
          field.classList.remove('is-loading');
          swap(buildResults(q, Array.isArray(list) ? list : [], local, false));
        })
        .catch(() => {
          if (!view.isConnected || seq !== reqSeq) return;
          field.classList.remove('is-loading');
          swap(buildResults(q, [], local, false, '在线搜索失败，稍后再试'));
        });
    }

    /* 提交：优先传进来的词，否则读输入框；热词点击 / 软键盘「搜索」都走这里 */
    function submit(kw) {
      window.clearTimeout(debounce);
      const q = String(kw == null ? input.value : kw).trim();
      if (!q) {
        showEmpty();
        return;
      }
      run(q, true);
      input.blur();
    }

    input.addEventListener('input', () => {
      syncClear();
      const q = input.value.trim();
      window.clearTimeout(debounce);
      if (!q) {
        showEmpty();
        return;
      }
      debounce = window.setTimeout(() => run(q, true), 280);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submit();
      }
    });
    goBtn.addEventListener('click', () => submit());
    clear.addEventListener('click', () => {
      window.clearTimeout(debounce);
      input.value = '';
      syncClear();
      showEmpty();
      input.focus({ preventScroll: true });
    });
    /* ← 有内容时先清空再返回；空内容直接回上一页 */
    back.addEventListener('click', () => {
      if (input.value.trim()) {
        window.clearTimeout(debounce);
        input.value = '';
        syncClear();
        showEmpty();
        return;
      }
      MU.nav.back('home');
    });

    const initQuery = params && params.query ? String(params.query).trim() : '';
    if (initQuery) {
      input.value = initQuery;
      syncClear();
      run(initQuery, true);
    } else {
      syncClear();
      swap(buildEmpty());
      setTimeout(() => {
        if (input.isConnected) input.focus({ preventScroll: true });
      }, 120);
    }
  }

  function renderHome(root) {
    const all = L().lib.tracks;
    const recent = L().recentTracks();
    const albums = L().albums();
    const lastId = MU.state.lastTrack;
    const lastTrack = lastId ? L().findTrack(lastId) : null;
    const heroTrack = MU.player.current || lastTrack || recent[0] || all[0] || null;
    const isResume = !!(MU.player.current || (heroTrack && MU.state.positions && MU.state.positions[heroTrack.id] > 3));
    const flat = phonePortrait();

    const view = U.el('div', { class: 'view' });
    /* --home 标记只用来在手机档把搜索换成整行，别把其它页的页头一起改掉 */
    const head = U.el('div', { class: 'view__head view__head--home' });
    const left = U.el('div');
    /* 首页原来三行叠着：问候语眉标 / 欢迎回来 / 数字副标题。眉标删掉，
       问候并进副标题，首屏直接多出 19px 给封面。 */
    left.appendChild(U.el('div', { class: 'view__title', text: '欢迎回来' }));
    const hi = greeting();
    // 副标题只放问候语：不再拼「来自 XX 音乐 · 已登录」
    left.appendChild(U.el('div', { class: 'view__sub', text: hi }));
    head.appendChild(left);

    const actions = U.el('div', { class: 'view__actions' });
    /* 手机上它是整行搜索条的样式（见 mobile.css 的 btn--searchbar），
       桌面仍是右上角那颗小胶囊。文案跟着变长，看起来才像输入框而不是按钮。 */
    const searchBtn = U.el('button', { class: 'btn btn--searchbar' }, [
      U.icon('search'),
      U.el('span', { text: '搜索歌曲、歌手、专辑' }),
    ]);
    searchBtn.addEventListener('click', () => {
      if (flat) MU.bus.emit('ui:navigate', 'search');
      else MU.island.openSearch();
    });
    actions.appendChild(searchBtn);
    head.appendChild(actions);
    view.appendChild(head);

    if (flat) view.appendChild(guessCard());
    else view.appendChild(heroCard(heroTrack, { resume: isResume, list: recent.length ? recent : all }));

    // 在线发现：跟着当前音源走，本地库空不空都展示。
    const online = !!(MU.sources && MU.sources.available());

    if (flat) {
      /* 竖屏：平铺信息流，只有猜你喜欢 → 在线发现（每日推荐 / 热门精选 / 排行榜 / 推荐歌单）。
         最近播放、本地专辑不再放首页（收纳页与底栏入口仍可进对应页面）。 */
      if (online) view.appendChild(flatDiscoveryShelf());
    } else {
      const disc = online ? discoveryShelf() : null;
      if (disc) {
        view.appendChild(disc.daily);
        view.appendChild(disc.picks);
      }

      if (recent.length) {
        const cg = collapsibleGrid(
          recent,
          (t) => playTrackIn(t, recent),
          (t) => t.title || t.name,
          (t) => t.artist || '未知歌手',
          '首'
        );
        /* 「全部 ›」和右边那颗「展开全部 N 首 ⌄」是同一件事，手机上并排两个控件很挤，
         只留后者（点展开看全部，标题本身不做跳转）。 */
        const sec = section('最近播放', '', null, cg.grid);
        sec._tools.appendChild(cg.btn);
        view.appendChild(sec);
        requestAnimationFrame(() => {
          if (cg.grid.isConnected) cg.sync();
        });
      }

      if (disc) {
        view.appendChild(disc.ranks);
        view.appendChild(disc.recommends);
      }

      // 本地库空、但账号能用：首页先给在线内容，别摆一排空区块
      if (!all.length && online) view.appendChild(onlineShelf());

      if (albums.length) {
        const cg = collapsibleGrid(
          albums,
          (a) => MU.bus.emit('ui:openAlbum', a),
          (a) => a.title,
          (a) => `${a.artist} · ${a.tracks.length} 首`,
          '张'
        );
        const sec = section('专辑', '', null, cg.grid);
        sec._tools.appendChild(cg.btn);
        view.appendChild(sec);
        requestAnimationFrame(() => {
          if (cg.grid.isConnected) cg.sync();
        });
      }

      if (disc) view.appendChild(disc.hot);

      /* 手机不摆「全部歌曲」：底部第二个 tab 就是它，首页末尾再放一张十首的表格
         既占一屏又和 tab 重复。桌面保留（那边没有底部 tab）。 */
      if (all.length) {
        const sorted = L().sortedTracks().slice(0, 10);
        view.appendChild(
          section(
            '全部歌曲',
            '查看全部',
            () => MU.bus.emit('ui:navigate', 'library'),
            renderSongTable(sorted, { emptyTitle: '音乐库是空的' })
          )
        );
      }
    }
    // empty library: the hero card above already carries the call to action

    root.replaceChildren(view);
  }

  /* ---------------- library ---------------- */
  function renderLibrary(root, query) {
    const tracks = query ? L().search(query) : L().sortedTracks();
    const view = U.el('div', { class: 'view' });
    const head = U.el('div', { class: 'view__head' });
    const left = U.el('div');
    left.appendChild(U.el('div', { class: 'view__eyebrow', text: query ? '搜索结果' : '本地' }));
    left.appendChild(U.el('div', { class: 'view__title', text: query ? `“${query}”` : '全部歌曲' }));
    left.appendChild(
      U.el('div', {
        class: 'view__sub',
        text: tracks.length ? `${tracks.length} 首${query ? '匹配' : ''}` : query ? '本地无结果' : '0 首',
      })
    );
    head.appendChild(left);

    const actions = U.el('div', { class: 'view__actions' });
    const searchWrap = U.el('div', { class: 'field' });
    const input = U.el('input', { type: 'search', placeholder: '搜索歌曲、歌手、专辑', value: query || '' });
    searchWrap.appendChild(U.icon('search'));
    searchWrap.appendChild(input);
    input.addEventListener('input', U.debounce(() => MU.bus.emit('ui:search', input.value.trim()), 120));
    actions.appendChild(searchWrap);

    const playAllBtn = U.el('button', { class: 'btn btn--primary' }, [U.icon('play'), U.el('span', { text: '播放全部' })]);
    playAllBtn.addEventListener('click', () => playAll(tracks));
    actions.appendChild(playAllBtn);
    head.appendChild(actions);
    view.appendChild(head);

    // 搜索时若本地没有结果但有音源，就不要拿本地空状态占满屏幕——
    // 下方马上会出现在线结果，那个空状态只会让人以为搜索失败。
    const hasOnline = Boolean(query && MU.sources && MU.sources.available());
    if (!query && !tracks.length) {
      // 本地库为空：给一张引导卡，而不是一张只有表头的空表
      view.appendChild(
        emptyBlock(
          '本地还没有歌曲',
          '添加一个音乐文件夹，Muonify 会读取文件名、标签和内嵌封面；在线音源在首页和「在线歌单」里。',
          '添加音乐文件夹',
          () => MU.bus.emit('ui:addFolder')
        )
      );
    } else if (tracks.length || !hasOnline) {
      view.appendChild(
        renderSongTable(tracks, {
          emptyTitle: query ? '没有找到匹配的歌曲' : '本地还没有歌曲',
          emptyDesc: query ? '换个关键词试试，或检查文件名和标签。' : '添加一个音乐文件夹开始。',
        })
      );
    }

    // online source results, resolved asynchronously
    if (query && MU.sources && MU.sources.available()) {
      const holder = U.el('div');
      view.appendChild(section('在线音源', null, null, holder));
      const token = Date.now() + ':' + Math.random();
      renderLibrary._token = token;
      holder.appendChild(U.el('div', { class: 'view__sub', text: '正在搜索音源…' }));
      MU.sources
        .search(query)
        .then((list) => {
          if (renderLibrary._token !== token) return;
          holder.replaceChildren();
          if (!list.length) {
            holder.appendChild(U.el('div', { class: 'view__sub', text: '音源没有返回结果，检查脚本或换个关键词。' }));
            return;
          }
          holder.appendChild(renderOnlineList(list));
        })
        .catch(() => {
          if (renderLibrary._token !== token) return;
          holder.replaceChildren(U.el('div', { class: 'view__sub', text: '音源搜索失败' }));
        });
    }

    root.replaceChildren(view);
    syncCurrentRows();
  }

  /* 在线行的心形同步的是平台账号里的「我喜欢」。
     状态变了（点过、或者后台把已喜欢列表拉回来了）统一重画一次，监听只注册一遍。 */
  let onlineLikeBound = false;
  function bindOnlineLikes() {
    if (onlineLikeBound) return;
    onlineLikeBound = true;
    const repaint = () => {
      document.querySelectorAll('.online-row__like').forEach((el) => {
        const s = el._song;
        if (!s || !MU.sources || !MU.sources.isLiked) return;
        const liked = MU.sources.isLiked(s);
        el.replaceChildren(U.icon(liked ? 'heart-fill' : 'heart'));
        el.classList.toggle('is-liked', liked);
        el.title = liked ? '在平台账号里已喜欢，点一下取消' : '同步到平台账号的「我喜欢」';
      });
    };
    MU.bus.on('source:like', repaint);
    MU.bus.on('source:likedLoaded', repaint);
  }

  function onlineLikeNode(song) {
    const like = U.el('span', { class: 'online-row__like' });
    like._song = song;
    if (MU.sources && MU.sources.supportsLike && !MU.sources.supportsLike(song && song.sourceId)) {
      like.classList.add('is-blank');
      return like;
    }
    const liked = !!(MU.sources && MU.sources.isLiked && MU.sources.isLiked(song));
    like.appendChild(U.icon(liked ? 'heart-fill' : 'heart'));
    like.classList.toggle('is-liked', liked);
    like.title = liked ? '在平台账号里已喜欢，点一下取消' : '同步到平台账号的「我喜欢」';
    like.addEventListener('click', (e) => {
      e.stopPropagation();
      if (MU.sources && MU.sources.likeSong) MU.sources.likeSong(song);
    });
    return like;
  }

  /** 列表表头：歌曲 / 专辑 / 时长，跟数据行共用同一套网格列宽 */
  function onlineListHead() {
    const head = U.el('div', { class: 'online-list__head' });
    head.appendChild(U.el('span', { class: 'online-list__head-idx', text: '#' }));
    head.appendChild(U.el('span'));
    head.appendChild(U.el('span', { text: '歌曲' }));
    head.appendChild(U.el('span', { text: '专辑' }));
    head.appendChild(U.el('span', { class: 'online-list__head-dur', text: '时长' }));
    head.appendChild(U.el('span'));
    return head;
  }

  /* 在线列表照酷狗那样按列排：序号 · 封面 · 歌名/歌手 · 专辑 · 时长 · 心形。
     用 grid 而不是 flex：flex 下副标题多长就把专辑列推多远，几行的专辑会左右乱跳。
     分组页里不会混音源，就不必每行重复一遍「kugou」；只有混合结果（搜索）才在歌手后面缀上。 */
  function renderOnlineList(list, opts) {
    const o = opts || {};
    const single =
      typeof o.singleSource === 'boolean'
        ? o.singleSource
        : new Set(list.map((s) => s && s.sourceId).filter(Boolean)).size <= 1;
    const wrap = U.el('div', { class: 'online-list' });

    if (o.header) wrap.appendChild(onlineListHead());

    let n = 0;
    for (const s of list) {
      n += 1;
      const row = U.el('button', { class: 'online-row', 'data-song-id': String(s.id || '') });

      // 01 / 02 …：等宽数字，播放时由封面上的播放键顶掉视觉重心
      row.appendChild(U.el('span', { class: 'online-row__idx', text: String(n).padStart(2, '0') }));

      // 统一封面节点：有图淡入 / 无图占位 / 裂图回退占位；缺图的由 hydrateCovers 批量补
      const art = coverNode(s, 'online-row__art');
      art.dataset.coverId = String(s.id);
      const play = U.el('span', { class: 'online-row__play' });
      play.appendChild(U.icon('play'));
      art.appendChild(play);
      row.appendChild(art);

      const text = U.el('div', { class: 'online-row__text' });
      const titleLine = U.el('div', { class: 'online-row__title-line' });
      titleLine.appendChild(U.el('span', { class: 'online-row__title truncate', text: s.title }));
      // payType>0 表示平台侧要 VIP/付费：贴在歌名后，而不是单独占一列
      const payType = s.raw && Number(s.raw.payType);
      if (payType > 0) {
        titleLine.appendChild(U.el('span', { class: 'online-row__tag', text: 'VIP' }));
        row.dataset.paywall = '1';
      }
      text.appendChild(titleLine);
      const sub = s.artist || '未知歌手';
      text.appendChild(
        U.el('div', {
          class: 'online-row__sub truncate',
          text: !single && s.sourceId ? `${sub} · ${s.sourceName || s.sourceId}` : sub,
        })
      );
      row.appendChild(text);

      row.appendChild(U.el('span', { class: 'online-row__album truncate', text: s.album || '' }));
      row.appendChild(U.el('span', { class: 'online-row__dur', text: s.duration ? U.fmtTime(s.duration) : '' }));
      row.appendChild(
        MU.sources && MU.sources.likeSong ? onlineLikeNode(s) : U.el('span', { class: 'online-row__like is-blank' })
      );

      row.addEventListener('click', () => MU.sources.play(s, list));
      wrap.appendChild(row);
    }

    // 把各音源「已喜欢」的 id 拉回来，心形才知道哪些已经红着
    if (MU.sources && MU.sources.ensureLikedIds) {
      const ids = Array.from(new Set(list.map((s) => s && s.sourceId).filter(Boolean)));
      for (const id of ids) MU.sources.ensureLikedIds(id);
    }
    bindOnlineLikes();
    hydrateCovers(wrap, list);
    return wrap;
  }

  /* ---------------- 随机听一首并定位 ----------------
     歌单页右下角浮动按钮：按歌单总数抽一个序号（不是只在已加载的前几十首里抽），
     抽到没加载的页先加载到那页，起播这首（队列 = 当前已加载的整段歌单、从它开始绕一圈），
     列表滚到该行居中并亮 1.6 秒（用独立 locate-flash 类，不碰「正在播放」的 is-current）。 */
  function flashLocatedRow(holder, id) {
    if (!holder) return;
    const rows = holder.querySelectorAll('.online-row');
    let hit = null;
    for (const r of rows) {
      if (r.dataset.songId === String(id)) {
        hit = r;
        break;
      }
    }
    if (!hit) return;
    hit.classList.remove('locate-flash');
    void hit.offsetWidth;
    hit.classList.add('locate-flash');
    // 直接跳到那一行居中（长列表 smooth 滚动要 1 秒多，会先看到空白再停住）
    try {
      hit.scrollIntoView({ block: 'center', behavior: 'auto' });
    } catch (e) {
      try { hit.scrollIntoView(); } catch (e2) {}
    }
    clearTimeout(hit.__locateTimer);
    hit.__locateTimer = setTimeout(() => hit.classList.remove('locate-flash'), 1600);
  }

  function locateFab(opts) {
    const btn = U.el(
      'button',
      { class: 'locate-fab', type: 'button', title: '随机听一首并定位', 'aria-label': '随机听一首并定位' },
      [U.icon('shuffle')]
    );
    let last = -1;
    let busy = false;
    const refresh = () => {
      const n = Math.max(Number(opts.getTotal()) || 0, (opts.getList() || []).length);
      btn.hidden = n < 2;
    };
    refresh();
    btn.addEventListener('click', async () => {
      if (busy) return;
      const total = Math.max(Number(opts.getTotal()) || 0, (opts.getList() || []).length);
      if (total < 2) return;
      busy = true;
      btn.classList.add('is-busy');
      btn.disabled = true;
      try {
        let idx = Math.floor(Math.random() * total);
        if (total > 1 && idx === last) idx = (idx + 1) % total;
        last = idx;
        if ((opts.getList() || []).length <= idx && opts.ensureIndex) await opts.ensureIndex(idx);
        const list = opts.getList() || [];
        if (!list.length) {
          MU.island.notify('这个歌单还没读到歌曲', 'info');
          return;
        }
        const i = Math.min(idx, list.length - 1);
        const track = list[i];
        // 播放入口与列表点击一致；队列从抽中的位置开始绕一圈
        MU.sources.play(track, list.slice(i).concat(list.slice(0, i)));
        setTimeout(() => flashLocatedRow(opts.getHolder(), track.id), 80);
      } catch (err) {
        const list = opts.getList() || [];
        if (list.length) {
          const i = Math.floor(Math.random() * list.length);
          const track = list[i];
          MU.sources.play(track, list.slice(i).concat(list.slice(0, i)));
          setTimeout(() => flashLocatedRow(opts.getHolder(), track.id), 80);
        }
        MU.island.notify('那一页没读到，已在已加载的歌曲里随机', 'info');
      } finally {
        busy = false;
        btn.classList.remove('is-busy');
        btn.disabled = false;
      }
    });
    btn._refresh = refresh;
    // fixed 定位必须挂在 body 上：挂 .view 里会被页面动画的 transform 困住，
    // 变成跟着长列表跑到屏幕外（实测 top=6103）
    document.querySelectorAll('body > .locate-fab').forEach((n) => n.remove());
    document.body.appendChild(btn);
    return btn;
  }

  /* ---------------- 在线歌单（音源账号） ---------------- */

  function playlistCard(p) {
    const card = U.el('button', { class: 'pl-card', 'data-pl-id': p.id != null ? String(p.id) : '' });
    const art = U.el('div', { class: 'pl-card__art' });
    if (p.cover) {
      art.appendChild(U.el('img', { src: httpsSrc(p.cover), alt: '', loading: 'lazy' }));
    } else {
      const ph = U.el('div', { class: 'card__placeholder' });
      ph.appendChild(U.icon('playlist'));
      art.appendChild(ph);
    }
    card.appendChild(art);
    card.appendChild(U.el('div', { class: 'pl-card__name truncate', text: p.name }));
    // 名字本来就叫「我喜欢」，副标题再重复一次就变成「我喜欢我喜欢」
    card.appendChild(
      U.el('div', {
        class: 'pl-card__sub truncate',
        text: p.count ? p.count + ' 首' : p.isFav ? '账号收藏' : '',
      })
    );
    card.addEventListener('click', () => {
      MU.hero.begin(card);
      MU.bus.emit('ui:navigate', {
        view: 'onlineList',
        params: {
          sourceId: p.sourceId,
          sourceName: p.sourceName,
          // 收藏的别人歌单用 kgcoll:<gid> 读曲目；自建/我喜欢仍用 listid
          listId: p.listId || p.id,
          name: p.name,
          count: p.count,
          cover: p.cover,
        },
      });
    });
    return card;
  }

  /** 当前音源的显示名（同一时刻只有一家） */
  function activeSourceName() {
    const id = (MU.sources && MU.sources.activeId && MU.sources.activeId()) || (MU.state && MU.state.sourceActive) || '';
    if (!id) return '音源';
    return (MU.sources && MU.sources.nameOf && MU.sources.nameOf(id)) || id;
  }

  function renderSourcePlaylists(root) {
    const view = U.el('div', { class: 'view' });
    const head = U.el('div', { class: 'view__head' });
    const left = U.el('div');
    left.appendChild(U.el('div', { class: 'view__eyebrow', text: '音源账号' }));
    left.appendChild(U.el('div', { class: 'view__title', text: '我的歌单' }));
    const sub = U.el('div', { class: 'view__sub', text: '正在读取…' });
    left.appendChild(sub);
    head.appendChild(left);

    // 右上角常驻入口：登录 / 切音源都在这里，不用记 bat 的名字
    const actions = U.el('div', { class: 'view__actions' });
    const mgr = U.el('button', { class: 'btn' }, [U.icon('disc'), U.el('span', { text: activeSourceName() })]);
    mgr.title = '登录音源、切换当前音源';
    mgr.addEventListener('click', () => {
      if (MU.SourcePanel) MU.SourcePanel.open();
      else sub.textContent = '音源面板只在桌面版可用';
    });
    actions.appendChild(mgr);
    head.appendChild(actions);
    view.appendChild(head);

    const grid = U.el('div', { class: 'pl-grid' });
    view.appendChild(grid);
    root.replaceChildren(view);

    if (!MU.sources || !MU.sources.available()) {
      sub.textContent = '';
      grid.appendChild(emptyBlock('需要桌面版', '读取账号歌单只在桌面版可用。'));
      return;
    }

    MU.sources
      .playlists()
      .then((list) => {
        grid.replaceChildren();

        /* 歌单是「所有已装音源一起问」的结果：只要有一家没登录，就会带一条 error 回来。
           之前只要看到任何一条 error 就整页判定未登录，装了几家只登一家时，登了的那家
           也被一起吃掉。现在把成功项和失败项分开：有歌单就照常显示，全部失败才提示扫码。 */
        const okList = list.filter((p) => p && !p.error && p.id);
        const failed = list.filter((p) => p && p.error);
        const activeName = MU.sources.nameOf(MU.sources.activeId()) || '当前音源';

        if (!okList.length) {
          sub.textContent = '';
          const sid = MU.sources.activeId() || '';
          if (sid === 'audius') {
            grid.appendChild(emptyBlock('Audius 没有账号歌单', 'Audius 不需要登录，直接在首页听「推荐歌单」与趋势曲目。'));
            return;
          }
          grid.appendChild(
            list.length
              ? emptyBlock(
                  `${activeName} 还没登录`,
                  (failed[0] && failed[0].error) || '在音源面板里用手机扫码登录，登录态只存在这台机器上。',
                  '打开音源面板',
                  () => {
                    if (MU.SourcePanel) MU.SourcePanel.open({ onClose: () => view.isConnected && MU.bus.emit('ui:navigate', 'online') });
                    else MU.sources.openDir();
                  }
                )
              : emptyBlock('没有读到歌单', '这个账号下还没有歌单。')
          );
          return;
        }

        sub.textContent = `${activeName} · ${okList.length} 个歌单`;
        for (const p of okList) grid.appendChild(playlistCard(p));
        // 自建歌单常没封面：卡片先出占位，后台逐个要首曲封面，回来原地换图（不阻塞列表）
        const needCover = okList.filter((p) => !p.cover && p.id);
        let ci = 0;
        const nextCover = () => {
          if (ci >= needCover.length || !grid.isConnected) return;
          const p = needCover[ci++];
          MU.sources
            .playlistCover(p.sourceId, p.id)
            .then((url) => {
              if (!url || !grid.isConnected) return;
              const card = grid.querySelector('[data-pl-id="' + String(p.id).replace(/"/g, '') + '"]');
              if (!card) return;
              const art = card.querySelector('.pl-card__art');
              if (art && !art.querySelector('img')) {
                art.replaceChildren(U.el('img', { src: httpsSrc(url), alt: '', loading: 'lazy' }));
              }
            })
            .catch(() => {})
            .finally(nextCover);
        };
        nextCover();
      })
      .catch(() => {
        sub.textContent = '';
        grid.replaceChildren(emptyBlock('读取失败', '检查音源插件是否正常。'));
      });
  }

  /* ---------------- 封面 Hero 过渡 ----------------
     点歌单时把卡片封面「飞」到详情页顶部：落点由详情页自己提供，
     中间用 transform 动画（合成层，不触发重排）。 */
  const pendingHero = { rect: null, src: '' };

  function beginHero(card) {
    if (!card) return;
    const img = card.querySelector('img');
    const art = card.querySelector('.pl-card__art') || card.querySelector('.card__art') || card;
    if (!img || !img.src) return;
    pendingHero.rect = art.getBoundingClientRect();
    pendingHero.src = img.src;
  }

  function consumeHero(target) {
    const from = pendingHero.rect;
    const src = pendingHero.src;
    pendingHero.rect = null;
    pendingHero.src = '';
    if (!from || !target || !target.getBoundingClientRect) return;

    const to = target.getBoundingClientRect();
    if (!from.width || !to.width) return;

    const scale = from.width / to.width;
    const dx = from.left - to.left;
    const dy = from.top - to.top;

    const clone = U.el('img', { class: 'hero-fly', src });
    clone.style.left = to.left + 'px';
    clone.style.top = to.top + 'px';
    clone.style.width = to.width + 'px';
    clone.style.height = to.height + 'px';
    target.style.visibility = 'hidden';
    document.body.appendChild(clone);

    const anim = clone.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(${scale})` },
        { transform: 'translate(0, 0) scale(1)' },
      ],
      { duration: 340, easing: 'cubic-bezier(.22,.61,.36,1)' }
    );
    const done = () => {
      clone.remove();
      target.style.visibility = '';
    };
    anim.onfinish = done;
    anim.oncancel = done;
  }

  MU.hero = { begin: beginHero, consume: consumeHero };

  function renderSourcePlaylist(root, params) {
    const view = U.el('div', { class: 'view' });
    const head = U.el('div', { class: 'view__head' });
    const left = U.el('div', { class: 'hero' });

    // 顶部大封面：既好看，也是 Hero 过渡的落点
    const heroArt = U.el('div', { class: 'hero-art' });
    let heroImg = null;
    if (params.cover) {
      heroImg = U.el('img', { src: httpsSrc(params.cover), alt: '' });
      heroArt.appendChild(heroImg);
    } else {
      const ph = U.el('div', { class: 'card__placeholder' });
      ph.appendChild(U.icon('playlist'));
      heroArt.appendChild(ph);
    }
    left.appendChild(heroArt);

    const meta = U.el('div', { class: 'hero-meta' });
    meta.appendChild(U.el('div', { class: 'view__eyebrow', text: params.sourceName || '在线歌单' }));
    meta.appendChild(U.el('div', { class: 'view__title', text: params.name || '歌单' }));
    const sub = U.el('div', { class: 'view__sub', text: '正在读取…' });
    meta.appendChild(sub);
    left.appendChild(meta);

    const actions = U.el('div', { class: 'view__actions' });
    // 回「刚才点进来那一页」：从首页榜单进来就回首页，从在线歌单进来就回在线歌单
    actions.appendChild(backButton('online'));
    head.appendChild(left);
    head.appendChild(actions);
    view.appendChild(head);

    const holder = U.el('div');
    const more = U.el('div', { class: 'pl-more' });
    view.appendChild(holder);
    view.appendChild(more);
    root.replaceChildren(view);
    if (heroImg) MU.hero.consume(heroImg);

    let total = Number(params.count) || 0;
    let loaded = [];
    let page = 1;
    let loading = false;

    // 歌单可能上千首，一次只拉一页，滚到底再点；追加按 id 去重（接口重复页不会再叠一遍）
    async function loadPage() {
      if (loading) return;
      loading = true;
      try {
        const res = await MU.sources.playlistTracks(params.sourceId, params.listId, page);
        const list = (res && res.list) || [];
        if (res && res.total) total = res.total;
        appendUnique(loaded, list);
        holder.replaceChildren(
          loaded.length ? renderOnlineList(loaded, { singleSource: true, header: true }) : emptyBlock('这个歌单是空的', '换一个歌单试试。')
        );
        // 随机播放要在这批歌里抽，而不是上一页留下的队列
        if (loaded.length) MU.player.setPageContext(loaded, params.name || '歌单');
        sub.textContent = total ? `${loaded.length} / ${total} 首` : `${loaded.length} 首`;
        page += 1;
        more.replaceChildren();
        const hasMore = res && res.hasMore != null ? !!res.hasMore : list.length && (!total || loaded.length < total);
        if (hasMore) {
          const btn = U.el('button', { class: 'btn' }, [U.el('span', { text: '加载更多' })]);
          btn.addEventListener('click', loadPage);
          more.appendChild(btn);
        }
        if (fab && fab._refresh) fab._refresh();
      } catch (err) {
        sub.textContent = '';
        if (!loaded.length) holder.replaceChildren(emptyBlock('读不到歌单', (err && err.message) || '未知错误'));
      } finally {
        loading = false;
      }
    }

    // 右下角「随机听一首并定位」：按整张歌单总数抽，抽到未加载页先加载到那页
    const fab = locateFab({
      getTotal: () => total,
      getList: () => loaded,
      getHolder: () => holder,
      ensureIndex: async (idx) => {
        let guard = 0;
        // 抽到没加载的页就顺着往后加载；已知总数时把整张歌单翻完，播放队列才是整张歌单
        while ((loaded.length <= idx || (total && loaded.length < total)) && guard++ < 20) {
          const before = loaded.length;
          await loadPage();
          if (loaded.length === before) break;
        }
      },
    });
    loadPage();
  }

  /* ---------------- liked / recent ----------------
     「我喜欢的音乐」就是账号里那份：用户心里只有一个「我喜欢」，
     以前本地收藏和平台收藏各占一页、还互相跳转，等于把一件事拆成两件。
     现在平台列表在最上面，本地收藏（如果有）收在最后一段。 */

  function renderLiked(root) {
    renderLikedPage(root, { eyebrow: '收藏' });
  }

  function renderOnlineLiked(root) {
    renderLikedPage(root, { eyebrow: '收藏' });
  }

  function renderLikedPage(root, opts) {
    const localTracks = L().likedTracks();
    const view = U.el('div', { class: 'view' });
    const head = U.el('div', { class: 'view__head' });
    const left = U.el('div');
    left.appendChild(U.el('div', { class: 'view__eyebrow', text: (opts && opts.eyebrow) || '收藏' }));
    left.appendChild(U.el('div', { class: 'view__title', text: '我喜欢的音乐' }));
    const sub = U.el('div', { class: 'view__sub', text: '正在读取账号收藏…' });
    left.appendChild(sub);
    head.appendChild(left);

    const actions = U.el('div', { class: 'view__actions' });
    head.appendChild(actions);
    view.appendChild(head);

    const body = U.el('div');
    view.appendChild(body);
    root.replaceChildren(view);

    let token = 0;
    let fabAdded = false;

    /* 这一页能播的歌：各音源已经加载的收藏 + 本地收藏。
       登记给播放器，切到随机播放时才不会拿着上一页的队列乱抽。 */
    const ctxMap = new Map();
    const syncPageContext = () => {
      const all = [];
      for (const arr of ctxMap.values()) all.push(...arr);
      if (!all.length && localTracks.length) all.push(...localTracks);
      if (all.length) MU.player.setPageContext(all, '我喜欢');
      else MU.player.clearPageContext();
    };

    const paintLocal = () => {
      if (!localTracks.length) return;
      const sec = U.el('div', { class: 'section' });
      const h = U.el('div', { class: 'section__head' });
      h.appendChild(U.el('div', { class: 'section__title', text: '本地收藏' }));
      const more = U.el('button', { class: 'section__more' }, [U.el('span', { text: '播放' })]);
      more.addEventListener('click', () => playAll(localTracks));
      h.appendChild(more);
      sec.appendChild(h);
      sec.appendChild(
        renderSongTable(localTracks, { emptyTitle: '还没有喜欢的歌曲', emptyDesc: '在歌曲右侧点心形，就会收进这里。' })
      );
      body.appendChild(sec);
      syncPageContext();
    };

    const load = async () => {
      const mine = ++token;
      actions.replaceChildren();
      const refresh = U.el('button', { class: 'btn' }, [U.el('span', { text: '刷新' })]);
      refresh.addEventListener('click', () => load());
      actions.appendChild(refresh);

      body.replaceChildren();
      sub.textContent = '正在读取账号收藏…';

      if (!MU.sources || !MU.sources.available()) {
        sub.textContent = localTracks.length ? `本地收藏 · ${localTracks.length} 首` : '';
        paintLocal();
        if (!localTracks.length) body.appendChild(emptyBlock('还没有喜欢的歌曲', '在歌曲右侧点心形，就会收进这里。'));
        return;
      }

      let groups = [];
      let failed = null;
      try {
        groups = await MU.sources.likedSongs(null, 1);
      } catch (err) {
        failed = err;
      }
      if (mine !== token || !view.isConnected) return;

      if (failed) {
        const msg = (failed && failed.message) || '检查音源插件是否正常。';
        const needLogin = /登录|授权|token/i.test(msg);
        const activeName0 = MU.sources.nameOf(MU.sources.activeId()) || '当前音源';
        sub.textContent = localTracks.length ? `本地收藏 · ${localTracks.length} 首` : '';
        body.appendChild(
          needLogin
            ? emptyBlock(`${activeName0} 还没登录`, msg, '打开音源面板', () => {
                if (MU.SourcePanel) MU.SourcePanel.open({ onClose: () => load() });
              })
            : emptyBlock('读取账号收藏失败', msg)
        );
        paintLocal();
        return;
      }

      const ok = groups.filter((g) => g && !g.error && (g.list || []).length);
      const empty = groups.filter((g) => g && !g.error && !(g.list || []).length);
      const errored = groups.filter((g) => g && g.error);
      // 账号总数优先用音源给的 total（酷狗「我喜欢」接口分页，首页只回 100 首，total 才是 741）
      const countOf = (g) => (g && (g.total != null ? g.total : (g.list || []).length)) || 0;
      const onlineTotal = ok.reduce((n, g) => n + countOf(g), 0);
      const activeName = MU.sources.nameOf(MU.sources.activeId()) || '当前音源';

      // 只有一个当前音源：标题里直接写它是谁，不再报「N 个音源未登录」
      const bits = [];
      if (ok.length) bits.push(`${activeName} · ${onlineTotal} 首`);
      else if (errored.length) bits.push(`${activeName} · 未登录`);
      else bits.push(`${activeName} · 0 首`);
      if (localTracks.length) bits.push(`本地 ${localTracks.length} 首`);
      sub.textContent = bits.join(' · ');

      if (onlineTotal) {
        const playBtn = U.el('button', { class: 'btn btn--primary' }, [U.icon('play'), U.el('span', { text: '播放' })]);
        playBtn.addEventListener('click', () => playAll(ok.reduce((acc, g) => acc.concat(g.list || []), [])));
        actions.insertBefore(playBtn, actions.firstChild);
      }

      for (const g of groups) {
        if (!g) continue;
        const sec = U.el('div', { class: 'section' });
        const h = U.el('div', { class: 'section__head' });
        /* 音源没给 sourceName 时别把 undefined 拼进标题（未登录的分组就是这样）。
           退回注册表里的显示名，再退回一句中性的。 */
        const gName = g.sourceName || (MU.sources && MU.sources.nameOf && MU.sources.nameOf(g.sourceId)) || '当前音源';
        h.appendChild(U.el('div', { class: 'section__title', text: `${gName} · 我喜欢` }));
        if (g.total) h.appendChild(U.el('div', { class: 'section__more', text: `${g.total} 首` }));
        sec.appendChild(h);

        if (g.error) {
          sec.appendChild(U.el('div', { class: 'view__sub', text: g.error }));
          body.appendChild(sec);
          continue;
        }
        if (!(g.list || []).length) {
          sec.appendChild(U.el('div', { class: 'view__sub', text: '这个账号还没有喜欢任何歌曲。' }));
          body.appendChild(sec);
          continue;
        }

        const holder = U.el('div');
        const more = U.el('div', { class: 'pl-more' });
        sec.appendChild(holder);
        sec.appendChild(more);
        body.appendChild(sec);

        let loaded = (g.list || []).slice();
        let page = 1;
        let loadingMore = false;
        const loadNext = async () => {
          if (loadingMore || !g.hasMore) return 0;
          loadingMore = true;
          try {
            const next = await MU.sources.likedSongs(g.sourceId, page + 1);
            const seg = (next || []).find((x) => x && x.sourceId === g.sourceId);
            if (seg && seg.list && seg.list.length) {
              page += 1;
              appendUnique(loaded, seg.list);
              g.hasMore = seg.hasMore;
              if (seg.total) g.total = seg.total;
              return seg.list.length;
            }
            g.hasMore = false;
            return 0;
          } catch (e) {
            g.hasMore = false;
            return 0;
          } finally {
            loadingMore = false;
          }
        };
        let fab = null;
        const paint = () => {
          holder.replaceChildren(renderOnlineList(loaded, { singleSource: true, header: true }));
          ctxMap.set(g.sourceId, loaded);
          syncPageContext();
          more.replaceChildren();
          if (g.hasMore) {
            const btn = U.el('button', { class: 'btn' }, [U.el('span', { text: '加载更多' })]);
            btn.addEventListener('click', async () => {
              btn.disabled = true;
              await loadNext();
              paint();
            });
            more.appendChild(btn);
          }
          if (fab && fab._refresh) fab._refresh();
        };
        paint();
        // 随机听一首并定位：挂在第一个有 2 首以上的分组上（固定右下角，不随分页重绘消失）
        if (!fabAdded && Math.max(Number(g.total) || 0, loaded.length) >= 2) {
          fabAdded = true;
          fab = locateFab({
            getTotal: () => Math.max(Number(g.total) || 0, loaded.length),
            getList: () => loaded,
            getHolder: () => holder,
            ensureIndex: async () => {
              // 随机定位要拿到整张歌单当队列：把剩余页翻完再抽
              let guard = 0;
              while (g.hasMore && guard++ < 20) {
                const got = await loadNext();
                if (!got) break;
              }
              paint();
            },
          });
        }
      }

      paintLocal();

      if (!onlineTotal && !localTracks.length) {
        if (errored.length) {
          body.appendChild(
            emptyBlock(
              `${activeName} 还没登录`,
              errored[0].error || '在音源面板扫码登录后，账号收藏会出现在这里。',
              '打开音源面板',
              () => {
                if (MU.SourcePanel) MU.SourcePanel.open({ onClose: () => load() });
              }
            )
          );
        } else {
          const hint = empty.length
            ? '账号里还没有喜欢任何歌曲，点歌曲右侧的心形就会同步过去。'
            : '在音源面板扫码登录后，账号收藏会出现在这里。';
          body.appendChild(emptyBlock('还没有喜欢的歌曲', hint));
        }
      }
      syncCurrentRows();
    };

    load();
  }

  function renderRecent(root) {
    const tracks = L().recentTracks();
    const view = U.el('div', { class: 'view' });
    const head = U.el('div', { class: 'view__head' });
    const left = U.el('div');
    left.appendChild(U.el('div', { class: 'view__eyebrow', text: '时间线' }));
    left.appendChild(U.el('div', { class: 'view__title', text: '最近播放' }));
    left.appendChild(U.el('div', { class: 'view__sub', text: `${tracks.length} 首` }));
    head.appendChild(left);
    const actions = U.el('div', { class: 'view__actions' });
    if (tracks.length) {
      const b = U.el('button', { class: 'btn btn--primary' }, [U.icon('play'), U.el('span', { text: '接着播' })]);
      b.addEventListener('click', () => playAll(tracks));
      actions.appendChild(b);
    }
    head.appendChild(actions);
    view.appendChild(head);
    view.appendChild(renderSongTable(tracks, { emptyTitle: '还没有播放记录', emptyDesc: '播放过的歌曲会按时间出现在这里。' }));
    root.replaceChildren(view);
    syncCurrentRows();
  }

  /* ---------------- playlists (albums) ---------------- */
  function renderPlaylists(root) {
    const albums = L().albums();
    const artists = L().artists();
    const view = U.el('div', { class: 'view' });
    const head = U.el('div', { class: 'view__head' });
    const left = U.el('div');
    left.appendChild(U.el('div', { class: 'view__eyebrow', text: '浏览' }));
    left.appendChild(U.el('div', { class: 'view__title', text: '歌单与专辑' }));
    left.appendChild(U.el('div', { class: 'view__sub', text: `${albums.length} 张专辑 · ${artists.length} 位歌手` }));
    head.appendChild(left);
    view.appendChild(head);

    if (!albums.length) {
      view.appendChild(emptyBlock('还没有专辑', '添加音乐文件夹后，Muonify 会按专辑标签自动归类。', '添加音乐文件夹', () => MU.bus.emit('ui:addFolder')));
      root.replaceChildren(view);
      return;
    }

    view.appendChild(
      section(
        '专辑',
        null,
        null,
        cardGrid(albums, (a) => MU.bus.emit('ui:openAlbum', a), (a) => a.title, (a) => `${a.artist} · ${a.tracks.length} 首`)
      )
    );
    view.appendChild(
      section(
        '歌手',
        null,
        null,
        cardGrid(artists, (a) => playAll(a.tracks), (a) => a.name, (a) => `${a.tracks.length} 首`)
      )
    );
    root.replaceChildren(view);
  }

  /* ---------------- album detail ---------------- */
  function renderAlbum(root, album) {
    const view = U.el('div', { class: 'view' });
    const hero = U.el('div', { class: 'hero glass glass--accent' });
    const art = U.el('div', { class: 'hero__art' });
    const url = album.cover ? MU.tags.coverUrl(Object.assign({ id: 'album:' + album.id, cover: album.cover })) : '';
    if (url) {
      const img = U.el('img', { src: url, alt: '' });
      img.addEventListener('error', () => {
        if (art.isConnected) art.replaceChildren(U.el('div', { class: 'card__placeholder' }, U.icon('disc')));
      }, { once: true });
      art.appendChild(img);
    }
    else art.appendChild(U.el('div', { class: 'card__placeholder' }, U.icon('disc')));
    hero.appendChild(art);
    const info = U.el('div', { class: 'hero__info' });
    info.appendChild(U.el('div', { class: 'hero__kind', text: '专辑' }));
    info.appendChild(U.el('div', { class: 'hero__title', text: album.title }));
    info.appendChild(U.el('div', { class: 'hero__meta', text: `${album.artist} · ${album.tracks.length} 首` + (album.year ? ` · ${album.year}` : '') }));
    const actions = U.el('div', { class: 'hero__actions' });
    const playBtn = U.el('button', { class: 'btn btn--primary' }, [U.icon('play'), U.el('span', { text: '播放' })]);
    playBtn.addEventListener('click', () => playAll(album.tracks));
    actions.appendChild(playBtn);
    actions.appendChild(backButton('library'));
    info.appendChild(actions);
    hero.appendChild(info);
    view.appendChild(hero);
    view.appendChild(renderSongTable(album.tracks, { hideAlbum: true }));
    root.replaceChildren(view);
    // 播放器记一下：这一页是这张专辑，随机只在这批歌里抽
    MU.player.setPageContext(album.tracks, album.title || '专辑');
    syncCurrentRows();
  }

  /* 详情页统一的「返回来处」按钮：点了回到进入这一页之前的那一页。
     没有历史时退回 fallback（比如直接打开专辑详情，就回音乐库）。 */
  function backButton(fallbackView, label) {
    const btn = U.el('button', { class: 'btn btn--back' }, [
      U.icon('back'),
      U.el('span', { text: label || '返回' }),
    ]);
    btn.title = '返回上一页（Alt + ←）';
    btn.addEventListener('click', () => MU.nav.back(fallbackView));

    /* 手机上顶栏左侧是空的（品牌块已收起），返回键放那里比压在封面上干净：
       不占页面内容、不遮封面，位置也永远是视线最先到的地方。
       桌面不动，仍走页面内的 actions。 */
    const lead = document.getElementById('tb-lead');
    if (lead && MU.util && MU.util.isPhoneLayout && MU.util.isPhoneLayout()) {
      btn.classList.add('tb-back');
      lead.replaceChildren(btn);
      document.documentElement.classList.add('has-tb-back');
      return U.el('span', { class: 'tb-back-ph' });
    }
    return btn;
  }

  /* ---------------- party placeholder ---------------- */
  /* ---------------- 一起听 ----------------
     两种房间：
       酷狗房间 —— 房间开在酷狗，两边连同一个房间号，不需要公网 IP，
                   酷狗那边的一起听通常只给两个人。
       局域网   —— 自己起一个 WebSocket 中转，人数不限，但要同一个网络。 */

  let partyMode = '';
  let partyTouched = false;
  let lastPartyProvider = null;
  let partyUnsub = null;
  let kgDraft = '';
  let neDraft = '';

  /** 当前音源：网易云/酷狗都有官方房间；其他音源只留局域网 */
  function partyProvider() {
    return (MU.sources && MU.sources.activeId && MU.sources.activeId()) || '';
  }
  function partyNativeKind() {
    const id = partyProvider();
    // 只有这台设备真的实现了官方房间，才把它当默认 tab（手机端没有，直接落到中继）
    if (id === 'netease' && MU.neParty && MU.neParty.available()) return 'netease';
    if ((!id || id === 'kugou' || id === 'local') && MU.kgParty && MU.kgParty.available()) return 'kugou';
    return '';
  }

  function renderParty(root) {
    if (partyUnsub) {
      partyUnsub();
      partyUnsub = null;
    }

    const providerId = partyProvider();
    const nativeKind = partyNativeKind();
    // 换音源就把 tab 选择重置回该音源的默认项
    if (lastPartyProvider !== providerId) {
      partyTouched = false;
      lastPartyProvider = providerId;
    }
    const srcName = MU.sources && MU.sources.nameOf ? MU.sources.nameOf(providerId) : '';

    /* 说明文字跟着 tab 走：选中哪个房间类型，就只解释那一种 */
    function subTextFor(mode) {
      if (mode === 'netease') return '房间开在网易云，双人跨网络';
      if (mode === 'kugou') return '房间开在酷狗，双人跨网络';
      if (nativeKind) return '中继房间：两边连同一台中继，跨网络也能一起听';
      return (srcName || '这个音源') + '没有官方一起听；用中继房间，两边连同一台中继即可';
    }

    const view = U.el('div', { class: 'view' });
    const head = U.el('div', { class: 'view__head' });
    const left = U.el('div');
    left.appendChild(U.el('div', { class: 'view__title', text: '一起听' }));
    const sub = U.el('div', { class: 'view__sub' });
    left.appendChild(sub);
    head.appendChild(left);
    view.appendChild(head);

    const tabs = U.el('div', { class: 'seg party-tabs' });
    const panel = U.el('div', { class: 'party-panel' });
    const tabDefs = nativeKind === 'netease'
      ? [
          { id: 'netease', label: '一起听房间' },
          { id: 'lan', label: '中继房间' },
        ]
      : nativeKind === 'kugou'
        ? [
            { id: 'kugou', label: '一起听房间' },
            { id: 'lan', label: '中继房间' },
          ]
        : [{ id: 'lan', label: '中继房间' }];
    /* 默认 tab：有官方房间且已登录，才把官方房间排在前面；
       没登录时先落到中继房间，官方房间的 tab 留着当登录入口。 */
    if (!partyTouched) {
      const acc = nativeKind === 'netease'
        ? MU.neParty && MU.neParty.account
        : nativeKind === 'kugou'
          ? MU.kgParty && MU.kgParty.account
          : null;
      partyMode = nativeKind && acc && acc.loggedIn ? nativeKind : 'lan';
    }
    for (const def of tabDefs) {
      const btn = U.el('button', { class: 'seg__btn' + (partyMode === def.id ? ' is-active' : ''), text: def.label });
      btn.addEventListener('click', () => {
        if (partyMode === def.id) return;
        partyMode = def.id;
        partyTouched = true;
        for (const b of U.$$('.seg__btn', tabs)) b.classList.toggle('is-active', b === btn);
        paint();
      });
      tabs.appendChild(btn);
    }
    /* 只有一个房间类型时没有「切换」可言，一颗孤零零的选中胶囊反而像按钮；
       页头副标题已经把当前方式说清了。两个以上才放分段。 */
    if (tabDefs.length > 1) view.appendChild(tabs);
    view.appendChild(panel);

    function paint() {
      sub.textContent = subTextFor(partyMode);
      if (partyMode === 'netease') paintNetease(panel);
      else if (partyMode === 'kugou') paintKugou(panel);
      else paintLan(panel);
    }

    paint();
    root.replaceChildren(view);

    partyUnsub = MU.bus.on('party:changed', () => {
      if ((partyMode === 'kugou' || partyMode === 'netease') && panel.isConnected) paint();
    });
  }

  function paintLan(panel) {
    const card = U.el('div', { class: 'glass party-card' });
    card.appendChild(
      U.el('div', {
        class: 'view__sub',
        style: 'font-size:13px;line-height:1.7;max-width:520px',
        text: '房间会同步当前曲目、进度和暂停。建房后得到 5 位房间号，朋友填同一个号加入；两边要连同一台中继（电脑上运行 relay/party-relay.mjs）。',
      })
    );
    const row = U.el('div', { class: 'party-actions' });
    const c1 = U.el('button', { class: 'btn btn--primary' }, [U.icon('users'), U.el('span', { text: '创建房间' })]);
    c1.addEventListener('click', () => MU.party && MU.party.createRoom());
    const c2 = U.el('button', { class: 'btn' }, [U.icon('plus'), U.el('span', { text: '加入房间' })]);
    c2.addEventListener('click', () => MU.party && MU.party.promptJoin());
    row.appendChild(c1);
    row.appendChild(c2);
    card.appendChild(row);
    const wrap = U.el('div', { class: 'party-stack' }, [card]);
    panel.replaceChildren(wrap);
  }

  function paintNetease(panel) {
    const ne = MU.neParty;
    if (!ne || !ne.available || !ne.available()) {
      panel.replaceChildren(
        U.el('div', { class: 'glass party-card' }, [
          U.el('div', { class: 'party-hint', text: '一起听房间只能在桌面版用。' }),
        ])
      );
      return;
    }
    const snap = ne.snapshot();
    if (!snap.account || !snap.account.loggedIn) {
      if (ne.maybeRefreshAccount) ne.maybeRefreshAccount();
      const card = U.el('div', { class: 'glass party-card' });
      card.appendChild(U.el('div', { class: 'party-hint', text: '先用网易云账号登录，房间才能开在网易云那边。' }));
      const btn = U.el('button', { class: 'btn btn--primary', text: '去登录网易云' });
      btn.addEventListener('click', () => {
        if (MU.SourcePanel && MU.SourcePanel.open) MU.SourcePanel.open();
      });
      card.appendChild(U.el('div', { class: 'party-actions' }, [btn]));
      panel.replaceChildren(card);
      return;
    }
    if (!snap.active) {
      panel.replaceChildren(paintNeEntry(snap));
      return;
    }
    panel.replaceChildren(paintNeRoom(snap));
  }

  function paintNeEntry(snap) {
    const wrap = U.el('div', { class: 'party-stack' });

    const mine = U.el('div', { class: 'glass party-card' });
    const who = U.el('div', { class: 'party-who' });
    who.appendChild(U.el('span', { class: 'party-dot' }));
    who.appendChild(U.el('span', { text: `已登录 ${snap.account.nickname || '网易云账号'}` }));
    mine.appendChild(who);
    mine.appendChild(
      U.el('div', {
        class: 'party-hint',
        text: '建房后把邀请码或分享链接发给对面，TA 在下面粘贴就能进。房间由网易云托管，双人跨网络。',
      })
    );
    if (snap.error) mine.appendChild(U.el('div', { class: 'party-error', text: snap.error }));
    const row = U.el('div', { class: 'party-actions' });
    const create = U.el('button', { class: 'btn btn--primary' + (snap.busy ? ' is-busy' : '') }, [
      U.icon('users'),
      U.el('span', { text: snap.busy ? '正在建房…' : '开一个房间' }),
    ]);
    create.addEventListener('click', async () => {
      if (snap.busy) return;
      await MU.neParty.create();
    });
    row.appendChild(create);
    mine.appendChild(row);
    mine.appendChild(
      U.el('div', {
        class: 'party-note',
        text: '双方都要登录网易云；房主用网易云音源播放，房客会自动跟随。',
      })
    );
    wrap.appendChild(mine);

    const join = U.el('div', { class: 'glass party-card' });
    join.appendChild(U.el('div', { class: 'party-card__title', text: '加入别人的房间' }));
    const field = U.el('div', { class: 'field party-field' });
    field.appendChild(U.icon('plus'));
    const input = U.el('input', {
      type: 'text',
      placeholder: '粘贴网易云一起听链接，或 netease:房间:房主ID',
      value: neDraft,
    });
    input.addEventListener('input', () => {
      neDraft = input.value;
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go();
    });
    field.appendChild(input);
    join.appendChild(field);
    const go = async () => {
      const text = input.value.trim();
      if (!text) return;
      await MU.neParty.join(text);
    };
    const joinBtn = U.el('button', { class: 'btn', text: '加入' });
    joinBtn.addEventListener('click', go);
    join.appendChild(U.el('div', { class: 'party-actions' }, [joinBtn]));
    join.appendChild(
      U.el('div', {
        class: 'party-note',
        text: '链接形如 https://st.music.163.com/listen-together/share/…，也可以直接填 netease:房间ID:房主ID。',
      })
    );
    wrap.appendChild(join);

    return wrap;
  }

  function paintNeRoom(snap) {
    const wrap = U.el('div', { class: 'party-stack' });
    const card = U.el('div', { class: 'glass party-card' });
    const headRow = U.el('div', { class: 'party-card__head' });
    const titleBox = U.el('div');
    titleBox.appendChild(U.el('div', { class: 'party-card__title', text: '网易云一起听' }));
    const sub = U.el('div', {
      class: 'party-room__sub',
      style: 'word-break:break-all',
      text: `${snap.role === 'host' ? '你是房主' : '你在跟随房主'} · ${snap.invite}`,
    });
    titleBox.appendChild(sub);
    headRow.appendChild(titleBox);
    const copy = U.el('button', { class: 'btn btn--tiny', text: '复制邀请码' });
    copy.addEventListener('click', () => {
      navigator.clipboard
        .writeText(snap.invite)
        .then(() => MU.island.notify('邀请码已复制，发给对面就行', 'done'))
        .catch(() => MU.island.notify('复制失败', 'error'));
    });
    headRow.appendChild(copy);
    card.appendChild(headRow);

    const local = snap.now || (MU.player && MU.player.current);
    const command = snap.state && snap.state.playCommand;
    const playing = MU.player.playing || (command && command.playStatus === 'PLAY');
    const now = U.el('div', { class: 'party-now' });
    now.appendChild(U.el('div', { class: 'party-now__label', text: '房间里在放' }));
    now.appendChild(
      U.el('div', {
        class: 'party-now__title',
        text: (local && local.title) || (command && command.targetSongId ? '正在同步房间曲目…' : '还没开始放'),
      })
    );
    if (local && local.artist) now.appendChild(U.el('div', { class: 'party-now__artist', text: local.artist }));
    if (playing) now.appendChild(U.el('span', { class: 'party-live', text: '播放中' }));
    card.appendChild(now);

    if (snap.members && snap.members.length) {
      const people = U.el('div', { class: 'party-people' });
      for (const person of snap.members) {
        const chip = U.el('div', { class: 'party-person' + (person.host ? ' is-host' : '') });
        chip.appendChild(U.el('span', { class: 'party-person__name', text: person.nickname || person.userId }));
        if (person.host) chip.appendChild(U.el('span', { class: 'party-person__tag', text: '房主' }));
        people.appendChild(chip);
      }
      card.appendChild(people);
    } else {
      card.appendChild(U.el('div', { class: 'party-note', text: '等人进来…' }));
    }

    if (snap.error) card.appendChild(U.el('div', { class: 'party-error', text: snap.error }));

    const actions = U.el('div', { class: 'party-actions' });
    const leave = U.el('button', { class: 'btn', text: snap.role === 'host' ? '解散房间' : '离开房间' });
    leave.addEventListener('click', () => MU.neParty.leave());
    actions.appendChild(leave);
    if (snap.shareUrl) {
      const link = U.el('button', { class: 'btn btn--tiny', text: '复制分享链接' });
      link.addEventListener('click', () => {
        navigator.clipboard
          .writeText(snap.shareUrl)
          .then(() => MU.island.notify('分享链接已复制，发到网易云也能打开', 'done'))
          .catch(() => MU.island.notify('复制失败', 'error'));
      });
      actions.appendChild(link);
    }
    card.appendChild(actions);
    wrap.appendChild(card);
    return wrap;
  }

  function paintKugou(panel) {
    const kg = MU.kgParty;
    if (!kg || !kg.available || !kg.available()) {
      panel.replaceChildren(
        U.el('div', { class: 'glass party-card' }, [
          U.el('div', { class: 'party-hint', text: '一起听房间只能在桌面版用。' }),
        ])
      );
      return;
    }
    const snap = kg.snapshot();

    if (!snap.account || !snap.account.loggedIn) {
      // 刚在音源面板登录过的话，这一页要能自己发现
      if (kg.maybeRefreshAccount) kg.maybeRefreshAccount();
      const card = U.el('div', { class: 'glass party-card' });
      card.appendChild(U.el('div', { class: 'party-hint', text: '先用酷狗账号登录，房间才能开在酷狗那边。' }));
      const btn = U.el('button', { class: 'btn btn--primary', text: '去登录酷狗' });
      btn.addEventListener('click', () => {
        if (MU.SourcePanel && MU.SourcePanel.open) MU.SourcePanel.open();
      });
      card.appendChild(U.el('div', { class: 'party-actions' }, [btn]));
      panel.replaceChildren(card);
      return;
    }

    if (!snap.active) {
      panel.replaceChildren(paintKgEntry(snap));
      return;
    }
    panel.replaceChildren(paintKgRoom(snap));
  }

  function paintKgEntry(snap) {
    const wrap = U.el('div', { class: 'party-stack' });

    const mine = U.el('div', { class: 'glass party-card' });
    const who = U.el('div', { class: 'party-who' });
    who.appendChild(U.el('span', { class: 'party-dot' }));
    who.appendChild(U.el('span', { text: `已登录 ${snap.account.nickname || '酷狗账号'}` }));
    mine.appendChild(who);
    mine.appendChild(
      U.el('div', {
        class: 'party-hint',
        text: '建房后把邀请码发给对方，在下面粘贴就能加入。房间由酷狗托管，不用自己做公网穿透。',
      })
    );
    if (snap.error) mine.appendChild(U.el('div', { class: 'party-error', text: snap.error }));
    const row = U.el('div', { class: 'party-actions' });
    const create = U.el('button', { class: 'btn btn--primary' + (snap.busy ? ' is-busy' : '') }, [
      U.icon('users'),
      U.el('span', { text: snap.busy ? '正在建房…' : '开一个房间' }),
    ]);
    create.addEventListener('click', async () => {
      if (snap.busy) return;
      await MU.kgParty.create();
    });
    row.appendChild(create);
    mine.appendChild(row);
    mine.appendChild(
      U.el('div', {
        class: 'party-note',
        text: '酷狗双人房，先加入再同步，谁先开都行。',
      })
    );
    wrap.appendChild(mine);

    const join = U.el('div', { class: 'glass party-card' });
    join.appendChild(U.el('div', { class: 'party-card__title', text: '加入别人的房间' }));
    const field = U.el('div', { class: 'field party-field' });
    field.appendChild(U.icon('plus'));
    const input = U.el('input', { type: 'text', placeholder: '邀请码，或直接填房间号', value: kgDraft });
    input.addEventListener('input', () => {
      kgDraft = input.value;
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go();
    });
    field.appendChild(input);
    join.appendChild(field);
    const go = async () => {
      const text = input.value.trim();
      if (!text) return;
      await MU.kgParty.join(text);
    };
    const joinBtn = U.el('button', { class: 'btn', text: '加入' });
    joinBtn.addEventListener('click', go);
    join.appendChild(U.el('div', { class: 'party-actions' }, [joinBtn]));
    wrap.appendChild(join);

    const square = U.el('div', { class: 'glass party-card' });
    const titleRow = U.el('div', { class: 'party-card__head' });
    titleRow.appendChild(U.el('div', { class: 'party-card__title', text: '广场上的房间' }));
    const refresh = U.el('button', { class: 'btn btn--tiny', text: '刷新' });
    titleRow.appendChild(refresh);
    square.appendChild(titleRow);
    const listBox = U.el('div', { class: 'party-rooms' });
    listBox.appendChild(U.el('div', { class: 'party-note', text: '正在读取…' }));
    square.appendChild(listBox);

    const load = async () => {
      const rooms = await MU.kgParty.square(1);
      listBox.replaceChildren();
      if (!rooms.length) {
        listBox.appendChild(U.el('div', { class: 'party-note', text: '广场暂时没有房间' }));
        return;
      }
      for (const room of rooms) {
        const rowEl = U.el('div', { class: 'party-room' });
        const info = U.el('div', { class: 'party-room__info' });
        info.appendChild(U.el('div', { class: 'party-room__name', text: room.name || '未命名房间' }));
        const sub = [room.owner, room.memberCount ? `${room.memberCount} 人` : '', room.songName ? `♪ ${room.songName}` : '']
          .filter(Boolean)
          .join(' · ');
        info.appendChild(U.el('div', { class: 'party-room__sub', text: sub }));
        rowEl.appendChild(info);
        const btn = U.el('button', { class: 'btn btn--tiny', text: '加入' });
        btn.addEventListener('click', () => MU.kgParty.join(`kugou:1009:${room.roomId}`));
        rowEl.appendChild(btn);
        listBox.appendChild(rowEl);
      }
    };
    refresh.addEventListener('click', load);
    load();
    wrap.appendChild(square);

    return wrap;
  }

  function paintKgRoom(snap) {
    const wrap = U.el('div', { class: 'party-stack' });

    const card = U.el('div', { class: 'glass party-card' });
    const headRow = U.el('div', { class: 'party-card__head' });
    const titleBox = U.el('div');
    titleBox.appendChild(U.el('div', { class: 'party-card__title', text: snap.roomName || '一起听房间' }));
    titleBox.appendChild(
      U.el('div', { class: 'party-room__sub', text: `${snap.role === 'host' ? '你是房主' : '你在跟随房主'} · ${snap.invite}` })
    );
    headRow.appendChild(titleBox);
    const copy = U.el('button', { class: 'btn btn--tiny', text: '复制邀请码' });
    copy.addEventListener('click', () => {
      navigator.clipboard
        .writeText(snap.invite)
        .then(() => MU.island.notify('邀请码已复制，发给对面就行', 'done'))
        .catch(() => MU.island.notify('复制失败', 'error'));
    });
    headRow.appendChild(copy);
    card.appendChild(headRow);

    const state = snap.state;
    // 房主用非酷狗音源时，房间快照里没有曲目 —— 显示自己正在放的那首
    const local = MU.player && MU.player.current;
    const title = (state && state.title) || (snap.role === 'host' && local ? local.title : '');
    const artist = (state && state.artist) || (snap.role === 'host' && local ? local.artist : '');
    const playing = state && state.title ? state.playing : snap.role === 'host' && MU.player ? MU.player.playing : false;
    const now = U.el('div', { class: 'party-now' });
    now.appendChild(U.el('div', { class: 'party-now__label', text: '房间里在放' }));
    now.appendChild(U.el('div', { class: 'party-now__title', text: title || '还没开始放' }));
    if (artist) now.appendChild(U.el('div', { class: 'party-now__artist', text: artist }));
    if (playing) now.appendChild(U.el('span', { class: 'party-live', text: '播放中' }));
    card.appendChild(now);

    if (snap.members && snap.members.length) {
      const ownerId = String((state && state.ownerId) || '');
      const people = U.el('div', { class: 'party-people' });
      for (const person of snap.members) {
        const isHost = person.host || (ownerId && String(person.userId) === ownerId);
        const chip = U.el('div', { class: 'party-person' + (isHost ? ' is-host' : '') });
        chip.appendChild(U.el('span', { class: 'party-person__name', text: person.nickname || person.userId }));
        if (isHost) chip.appendChild(U.el('span', { class: 'party-person__tag', text: '房主' }));
        people.appendChild(chip);
      }
      card.appendChild(people);
    } else {
      card.appendChild(U.el('div', { class: 'party-note', text: '等人进来…' }));
    }

    if (snap.error) card.appendChild(U.el('div', { class: 'party-error', text: snap.error }));

    const actions = U.el('div', { class: 'party-actions' });
    const leave = U.el('button', { class: 'btn', text: snap.role === 'host' ? '解散房间' : '离开房间' });
    leave.addEventListener('click', () => MU.kgParty.leave());
    actions.appendChild(leave);
    card.appendChild(actions);
    wrap.appendChild(card);

    const chat = U.el('div', { class: 'glass party-card' });
    chat.appendChild(U.el('div', { class: 'party-card__title', text: '房间聊天' }));
    const log = U.el('div', { class: 'party-chat' });
    // ⟪mu⟫ 开头的是跨音源同步用的管道消息，不是人说的话
    const messages = (snap.messages || []).filter((m) => !String((m && m.text) || '').startsWith('⟪mu⟫'));
    if (!messages.length) log.appendChild(U.el('div', { class: 'party-note', text: '还没有人说话' }));
    for (const msg of messages.slice(-30)) {
      const line = U.el('div', { class: 'party-chat__line' });
      line.appendChild(U.el('span', { class: 'party-chat__who', text: (msg.nickname || '匿名') + '：' }));
      line.appendChild(U.el('span', { text: msg.text }));
      log.appendChild(line);
    }
    chat.appendChild(log);

    const field = U.el('div', { class: 'field party-field' });
    const input = U.el('input', { type: 'text', placeholder: '说点什么…', value: kgDraft });
    input.addEventListener('input', () => {
      kgDraft = input.value;
    });
    const send = async () => {
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      kgDraft = '';
      await MU.kgParty.send(text);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') send();
    });
    field.appendChild(input);
    chat.appendChild(field);
    const sendBtn = U.el('button', { class: 'btn btn--tiny', text: '发送' });
    sendBtn.addEventListener('click', send);
    chat.appendChild(U.el('div', { class: 'party-actions' }, [sendBtn]));
    wrap.appendChild(chat);

    return wrap;
  }

  MU.views = {
    renderHome,
    renderSearch,
    renderLibrary,
    renderLiked,
    renderRecent,
    renderPlaylists,
    renderSourcePlaylists,
    renderSourcePlaylist,
    renderOnlineLiked,
    renderAlbum,
    renderParty,
    renderSongTable,
    playAll,
    playTrackIn,
    syncCurrentRows,
    pruneTables,
    emptyBlock,
    coverNode,
  };
})();
