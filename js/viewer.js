// Foto-Betrachter im Vollbild (aus dem Tourenbuch übernommen): wischen, zoomen (zwei Finger, Doppeltipp, Mausrad – zoom.js),
// Original herunterladen, teilen. Die Bilder kommen in guter Qualität (2048 px) von OneDrive.

import { icon } from './icons.js';
import { isImageName, isLiked, isVideoName } from './media.js';
import { askConfirm, esc, showToast } from './ui.js';
import { attachZoom } from './zoom.js';

/** Videos über dieser Grösse werden nicht geteilt (müssten ganz in den Speicher geladen werden). */
const VIDEO_SHARE_MAX = 200 * 1024 * 1024;

/** Original statt Vorschau nur bis zu dieser Grösse laden (Handy-Daten). */
const ORIGINAL_MAX = 40 * 1024 * 1024;

/** Kann der Browser das Original selbst anzeigen? (HEIC/TIFF meist nicht – dort bleibt die Vorschau) */
function showsOriginal(p) {
  return /\.(jpe?g|png|webp|gif|bmp)$/i.test(p.fileName);
}

/** Bild im Hintergrund laden; true, wenn es geklappt hat (höchstens 60 s warten). */
function preload(url) {
  return new Promise((resolve) => {
    const im = new Image();
    const timer = setTimeout(() => done(false), 60000);
    function done(ok) {
      clearTimeout(timer);
      im.onload = im.onerror = null;
      resolve(ok);
    }
    im.onload = () => done(im.naturalWidth > 0);
    im.onerror = () => done(false);
    im.src = url;
  });
}

function videoType(name) {
  const ext = name.split('.').pop().toLowerCase();
  return { mov: 'video/quicktime', webm: 'video/webm', '3gp': 'video/3gpp', mkv: 'video/x-matroska', avi: 'video/x-msvideo' }[ext] ?? 'video/mp4';
}

/**
 * photos: [{ id, fileName, oneDriveItemId }], start: Index
 * drive: OneDrive-Zugriff; thumbs: Map itemId -> { thumb, large } (schon geladene Vorschaubilder)
 * onRemove(photo): optional, "Aus Event entfernen" (nur ausblenden)
 * onRestore(photo): optional, ausgeblendetes Foto wieder einblenden
 * onLike(photo, liked): optional, Herz "gefällt mir" (für das Fotobuch)
 * onTags(photo, tags): optional, Stichworte des Fotos speichern (z. B. «Dino»); suggestTags() → schon benutzte
 */
export function openViewer({ photos, start, drive, thumbs, onRemove, onRestore, onLike, onTags, suggestTags = () => [] }) {
  let index = start;
  let tagsOpen = false;
  const bigUrls = new Map();

  const el = document.createElement('div');
  el.className = 'viewer';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Foto');
  document.body.appendChild(el);
  document.body.style.overflow = 'hidden';
  const canShare = !!navigator.canShare;

  function draw() {
    const p = photos[index];
    const video = isVideoName(p.fileName);
    // Dokument (PDF o. ä.): gezeigt wird die Vorschau (erste Seite), geteilt würde nur das Bild – darum dort nicht teilen
    const doc = !video && !isImageName(p.fileName);
    const known = thumbs.get(p.oneDriveItemId);
    el.classList.toggle('has-video', video);
    el.innerHTML = `
      <div class="viewer-bar">
        <button class="iconbtn" data-v="close" aria-label="Schliessen">${icon('close')}</button>
        <span class="viewer-title">${esc(p.fileName)}<small>${index + 1} / ${photos.length}${video ? ' · Video' : ''}</small></span>
        ${onLike && !doc ? `<button class="iconbtn like${isLiked(p) ? ' on' : ''}" data-v="like" aria-pressed="${isLiked(p)}" aria-label="Gefällt mir">${isLiked(p) ? '♥' : '♡'}</button>` : ''}
        ${onTags && !doc ? `<button class="iconbtn hash${p.tags?.length ? ' on' : ''}" data-v="tags" aria-label="Stichworte" title="Stichworte (z. B. Dino, Rutsche)">#</button>` : ''}
        ${canShare && !doc ? `<button class="iconbtn" data-v="share" aria-label="Teilen">${icon('share')}</button>` : ''}
        <button class="iconbtn" data-v="download" aria-label="Original herunterladen">${icon('download')}</button>
        ${onRemove ? `<button class="iconbtn" data-v="remove" aria-label="Ausblenden (bleibt auf OneDrive)" title="Ausblenden (bleibt auf OneDrive)">${icon('hide')}</button>` : ''}
        ${onRestore ? `<button class="iconbtn" data-v="restore" aria-label="Wieder einblenden" title="Wieder einblenden">${icon('show')}</button>` : ''}
      </div>
      <div class="viewer-stage">${
        video
          ? `<video controls playsinline preload="metadata" ${known?.large || known?.thumb ? `poster="${esc(known.large ?? known.thumb)}"` : ''}></video><p class="viewer-msg" hidden></p>`
          : `<img alt="${esc(p.fileName)}" draggable="false">`
      }</div>
      ${photos.length > 1 ? `<button class="viewer-nav prev" data-v="prev" aria-label="Vorheriges">‹</button><button class="viewer-nav next" data-v="next" aria-label="Nächstes">›</button>` : ''}
      ${p.tags?.length && !tagsOpen ? `<div class="viewer-tags">${p.tags.map((t) => `<button class="tagchip" data-v="tags">#${esc(t)}</button>`).join('')}</div>` : ''}
      ${tagsOpen ? tagEditor(p) : ''}`;
    el.querySelectorAll('[data-v]').forEach((b) => (b.onclick = (e) => {
      e.stopPropagation();
      action(b.dataset.v);
    }));
    const stage = el.querySelector('.viewer-stage');
    if (video) {
      // Video direkt von OneDrive abspielen (die Adresse ist vorab berechtigt, es wird nur geladen, was man schaut)
      const v = stage.querySelector('video');
      drive
        .downloadUrl(p.oneDriveItemId)
        .then((url) => {
          if (photos[index] !== p || !v.isConnected) return;
          if (url) v.src = url;
          else showMsg(stage, 'Video auf OneDrive nicht gefunden.');
        })
        .catch((e) => showMsg(stage, e.message || 'Video konnte nicht geladen werden.'));
      v.onerror = () => showMsg(stage, 'Dieses Video kann der Browser nicht abspielen – mit ⬇ herunterladen und im Video-Player öffnen.');
    } else {
      const img = stage.querySelector('img');
      // Zuerst, was schon da ist (grosses Bild, 800-px- oder kleine Vorschau); geht das nicht, die nächstkleinere
      const first = [bigUrls.get(p.oneDriveItemId), known?.large, known?.thumb].filter(Boolean);
      let tryNo = 0;
      img.onerror = () => {
        if (++tryNo < first.length) img.src = first[tryNo];
      };
      img.src = first[0] ?? '';
      // Grosses Bild erst einsetzen, wenn es wirklich geladen ist – sonst bleibt die Vorschau stehen
      loadBig(p).then((url) => {
        if (url && photos[index] === p && img.isConnected && img.src !== url) {
          img.onerror = null;
          img.src = url;
        }
      });
      // Zoomen (zwei Finger, Doppeltipp, Mausrad) und Wischen; beim Video nicht: dort wischt man auf der Zeitleiste
      attachZoom(stage, img, { onSwipe: go, onClose: () => close() });
    }
    // Nachbarn vorausladen (nur Fotos)
    [index - 1, index + 1].forEach((i) => photos[i] && !isVideoName(photos[i].fileName) && loadBig(photos[i]));
    if (tagsOpen) bindTagEditor(p);
  }

  // ---------- Stichworte ----------

  function tagEditor(p) {
    const mine = p.tags ?? [];
    const has = (t) => mine.some((x) => x.toLowerCase() === t.toLowerCase());
    const ideas = suggestTags().filter((t) => !has(t)).slice(0, 12);
    return `<div class="tagedit" role="dialog" aria-label="Stichworte">
      <div class="tagedit-head"><b>Stichworte</b><span class="muted">z. B. Dino, Rutsche – damit die Suche das Foto findet</span></div>
      <div class="tagedit-list">${mine.length
        ? mine.map((t, i) => `<span class="tagchip on">#${esc(t)}<button type="button" data-untag="${i}" aria-label="${esc(t)} entfernen">×</button></span>`).join('')
        : '<span class="muted">Noch keine</span>'}</div>
      <form class="tagedit-add" autocomplete="off">
        <input id="tagInput" placeholder="Neues Stichwort" aria-label="Neues Stichwort" enterkeyhint="done">
        <button type="submit" class="btn small">Hinzufügen</button>
      </form>
      ${ideas.length ? `<div class="tagedit-ideas">${ideas.map((t) => `<button type="button" class="tagchip" data-addtag="${esc(t)}">+ ${esc(t)}</button>`).join('')}</div>` : ''}
      <button type="button" class="btn outline wide" data-tagsdone>Fertig</button>
    </div>`;
  }

  function bindTagEditor(p) {
    const box = el.querySelector('.tagedit');
    const input = box.querySelector('#tagInput');
    // Vorschläge passend zum Getippten filtern
    input.oninput = () => {
      const q = input.value.trim().toLowerCase().replace(/^#/, '');
      box.querySelectorAll('[data-addtag]').forEach((b) => (b.hidden = !!q && !b.dataset.addtag.toLowerCase().includes(q)));
    };
    box.querySelector('form').onsubmit = (e) => {
      e.preventDefault();
      const words = input.value.split(',').map((w) => w.trim()).filter(Boolean);
      if (words.length) saveTags(p, [...(p.tags ?? []), ...words], true);
      else input.focus();
    };
    box.querySelectorAll('[data-addtag]').forEach((b) => (b.onclick = () => saveTags(p, [...(p.tags ?? []), b.dataset.addtag], true)));
    box.querySelectorAll('[data-untag]').forEach((b) => (b.onclick = () => saveTags(p, (p.tags ?? []).filter((_, i) => i !== Number(b.dataset.untag)))));
    box.querySelector('[data-tagsdone]').onclick = () => {
      if (input.value.trim()) box.querySelector('form').requestSubmit();
      closeTags();
    };
    // Klicks im Fenster sollen nicht ans Foto weitergehen (Wischen/Zoomen)
    box.addEventListener('pointerdown', (e) => e.stopPropagation());
    if (!(p.tags ?? []).length) setTimeout(() => input.focus(), 50);
  }

  async function saveTags(p, list, refocus = false) {
    const clean = [];
    for (const t of list) {
      const c = String(t).replace(/^#+/, '').replace(/\s+/g, ' ').trim();
      if (c && !clean.some((x) => x.toLowerCase() === c.toLowerCase())) clean.push(c);
    }
    // sofort anzeigen, gespeichert und abgeglichen wird im Hintergrund
    photos[index] = { ...p, tags: clean };
    draw();
    if (refocus) el.querySelector('#tagInput')?.focus();
    await onTags(p, clean);
  }

  function closeTags() {
    tagsOpen = false;
    draw();
  }

  function showMsg(stage, text) {
    const m = stage.querySelector('.viewer-msg');
    if (!m) return;
    m.textContent = text;
    m.hidden = false;
  }

  /**
   * Grosses Bild: 2048-px-Vorschau von OneDrive. Bei grossen Kamerafotos liefert OneDrive die manchmal nicht
   * (Fehler oder leer) – dann das Original, wenn der Browser es anzeigen kann (wie beim Herunterladen).
   * Gibt nur eine Adresse zurück, die sich wirklich laden liess (sonst null → die Vorschau bleibt).
   */
  const bigLoads = new Map();
  function loadBig(p) {
    if (!bigLoads.has(p.oneDriveItemId)) {
      const job = (async () => {
        const id = p.oneDriveItemId;
        const big = await drive.thumbnailUrl(id, 'c2048x2048').catch(() => null);
        if (big && (await preload(big))) return big;
        if (showsOriginal(p) && !(p.size > ORIGINAL_MAX)) {
          const original = await drive.downloadUrl(id).catch(() => null);
          if (original && (await preload(original))) return original;
        }
        return null;
      })();
      bigLoads.set(p.oneDriveItemId, job);
      job.then((url) => {
        if (url) bigUrls.set(p.oneDriveItemId, url);
        else bigLoads.delete(p.oneDriveItemId); // beim nächsten Mal nochmals versuchen
      });
    }
    return bigLoads.get(p.oneDriveItemId);
  }

  function go(delta) {
    const next = index + delta;
    if (next < 0 || next >= photos.length) return;
    index = next;
    draw();
  }

  async function action(a) {
    const p = photos[index];
    if (a === 'close') close();
    else if (a === 'prev') go(-1);
    else if (a === 'next') go(1);
    else if (a === 'download') {
      try {
        const url = await drive.downloadUrl(p.oneDriveItemId);
        if (url) location.href = url;
        else showToast('Foto auf OneDrive nicht gefunden.');
      } catch (e) {
        showToast(e.message);
      }
    } else if (a === 'share') share(p);
    else if (a === 'tags') {
      tagsOpen = !tagsOpen;
      draw();
    }
    else if (a === 'like') {
      const liked = !isLiked(p);
      // sofort anzeigen, gespeichert und abgeglichen wird im Hintergrund
      photos[index] = { ...p, liked: { value: liked, changed: Date.now() } };
      draw();
      await onLike(p, liked);
    }
    else if (a === 'remove') {
      if (!(await askConfirm(`„${p.fileName}“ in der App ausblenden? Auf OneDrive bleibt das Foto erhalten.`, { ok: 'Ausblenden' }))) return;
      await onRemove(p);
      showToast('Ausgeblendet – unten bei «Ausgeblendete Fotos» wieder einblenden.');
      photos.splice(index, 1);
      if (!photos.length) return close();
      index = Math.min(index, photos.length - 1);
      draw();
    }
    else if (a === 'restore') {
      await onRestore(p);
      showToast('Wieder eingeblendet');
      photos.splice(index, 1);
      if (!photos.length) return close();
      index = Math.min(index, photos.length - 1);
      draw();
    }
  }

  async function share(p) {
    if (isVideoName(p.fileName)) return shareVideo(p);
    try {
      // Angezeigte Qualität teilen (wie in der App), sonst das Original
      let blob = null;
      const big = await loadBig(p);
      if (big) blob = await fetch(big).then((r) => (r.ok ? r.blob() : null)).catch(() => null);
      if (!blob) {
        const url = await drive.downloadUrl(p.oneDriveItemId);
        blob = url ? await fetch(url).then((r) => r.blob()) : null;
      }
      if (!blob) return showToast('Foto konnte nicht geladen werden.');
      // Vorschau von OneDrive ist JPEG; wurde das Original genommen, bleibt der Originalname
      const name = !blob.type || blob.type === 'image/jpeg' ? p.fileName.replace(/\.[^.]+$/, '') + '.jpg' : p.fileName;
      const file = new File([blob], name, { type: blob.type || 'image/jpeg' });
      if (navigator.canShare({ files: [file] })) await navigator.share({ files: [file] });
      else showToast('Teilen wird von diesem Browser nicht unterstützt.');
    } catch (e) {
      if (e.name !== 'AbortError') showToast('Teilen fehlgeschlagen.');
    }
  }

  /** Videos: das Original teilen (muss ganz geladen werden – darum mit Grössengrenze). */
  async function shareVideo(p) {
    if (p.size > VIDEO_SHARE_MAX) {
      return showToast(`Das Video ist zu gross zum Teilen (${Math.round(p.size / 1048576)} MB). Bitte herunterladen und dann teilen.`);
    }
    try {
      showToast('Video wird geladen …');
      const url = await drive.downloadUrl(p.oneDriveItemId);
      const blob = url ? await fetch(url).then((r) => (r.ok ? r.blob() : null)) : null;
      if (!blob) return showToast('Video konnte nicht geladen werden.');
      const file = new File([blob], p.fileName, { type: blob.type && blob.type !== 'application/octet-stream' ? blob.type : videoType(p.fileName) });
      if (navigator.canShare({ files: [file] })) await navigator.share({ files: [file] });
      else showToast('Dieses Video kann der Browser nicht teilen. Bitte herunterladen und dann teilen.');
    } catch (e) {
      if (e.name !== 'AbortError') showToast('Teilen fehlgeschlagen.');
    }
  }

  function onKey(e) {
    // Beim Eintippen von Stichworten: Pfeiltasten bewegen den Cursor, Escape schliesst nur das Stichwort-Fenster
    if (e.target?.closest?.('.tagedit')) {
      if (e.key === 'Escape') closeTags();
      return;
    }
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'ArrowRight') go(1);
  }

  function onPop() {
    close(true);
  }

  function close(fromHistory = false) {
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('popstate', onPop);
    document.body.style.overflow = '';
    el.remove();
    if (!fromHistory) history.back();
  }

  // "Zurück" (Handy-Taste) schliesst den Betrachter statt die Seite zu verlassen
  history.pushState({ viewer: true }, '');
  window.addEventListener('popstate', onPop);
  document.addEventListener('keydown', onKey);
  draw();
}
