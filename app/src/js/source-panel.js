/* ============================================================
   source-panel.js — 音源面板（登录 / 首选音源）

   版式是 Muonify 自己的：顶部一排会伸缩的音源徽标——未选中时只剩
   一个圆，选中后展开成「圆 + 名称」的胶囊（沿用灵动岛那套伸缩语感），
   下面一张单卡承载登录 / 账号 / 安装说明，而不是左右两栏。

   平台只留五家：酷狗、网易云、QQ、汽水、Spotify。
   取流与登录协议长在插件上，宿主不内置：插件实现
   login:{start,poll,cancel,logout,status} 就能在这里扫码；
   没装的如实显示「未安装」，不画假二维码。
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;
  const api = window.muonium;

  /* 保留的五家。顺序按国内使用频次，Spotify 放最后作为国外常用的那个。 */
  const KNOWN = [
    { id: 'kugou', name: '酷狗音乐', short: '酷狗', letter: 'K', app: '酷狗APP' },
    { id: 'netease', name: '网易云音乐', short: '网易云', letter: '云', app: '网易云音乐' },
    { id: 'qq', name: 'QQ音乐', short: 'QQ音乐', letter: 'Q', app: 'QQ音乐' },
    { id: 'qishui', name: '汽水音乐', short: '汽水', letter: '汽', app: '汽水音乐' },
    { id: 'spotify', name: 'Spotify', short: 'Spotify', letter: 'S', app: 'Spotify' },
    { id: 'audius', name: 'Audius', short: 'Audius', letter: 'A', app: 'Audius' },
  ];

  const POLL_MS = 2000;
  const TICK_LIMIT = 90; // 约 3 分钟，和二维码有效期对齐

  /* 各家的图形标识：用描边的音乐语义图形，白线压在品牌色圆底上，
     和 Muonify 自己的图标集（线条 + 圆角端点）是同一套语言。
     不做商标复刻，只求一眼分得出：耳机 / 云 / 音符 / 气泡 / 声波。 */
  const S = 'fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"';
  const LOGOS = {
    kugou:
      `<svg viewBox="0 0 24 24" ${S}><path d="M4.2 14.4v-1.9a7.8 7.8 0 0 1 15.6 0v1.9"/>` +
      `<rect x="2.6" y="13.2" width="4.6" height="7.4" rx="2.3"/><rect x="16.8" y="13.2" width="4.6" height="7.4" rx="2.3"/></svg>`,
    netease:
      `<svg viewBox="0 0 24 24" ${S}><path d="M7.2 18.4h9.2a3.9 3.9 0 0 0 .5-7.77 5.9 5.9 0 0 0-11.3.1 3.4 3.4 0 0 0 1.6 7.67Z"/>` +
      `<path d="M12.3 16.2v-4.6l3.2-.7v4.3"/></svg>`,
    qq:
      `<svg viewBox="0 0 24 24" ${S}><path d="M9.4 17.6V6.4l8.8-1.8v11.2"/>` +
      `<circle cx="7.2" cy="17.7" r="2.3" fill="currentColor" stroke="none"/>` +
      `<circle cx="16" cy="15.8" r="2.3" fill="currentColor" stroke="none"/></svg>`,
    qishui:
      `<svg viewBox="0 0 24 24"><circle cx="9.2" cy="9.4" r="3.3" fill="currentColor"/>` +
      `<circle cx="15.6" cy="12.6" r="2.3" fill="currentColor" opacity=".85"/>` +
      `<circle cx="10.2" cy="16.4" r="1.7" fill="currentColor" opacity=".7"/></svg>`,
    spotify:
      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round">` +
      `<path d="M5.2 9.4c3.9-1.6 8.9-1.2 12.8 1.1" stroke-width="2.2"/>` +
      `<path d="M5.8 13c3.2-1.2 7.2-.9 10.5 1" stroke-width="1.85"/>` +
      `<path d="M6.5 16.3c2.5-.9 5.5-.6 8 .8" stroke-width="1.5"/></svg>`,
  };

  /** 有图形就用图形，未知插件退回首字母 */
  function badgeEl(id, installed, cls) {
    const b = brandOf(id, installed);
    const el = U.el('div', { class: cls });
    el.style.background = b.color;
    const svg = LOGOS[id];
    if (svg) el.innerHTML = svg;
    else el.textContent = b.letter;
    return el;
  }

  /* 单色主题：音源之间靠字形区分（耳机 / 云 / 音符 / 气泡 / 声波），
     徽标底色统一用中性深灰 --badge-bg，不读插件给的品牌色。 */
  function brandOf(id, installed) {
    const known = KNOWN.find((k) => k.id === id);
    const letter =
      (installed && installed.brand && installed.brand.letter) ||
      (known ? known.letter : String((installed && installed.name) || id).slice(0, 1));
    return { letter, color: 'var(--badge-bg)' };
  }

  function open(opts) {
    if (document.querySelector('.srcpanel-layer')) return null;
    const o = opts || {};

    const st = {
      list: [],       // 已安装插件
      selected: '',
      active: (MU.state && MU.state.sourceActive) || (MU.sources && MU.sources.activeId && MU.sources.activeId()) || '',
      status: {},     // id -> loginStatus
      qr: null,       // { id, key, data, hint, state, error }
      timer: 0,
      polling: '',
      busy: false,
      note: '',
      ticks: 0,
    };

    /* ---------------- 骨架 ---------------- */
    const layer = U.el('div', { class: 'srcpanel-layer' });
    const glow = U.el('div', { class: 'srcpanel__glow' });
    const panel = U.el('div', { class: 'srcpanel' });
    const head = U.el('div', { class: 'srcpanel__head' });
    const titleBox = U.el('div', { class: 'srcpanel__titles' });
    titleBox.appendChild(U.el('div', { class: 'srcpanel__title', text: '音源' }));
    titleBox.appendChild(U.el('div', { class: 'srcpanel__sub', text: '登录账号 · 切换音源（首页、搜索、歌单、喜欢跟着换）' }));
    const done = U.el('button', { class: 'srcpanel__done', text: '完成' });
    /* 手机上只有底部「完成」当出口，滚动到中间够不着；补一颗 ×，行为和完成一致 */
    const closeX = U.el('button', { class: 'srcpanel__x', type: 'button', title: '关闭' }, [U.icon('close')]);
    closeX.addEventListener('click', () => done.click());
    head.append(titleBox, closeX, done);

    const tabs = U.el('div', { class: 'srcpanel__tabs' });
    const card = U.el('div', { class: 'srcpanel__card' });
    const note = U.el('div', { class: 'srcpanel__note' });
    /* 滚动落在内层：面板本体不滚，::after 的轮廓光才能钉在边上 */
    const scroll = U.el('div', { class: 'srcpanel__scroll' });

    scroll.append(head, tabs, card, note);
    panel.append(scroll);
    layer.append(glow, panel);
    document.body.appendChild(layer);
    /* 面板每次打开都是新元素，让玻璃引擎扫描到它并建折射贴图 */
    requestAnimationFrame(() => {
      if (MU.glass && MU.glass.rebuild) MU.glass.rebuild();
    });

    /* 面板底光跟着当前封面主色走 —— 这是 Muonify 的取色语言，
       不给每家平台配一块死色；品牌色只出现在徽标和卡片边缘。 */
    try {
      const cur = MU.player && MU.player.current;
      const art = cur && MU.tags && MU.tags.coverUrl ? MU.tags.coverUrl(cur) : '';
      if (art) {
        glow.style.backgroundImage = `url("${art}")`;
        glow.classList.add('has-art');
      }
    } catch {}

    /* ---------------- 工具 ---------------- */
    const say = (t) => {
      st.note = t || '';
      note.textContent = st.note;
      note.classList.toggle('is-on', !!st.note);
    };
    const clearNote = () => say('');

    const stopPoll = () => {
      clearTimeout(st.timer);
      st.timer = 0;
      st.polling = '';
      st.ticks = 0;
    };

    const close = () => {
      stopPoll();
      if (st.qr && st.qr.key && api && api.sources && api.sources.loginCancel) {
        api.sources.loginCancel(st.qr.id, st.qr.key).catch(() => {});
      }
      layer.remove();
      document.removeEventListener('keydown', onKey);
      if (o.onClose) {
        try {
          o.onClose();
        } catch {}
      }
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close();
    };
    done.addEventListener('click', close);
    layer.addEventListener('click', (e) => {
      if (e.target === layer) close();
    });
    document.addEventListener('keydown', onKey);

    const installedOf = (id) => st.list.find((s) => s.id === id) || null;

    /* ---------------- 顶部音源条 ---------------- */
    function renderTabs() {
      tabs.replaceChildren();
      /* 先按五家的顺序排，再把「装了但不在这五家里」的插件接在后面 ——
         插件通道是开放的，别人装个别的源不能因为不认识就被吞掉。 */
      const ordered = KNOWN.slice();
      for (const s of st.list) {
        if (!ordered.some((k) => k.id === s.id)) {
          ordered.push({ id: s.id, name: s.name || s.id, short: s.name || s.id, letter: String(s.name || s.id).slice(0, 1), color: 'var(--badge-bg)' });
        }
      }
      for (const k of ordered) {
        const inst = installedOf(k.id);
        const b = brandOf(k.id, inst);
        const tab = U.el('button', { class: 'srctab' });
        tab.dataset.id = k.id;
        // 展开成胶囊时用品牌色做底（CSS 里的 --brand）
        tab.style.setProperty('--brand', b.color);
        tab.classList.toggle('is-active', st.selected === k.id);
        tab.classList.toggle('is-missing', !inst);

        const badge = badgeEl(k.id, inst, 'srctab__badge');
        tab.appendChild(badge);

        const nameBox = U.el('div', { class: 'srctab__name' });
        nameBox.appendChild(U.el('span', { text: k.short }));
        tab.appendChild(nameBox);

        // 已登录的点：用品牌色做，不额外引入一种颜色
        const s = inst ? st.status[k.id] : null;
        if (s && s.loggedIn) {
          const dot = U.el('i', { class: 'srctab__dot' });
          dot.style.background = b.color;
          tab.appendChild(dot);
        }
        if (st.active === k.id) tab.classList.add('is-primary');

        tab.title = !inst
          ? k.name + ' · 未安装'
          : inst.unsupported
            ? k.name + ' · ' + (inst.note || '手机端不支持')
            : s && s.loggedIn
              ? k.name + ' · ' + (s.nickname || '已登录')
              : k.name;
        tab.addEventListener('click', () => select(k.id));
        tabs.appendChild(tab);
      }
    }

    /* ---------------- 卡片 ---------------- */
    function cardHead(id, inst) {
      const k = KNOWN.find((x) => x.id === id) || { name: id };
      const b = brandOf(id, inst);
      const s = inst ? st.status[id] : null;

      const row = U.el('div', { class: 'srccard__head' });
      const badge = badgeEl(id, inst, 'srccard__badge');
      badge.style.boxShadow = `0 10px 26px -12px ${b.color}`;

      const txt = U.el('div', { class: 'srccard__titles' });
      txt.appendChild(U.el('div', { class: 'srccard__name', text: inst ? inst.name || k.name : k.name }));
      const sub = U.el('div', { class: 'srccard__sub' });
      if (!inst) sub.textContent = '未安装';
      else if (inst.unsupported) sub.textContent = inst.note || '手机端不支持';
      else if (s && s.loggedIn) sub.textContent = s.vip ? '已登录 · ' + (s.vipLabel || (s.svip ? 'SVIP' : 'VIP')) : '已登录';
      else if (inst.hasLogin) sub.textContent = '未登录';
      else sub.textContent = '无需登录';
      txt.appendChild(sub);

      row.append(badge, txt);

      if (st.active === id) {
        const pill = U.el('div', { class: 'srccard__primary', text: '当前' });
        pill.style.color = `color-mix(in srgb, ${b.color} 68%, #fff 32%)`;
        pill.style.background = `color-mix(in srgb, ${b.color} 20%, transparent)`;
        row.appendChild(pill);
      }
      return row;
    }

    /* 登录卡：二维码 / 浏览器授权 / 先填 Client ID 三种形态 */
    function loginBody(id) {
      const q = st.qr;
      if (q && q.id === id && q.needClientId) return clientIdBody(id);
      if (q && q.id === id && q.mode === 'browser') return browserBody(id);
      return qrBody(id);
    }

    function clientIdBody(id) {
      const box = U.el('div', { class: 'srccard__qrbox is-browser' });
      const frame = U.el('div', { class: 'srccard__qr is-browser' });
      frame.appendChild(badgeEl(id, installedOf(id), 'srccard__qrbadge'));
      box.appendChild(frame);

      const tip = U.el('div', { class: 'srccard__qrtip' });
      tip.appendChild(U.el('div', { class: 'srccard__lead', text: '还差一个 Client ID' }));
      tip.appendChild(
        U.el('div', {
          class: 'srccard__state',
          text: st.qr.hint || '在 developer.spotify.com 建应用后，把 Client ID 粘到这里',
        })
      );
      const input = U.el('input', {
        class: 'srccard__input',
        placeholder: 'Spotify Client ID',
        value: st.qr.clientId || '',
        spellcheck: 'false',
      });
      const btn = U.el('button', { class: 'srcbtn is-strong srccard__inlinebtn', text: '保存并授权' });
      btn.addEventListener('click', () => {
        const v = String(input.value || '').trim();
        if (!v) {
          input.focus();
          return;
        }
        startLogin(id, true, { clientId: v });
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') btn.click();
      });
      tip.appendChild(input);
      tip.appendChild(btn);
      tip.appendChild(
        U.el('div', {
          class: 'srccard__acchint',
          text: 'Redirect URI 要填 http://127.0.0.1:47478/callback；Client ID 只存在本机音源目录。',
        })
      );
      box.appendChild(tip);
      return box;
    }

    function browserBody(id) {
      const box = U.el('div', { class: 'srccard__qrbox is-browser' });
      const frame = U.el('div', { class: 'srccard__qr is-browser' });
      frame.appendChild(badgeEl(id, installedOf(id), 'srccard__qrbadge'));
      box.appendChild(frame);

      const tip = U.el('div', { class: 'srccard__qrtip' });
      tip.appendChild(
        U.el('div', { class: 'srccard__lead', text: st.qr.hint || '在浏览器完成 Spotify 授权' })
      );
      const stateLine = U.el('div', { class: 'srccard__state' });
      const q = st.qr.state;
      const map = {
        loading: '正在启动授权…',
        pending: '等待浏览器授权…',
        done: '登录成功',
        expired: '授权超时，请重新发起',
        error: st.qr.error || '授权失败',
      };
      stateLine.textContent = map[q] || map.pending;
      stateLine.classList.toggle('is-err', q === 'error' || q === 'expired');
      stateLine.classList.toggle('is-ok', q === 'done');
      tip.appendChild(stateLine);

      const open = U.el('button', { class: 'srcbtn srccard__inlinebtn', text: '在浏览器打开授权页' });
      open.addEventListener('click', () => {
        if (st.qr && st.qr.url && api && api.openExternal) api.openExternal(st.qr.url);
      });
      tip.appendChild(open);

      const edit = U.el('button', { class: 'srcbtn is-quiet srccard__inlinebtn', text: '修改 Client ID' });
      edit.addEventListener('click', () => {
        if (st.qr && st.qr.key && api && api.sources && api.sources.loginCancel) {
          api.sources.loginCancel(id, st.qr.key).catch(() => {});
        }
        st.qr = {
          id,
          state: 'need-client-id',
          mode: '',
          data: '',
          url: '',
          hint: '',
          key: '',
          error: '',
          needClientId: true,
          clientId: '',
        };
        renderCard();
      });
      tip.appendChild(edit);

      if (q === 'pending') {
        const steps = U.el('div', { class: 'srccard__steps' });
        for (const t of ['浏览器会打开 Spotify 授权页', '登录并点「同意」', '回来后自动完成登录']) {
          steps.appendChild(U.el('div', { class: 'srccard__step', text: t }));
        }
        tip.appendChild(steps);
      }
      box.appendChild(tip);
      return box;
    }

    function qrBody(id) {
      const box = U.el('div', { class: 'srccard__qrbox' });

      const frame = U.el('div', { class: 'srccard__qr' });
      if (st.qr && st.qr.id === id && st.qr.data) {
        frame.appendChild(U.el('img', { src: st.qr.data, alt: '登录二维码' }));
      } else {
        frame.appendChild(U.el('div', { class: 'srccard__qrph' }, [U.el('i', { class: 'srccard__spin' })]));
      }
      box.appendChild(frame);

      const tip = U.el('div', { class: 'srccard__qrtip' });
      const lead = U.el('div', { class: 'srccard__lead' });
      lead.textContent =
        st.qr && st.qr.hint ? st.qr.hint : st.qr && st.qr.state === 'loading' ? '正在获取二维码…' : '用手机 APP 扫码';
      tip.appendChild(lead);

      const stateLine = U.el('div', { class: 'srccard__state' });
      const q = st.qr ? st.qr.state : 'loading';
      const map = {
        loading: '正在向音源要二维码…',
        pending: '等待扫码…',
        scanned: '已扫码，请在手机上点「确认登录」',
        expired: '二维码已过期，点「换一张二维码」',
        done: '登录成功',
        error: (st.qr && st.qr.error) || '获取二维码失败',
      };
      stateLine.textContent = map[q] || map.pending;
      stateLine.classList.toggle('is-err', q === 'error' || q === 'expired');
      stateLine.classList.toggle('is-ok', q === 'done');
      tip.appendChild(stateLine);

      if (q === 'pending') {
        const steps = U.el('div', { class: 'srccard__steps' });
        for (const t of ['手机打开该 APP 的「扫一扫」', '确认后本机自动接上', '登录态只留在本机']) {
          steps.appendChild(U.el('div', { class: 'srccard__step', text: t }));
        }
        tip.appendChild(steps);
      }
      box.appendChild(tip);
      return box;
    }

    /** 已登录账号头像：有图用图，加载失败/无图用昵称首字 */
    function accAvatar(s) {
      const av = U.el('div', { class: 'srccard__accav' });
      const name = String((s && s.nickname) || '').trim();
      const initial = name ? Array.from(name)[0].toUpperCase() : '';
      const fallback = () => {
        av.replaceChildren();
        if (initial) av.appendChild(U.el('span', { class: 'srccard__accav-ch', text: initial }));
        else av.appendChild(U.icon('user'));
      };
      const src = (s && s.avatar) || '';
      if (!src) {
        fallback();
        return av;
      }
      const img = U.el('img', { src, alt: '', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', fallback, { once: true });
      av.appendChild(img);
      return av;
    }

    function accBody(id) {
      const s = st.status[id] || {};
      const box = U.el('div', { class: 'srccard__acc' });
      const head = U.el('div', { class: 'srccard__acchead' });
      head.appendChild(accAvatar(s));
      const meta = U.el('div', { class: 'srccard__accmeta' });
      const line = U.el('div', { class: 'srccard__accline' });
      line.appendChild(U.el('span', { class: 'srccard__accname', text: s.nickname || '已登录' }));
      if (s.vip || s.isVip) {
        const vlabel = s.vipLabel || (s.svip ? 'SVIP' : 'VIP');
        const vend = String(s.vipExpire || '').slice(0, 10);
        line.appendChild(U.el('span', { class: 'srccard__vip', text: vend ? `${vlabel} · 至 ${vend}` : vlabel }));
      }
      meta.appendChild(line);
      if (s.userId) meta.appendChild(U.el('div', { class: 'srccard__accid', text: 'ID ' + s.userId }));
      head.appendChild(meta);
      box.appendChild(head);
      box.appendChild(
        U.el('div', {
          class: 'srccard__acchint',
          text: '登录态只存在本机音源目录，Muonify 不留副本，也不上传。',
        })
      );
      return box;
    }

    function howBody(id, inst) {
      const k = KNOWN.find((x) => x.id === id);
      // 五家之外的插件也要能正确叫出名字，不能拿 id 顶
      const label = (inst && inst.name) || (k && k.name) || id;
      const box = U.el('div', { class: 'srccard__how' });
      box.appendChild(U.el('div', { class: 'srccard__howlead', text: `Muonify 不内置${label}的取流代码` }));
      const ol = U.el('ol', { class: 'srccard__ol' });
      for (const t of [
        '点下面「打开音源目录」',
        '把该平台的音源脚本（.js / .native.cjs）放进去',
        '关掉面板再打开，它就会出现在上面那排',
      ]) {
        ol.appendChild(U.el('li', { text: t }));
      }
      box.appendChild(ol);
      box.appendChild(
        U.el('div', {
          class: 'srccard__howfoot',
          text: '官方接口不开放，社区方案依赖逆向。取流脚本和依赖由你自己提供，不随安装包分发。',
        })
      );
      return box;
    }

    function renderCard() {
      card.replaceChildren();
      const id = st.selected;
      const inst = installedOf(id);
      const b = brandOf(id, inst);
      card.style.setProperty('--brand', b.color);
      card.classList.toggle('is-missing', !inst);
      card.classList.toggle('is-logged', !!(inst && st.status[id] && st.status[id].loggedIn));

      const head = cardHead(id, inst);
      card.appendChild(head);
      // Spotify 播放能力还没做：把预期写在卡片上，别让人以为登录后就能在这里出声
      if (id === 'spotify') {
        card.appendChild(
          U.el('div', {
            class: 'srccard__acchint',
            style: 'margin:10px 0 0',
            text: 'Spotify 目前支持登录、歌单和喜欢，播放还没做。',
          })
        );
      }

      const body = U.el('div', { class: 'srccard__body' });
      const s = inst ? st.status[id] || {} : null;
      if (!inst) body.appendChild(howBody(id, null));
      else if (s.loggedIn) body.appendChild(accBody(id));
      else if (inst.hasLogin) body.appendChild(loginBody(id));
      else {
        // 已经装了、只是不需要登录：别再给它看安装步骤
        const box = U.el('div', { class: 'srccard__how' });
        box.appendChild(U.el('div', { class: 'srccard__howlead', text: '这个音源不需要登录' }));
        box.appendChild(U.el('div', { text: '装好就能搜，取流和歌词都由插件自己处理，这里只负责切换。' }));
        body.appendChild(box);
      }
      card.appendChild(body);

      /* 底部动作 */
      const foot = U.el('div', { class: 'srccard__foot' });

      // 次要动作靠左，主操作靠右：别把「打开音源目录」这种辅助项排到主按钮后面
      const openDir = U.el('button', { class: 'srcbtn is-quiet', text: '打开音源目录' });
      openDir.addEventListener('click', async () => {
        if (!api || !api.sources) return;
        try {
          await api.sources.openDir();
          say('把脚本放进去后，关掉面板再打开');
        } catch {}
      });
      foot.appendChild(openDir);

      if (inst && inst.hasLogin && !s.loggedIn) {
        const needClientId = !!(st.qr && st.qr.id === id && st.qr.needClientId);
        if (!needClientId) {
          let text = st.qr && st.qr.state === 'expired' ? '重新获取二维码' : '换一张二维码';
          if (st.qr && st.qr.id === id && st.qr.mode === 'browser') {
            text = st.qr.state === 'expired' ? '重新发起授权' : '重新打开授权页';
          }
          const again = U.el('button', { class: 'srcbtn', text });
          again.addEventListener('click', () => startLogin(id, true));
          foot.appendChild(again);
        }
      }

      if (inst && s.loggedIn) {
        const out = U.el('button', { class: 'srcbtn is-quiet', text: '退出登录' });
        out.addEventListener('click', async () => {
          if (out.dataset.armed !== '1') {
            out.dataset.armed = '1';
            out.textContent = '再点一次确认';
            setTimeout(() => {
              if (out.dataset.armed !== '1') return;
              out.dataset.armed = '0';
              out.textContent = '退出登录';
            }, 3000);
            return;
          }
          out.disabled = true;
          const r = await api.sources.logout(id).catch(() => null);
          if (r && r.ok) {
            st.status[id] = { loggedIn: false };
            st.qr = null;
            // 账号换了，缓存里那份「已喜欢」就不能再当真
            if (MU.sources && MU.sources.invalidateLiked) MU.sources.invalidateLiked(id);
            if (MU.bus) MU.bus.emit('source:active', { sourceId: st.active, changed: false });
            renderTabs();
            renderCard();
            say('已退出登录，本机的登录文件已删除');
          } else {
            out.disabled = false;
            say((r && r.error) || '退出失败');
          }
        });
        foot.appendChild(out);
      }

      if (inst) {
        const isPrimary = st.active === id;
        const primary = U.el('button', {
          class: 'srcbtn is-strong' + (isPrimary ? ' is-on' : ''),
          text: isPrimary ? '当前音源' : '切换到这家',
        });
        primary.disabled = isPrimary;
        primary.addEventListener('click', () => {
          switchTo(id);
          renderTabs();
          renderCard();
        });
        foot.appendChild(primary);
      }
      card.appendChild(foot);
    }

    /* ---------------- 行为 ---------------- */
    /** 切当前音源：首页、搜索、在线歌单、「我喜欢」、侧栏账号都只显示这一家 */
    function switchTo(id) {
      st.active = id || '';
      if (MU.sources && MU.sources.setActive) MU.sources.setActive(st.active);
      else {
        MU.state.sourceActive = st.active;
        if (MU.store && MU.store.save) MU.store.save();
      }
      say(`当前音源：${(installedOf(id) || {}).name || id}`);
    }

    function select(id) {
      if (st.selected === id) {
        // 再点一次＝重新拉码，过期时不用去找按钮
        const inst = installedOf(id);
        if (inst && inst.hasLogin && !(st.status[id] && st.status[id].loggedIn)) startLogin(id, true);
        return;
      }
      stopPoll();
      clearNote();
      st.selected = id;
      st.qr = null;
      // 已经登录过的音源，点它的标签就直接切过去——切音源不该要三步
      if (st.status[id] && st.status[id].loggedIn && st.active !== id) switchTo(id);
      renderTabs();
      renderCard();
      const inst = installedOf(id);
      if (inst && inst.hasLogin && !(st.status[id] && st.status[id].loggedIn)) startLogin(id, false);
    }

    async function startLogin(id, force, opts) {
      if (!api || !api.sources || !api.sources.loginStart) {
        say('桌面版才有扫码登录');
        return;
      }
      if (st.busy && !force) return;
      st.busy = true;
      stopPoll();
      st.qr = {
        id,
        state: 'loading',
        mode: '',
        data: '',
        url: '',
        hint: '',
        key: '',
        error: '',
        needClientId: false,
        clientId: (opts && opts.clientId) || '',
      };
      if (st.selected === id) renderCard();

      const r = await api.sources.loginStart(id, opts).catch(() => null);
      st.busy = false;
      if (!r || !r.ok) {
        st.qr.state = 'error';
        st.qr.error = (r && r.error) || '获取二维码失败';
        if (st.selected === id) renderCard();
        return;
      }
      if (r.needClientId) {
        st.qr = {
          id,
          state: 'need-client-id',
          mode: '',
          data: '',
          url: '',
          hint: r.hint || '',
          key: '',
          error: '',
          needClientId: true,
          clientId: (opts && opts.clientId) || '',
        };
        if (st.selected === id) renderCard();
        return;
      }
      if (r.mode === 'browser') {
        st.qr = {
          id,
          state: r.url ? 'pending' : 'error',
          mode: 'browser',
          data: '',
          url: r.url || '',
          hint: r.hint || '',
          key: r.key || '',
          error: r.url ? '' : '没有拿到授权链接',
        };
        if (st.selected === id) renderCard();
        if (r.url && api.openExternal) api.openExternal(r.url).catch(() => {});
        if (st.qr.key && st.qr.state === 'pending') poll(id, r.key);
        return;
      }
      st.qr = {
        id,
        state: r.qr ? 'pending' : 'error',
        mode: '',
        data: r.qr || '',
        url: '',
        hint: r.hint || '',
        key: r.key || '',
        error: r.qr ? '' : '这个音源没有返回二维码',
        needClientId: false,
        clientId: '',
      };
      if (st.selected === id) renderCard();
      if (st.qr.key && st.qr.state === 'pending') poll(id, r.key);
    }

    function poll(id, key) {
      stopPoll();
      st.polling = id;
      const tick = async () => {
        if (st.polling !== id || st.selected !== id) return;
        st.ticks += POLL_MS / 1000;
        if (st.ticks > TICK_LIMIT) {
          stopPoll();
          st.qr.state = 'expired';
          if (st.selected === id) renderCard();
          return;
        }
        // 只更新状态行，避免整卡重绘导致二维码闪一下
        const line = card.querySelector('.srccard__state');
        if (line && st.qr && st.qr.state === 'pending') {
          line.textContent = (st.qr.mode === 'browser' ? '等待浏览器授权… ' : '等待扫码… ') + st.ticks + 's';
        }

        const r = await api.sources.loginPoll(id, key).catch(() => null);
        if (st.polling !== id) return;
        if (!r) {
          st.timer = setTimeout(tick, POLL_MS * 2);
          return;
        }
        if (!r.ok) {
          st.qr.state = 'error';
          st.qr.error = r.error || '轮询失败';
          if (st.selected === id) renderCard();
          stopPoll();
          return;
        }
        if (r.state === 'done') {
          stopPoll();
          st.qr.state = 'done';
          st.status[id] = Object.assign({ loggedIn: true }, r.account || {});
          if (MU.sources && MU.sources.invalidateLiked) MU.sources.invalidateLiked(id);
          /* 刚扫码登录的这家直接成为当前音源：否则界面上还是上一家的账号和收藏，
             用户会以为「登录了但没生效」。 */
          st.active = id;
          if (MU.sources && MU.sources.adopt) MU.sources.adopt(id);
          renderTabs();
          renderCard();
          say('登录成功' + (r.account && r.account.nickname ? '：' + r.account.nickname : '') + ' · 已切换为当前音源');
          return;
        }
        if (r.state === 'expired' || r.state === 'error') {
          stopPoll();
          st.qr.state = r.state;
          st.qr.error = r.error || '';
          if (st.selected === id) renderCard();
          return;
        }
        if (r.state === 'scanned' && st.qr.state !== 'scanned') {
          st.qr.state = 'scanned';
          if (st.selected === id) renderCard();
        }
        st.timer = setTimeout(tick, POLL_MS);
      };
      st.timer = setTimeout(tick, POLL_MS);
    }

    /* ---------------- 启动 ---------------- */
    async function init() {
      // 每次打开都重新读一遍：刚导入或删掉音源时，不能拿启动时的缓存糊弄
      try {
        if (MU.sources && MU.sources.init) await MU.sources.init(true);
      } catch {}
      st.list = ((MU.sources && MU.sources.state && MU.sources.state.list) || []).slice();
      // 默认落在首选音源上；没有首选就取第一个已安装的，都没有就第一家
      st.selected =
        (st.active && st.list.some((s) => s.id === st.active) && st.active) ||
        (st.list.length ? st.list[0].id : KNOWN[0].id);
      renderTabs();
      renderCard();

      await Promise.all(
        st.list.map(async (s) => {
          const r = await api.sources.loginStatus(s.id).catch(() => null);
          if (r) st.status[s.id] = r;
        })
      );
      renderTabs();
      renderCard();

      const inst = installedOf(st.selected);
      if (inst && inst.hasLogin && !(st.status[inst.id] && st.status[inst.id].loggedIn)) {
        startLogin(inst.id, false);
      }
    }

    init();
    return { close };
  }

  MU.SourcePanel = { open };
})();
