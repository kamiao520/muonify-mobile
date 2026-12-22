/* ============================================================
   bg-lib.js — 背景库面板（设置面板与歌词页共用）
   导入式：只收录浏览器能直接播的图片 / 视频，复制一份进库里，
   原文件移动或删除都不影响。scene.pkg 这类私有场景包在导入视图里
   如实标成导不了，并写明在壁纸引擎里录一段的路子。
   ============================================================ */
(function () {
  'use strict';

  const MU = window.MU;
  const U = MU.util;
  const api = window.muonium;
  // 第十一轮：安卓没有壁纸引擎目录，改为「从相册导入」，复制进应用私有目录
  const isAndroid = document.documentElement.dataset.shell === 'android';

  function fmtBytes(n) {
    const v = Number(n) || 0;
    if (!v) return '';
    const mb = v / 1048576;
    if (mb >= 1024) return (mb / 1024).toFixed(1) + ' GB';
    if (mb >= 1) return mb.toFixed(0) + ' MB';
    return Math.max(1, Math.round(v / 1024)) + ' KB';
  }

  function thumbOf(item, weMode) {
    const box = U.el('div', { class: 'bgcard__thumb' });
    const src = weMode ? null : item.thumb || (item.type === 'image' ? item.file : null);
    if (src) {
      box.appendChild(U.el('img', { src: api.mediaUrl(src), alt: '', loading: 'lazy' }));
    } else if (weMode && item.preview) {
      box.appendChild(U.el('img', { src: api.mediaUrl(item.preview), alt: '', loading: 'lazy' }));
    } else if (!weMode && item.type === 'video') {
      const v = U.el('video', { class: 'bgcard__vid' });
      v.muted = true;
      v.preload = 'metadata';
      v.playsInline = true;
      v.src = api.videoUrl(item.file);
      box.appendChild(v);
    } else {
      box.appendChild(U.el('div', { class: 'bgcard__ph' }));
    }
    return box;
  }

  /**
   * 把背景库挂到 host 上
   * @param {HTMLElement} host
   * @param {{ onPick?:Function, current?:Function, compact?:boolean, onChanged?:Function }} opts
   */
  function mount(host, opts) {
    if (!host) return null;
    const o = opts || {};
    const st = { items: [], we: null, view: 'lib', note: '', busy: false, pendingDel: '', delTimer: 0 };

    const bar = U.el('div', { class: 'bglib__bar' });
    const grid = U.el('div', { class: 'bglib__grid' });
    const note = U.el('div', { class: 'bglib__note' });
    host.replaceChildren();
    host.appendChild(bar);
    host.appendChild(grid);
    host.appendChild(note);

    const say = (t) => {
      st.note = t || '';
      note.textContent = st.note;
      note.classList.toggle('is-on', !!st.note);
    };

    function btn(text, act, cls) {
      const b = U.el('button', { class: 'bglib__act' + (cls ? ' ' + cls : ''), text });
      b.dataset.act = act;
      b.addEventListener('click', () => run(act));
      return b;
    }

    async function load() {
      if (!api || !api.bgLibrary) {
        say('这个版本还不支持背景库');
        return;
      }
      const r = await api.bgLibrary().catch(() => null);
      st.items = (r && r.items) || [];
      st.view = 'lib';
      render();
    }

    async function loadWe() {
      say('正在读壁纸引擎的库…');
      st.busy = true;
      const r = await (api.bgWeLibrary ? api.bgWeLibrary().catch(() => null) : null);
      st.busy = false;
      if (!r || !r.ok) {
        say(r && r.reason === 'no-we' ? '没找到 Wallpaper Engine 的工坊目录' : '读不了壁纸引擎的库');
        st.view = 'lib';
        render();
        return;
      }
      st.we = r.items || [];
      st.view = 'we';
      say('');
      render();
    }

    async function doImportWe(id) {
      say('正在导入…');
      const r = await api.bgImportWe([id]).catch(() => null);
      if (!r || !r.ok) {
        say('导入失败');
        return;
      }
      if (r.skipped && r.skipped.length) {
        say(r.skipped[0].why || '这张导不了');
      }
      if (r.added && r.added.length) {
        const row = r.added[0];
        if (o.onPick) o.onPick({ mode: 'lib', id: row.id, name: row.name, path: row.file });
        if (o.onChanged) o.onChanged();
        await load();
        say(`已导入「${row.name}」`);
      } else {
        await load();
        if (!st.note) say('已经导入过了');
      }
    }

    async function doImportFiles() {
      if (st.busy) return;
      if (!api || !api.bgImportFiles) {
        say('这个版本还不支持导入背景');
        return;
      }
      st.busy = true;
      say(isAndroid ? '正在从相册导入…' : '正在导入…');
      const r = await api.bgImportFiles().catch(() => null);
      st.busy = false;
      if (!r || !r.ok || r.canceled) {
        if (!st.note || st.note.indexOf('正在') === 0) say('');
        return;
      }
      if (r.added && r.added.length) {
        const row = r.added[r.added.length - 1];
        if (o.onPick) o.onPick({ mode: 'lib', id: row.id, name: row.name, path: row.file });
        if (o.onChanged) o.onChanged();
        await load();
        const notes = [`已导入 ${r.added.length} 个文件`];
        if (r.warn && r.warn.length) notes.push(r.warn[0] + '，偏大建议换小一点的');
        if (r.skipped && r.skipped.length) notes.push('跳过 ' + r.skipped.length + ' 个：' + (r.skipped[0].why || '导不了'));
        say(notes.join('；'));
      } else if (r.skipped && r.skipped.length) {
        await load();
        say(r.skipped[0].why || '导不了');
      } else {
        await load();
      }
    }

    async function doRemove(id) {
      const r = await api.bgRemove(id).catch(() => null);
      if (r && r.ok) {
        const cur = o.current ? o.current() : null;
        if (o.onChanged) o.onChanged();
        await load();
        if (cur && cur.mode === 'lib' && cur.id === id && o.onPick) o.onPick({ mode: 'cover', path: null });
        say('已从库里删掉（原文件没动）');
      }
    }

    function run(act) {
      if (act === 'we') return loadWe();
      if (act === 'back') {
        st.view = 'lib';
        say('');
        return render();
      }
      if (act === 'files') return doImportFiles();
      if (act === 'reveal') return api.bgReveal && api.bgReveal('').catch(() => {});
      return undefined;
    }

    function card(item, weMode) {
      const ok = !weMode || !!item.kind;
      const cur = o.current ? o.current() : null;
      const active = !weMode && cur && cur.mode === 'lib' && cur.id === item.id;
      const el = U.el('button', {
        class: 'bgcard' + (ok ? '' : ' is-off') + (active ? ' is-active' : ''),
        type: 'button',
      });
      el.appendChild(thumbOf(item, weMode));
      const meta = U.el('div', { class: 'bgcard__meta' });
      meta.appendChild(U.el('span', { class: 'bgcard__name', text: item.title || item.name || '' }));
      const bits = [];
      if (weMode) {
        if (item.kind) bits.push(item.kind === 'video' ? '视频壁纸' : '图片壁纸');
        if (item.size) bits.push(fmtBytes(item.size));
      } else {
        bits.push(item.type === 'video' ? '视频' : '图片');
        if (item.bytes) bits.push(fmtBytes(item.bytes));
      }
      if (bits.length) meta.appendChild(U.el('small', { text: bits.join(' · ' ) }));
      el.appendChild(meta);

      if (!ok) {
        el.title = item.why || '导不了';
        el.appendChild(U.el('span', { class: 'bgcard__badge', text: '导不了' }));
        return el;
      }

      if (weMode) {
        el.addEventListener('click', () => {
          if (st.busy) return;
          st.busy = true;
          doImportWe(item.id).finally(() => {
            st.busy = false;
          });
        });
        return el;
      }

      el.addEventListener('click', () => {
        if (st.pendingDel) st.pendingDel = '';
        if (o.onPick) o.onPick({ mode: 'lib', id: item.id, name: item.name, path: item.file });
        render();
      });
      const del = U.el('span', { class: 'bgcard__del', text: '×', title: '从库里删掉' });
      del.dataset.id = item.id;
      if (st.pendingDel === item.id) {
        del.classList.add('is-armed');
        del.textContent = '删?';
      }
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        if (st.pendingDel !== item.id) {
          st.pendingDel = item.id;
          clearTimeout(st.delTimer);
          st.delTimer = setTimeout(() => {
            st.pendingDel = '';
            render();
          }, 2600);
          render();
          return;
        }
        clearTimeout(st.delTimer);
        st.pendingDel = '';
        doRemove(item.id);
      });
      el.appendChild(del);
      return el;
    }

    function render() {
      bar.replaceChildren();
      grid.replaceChildren();
      if (st.view === 'we') {
        bar.appendChild(U.el('button', { class: 'bglib__act is-ghost', text: '‹ 返回背景库' })).addEventListener('click', () => run('back'));
        bar.appendChild(U.el('span', { class: 'bglib__count', text: st.we ? st.we.length + ' 个工坊壁纸' : '' }));
        const list = st.we || [];
        const okList = list.filter((i) => i.kind);
        const offList = list.filter((i) => !i.kind);
        for (const it of okList) grid.appendChild(card(it, true));
        if (offList.length) {
          const sp = U.el('div', { class: 'bglib__split' });
          sp.appendChild(U.el('strong', { text: `另外 ${offList.length} 个导不了` }));
          sp.appendChild(
            U.el('span', { text: '场景壁纸（scene.pkg）只有壁纸引擎自己能画；可以在壁纸引擎里录成 mp4 再导进来' })
          );
          grid.appendChild(sp);
          for (const it of offList) grid.appendChild(card(it, true));
        }
        grid.classList.add('is-we');
        return;
      }
      grid.classList.remove('is-we');
      if (isAndroid) {
        bar.appendChild(btn('从相册导入', 'files', 'is-primary'));
      } else {
        bar.appendChild(btn('从壁纸引擎导入', 'we', 'is-primary'));
        bar.appendChild(btn('导入文件', 'files'));
        bar.appendChild(btn('打开文件夹', 'reveal', 'is-ghost'));
      }
      if (st.items.length) bar.appendChild(U.el('span', { class: 'bglib__count', text: st.items.length + ' 个背景' }));
      if (!st.items.length) {
        grid.appendChild(
          U.el('div', {
            class: 'bglib__empty',
            text: isAndroid
              ? '库里还没有背景。点「从相册导入」选图片或视频，导入后归 Muonify 管。'
              : '库里还没有背景。可以从壁纸引擎的视频壁纸导入，或直接选本机的图片 / 视频。',
          })
        );
        return;
      }
      for (const it of st.items) grid.appendChild(card(it, false));
    }

    render();
    load();
    return { reload: load };
  }

  /** 弹层形态：设置面板和歌词页右上角菜单共用一个入口，省得两处两套体验 */
  function open(opts) {
    const o = opts || {};
    if (document.querySelector('.bglib-layer')) return null;
    const layer = U.el('div', { class: 'bglib-layer' });
    const panel = U.el('div', { class: 'bglib-panel' });
    const head = U.el('div', { class: 'bglib-panel__head' });
    head.appendChild(U.el('div', { class: 'modal__title', text: '背景库' }));
    head.appendChild(U.el('small', { text: '导入后复制一份进 Muonify，删掉原文件也不影响' }));
    const done = U.el('button', { class: 'bglib-panel__done', text: '完成' });
    head.appendChild(done);
    const body = U.el('div', { class: 'bglib-panel__body' });
    panel.append(head, body);
    layer.appendChild(panel);
    document.body.appendChild(layer);

    const close = () => {
      layer.remove();
      document.removeEventListener('keydown', onKey);
      if (o.onClose) o.onClose();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close();
    };
    done.addEventListener('click', close);
    layer.addEventListener('click', (e) => {
      if (e.target === layer) close();
    });
    document.addEventListener('keydown', onKey);
    mount(body, o);
    return { close };
  }

  MU.BgLibUI = { mount, open };
})();
