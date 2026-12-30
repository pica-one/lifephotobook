// Vorschaubilder von OneDrive: werden erst geladen, wenn sie auf dem Bildschirm erscheinen.
// OneDrive-Adressen laufen nach einiger Zeit ab – darum nur für diese Sitzung gemerkt (höchstens 50 Minuten).

const MAX_AGE_MS = 50 * 60 * 1000;
/** itemId → { thumb, large, at } (gleiche Form wie im Tourenbuch, der Betrachter braucht sie) */
export const thumbs = new Map();
const folderLoaded = new Map();
const queue = [];
let active = 0;
let observer = null;
let drive = null;

export function initThumbs(oneDrive) {
  drive = oneDrive;
}

function fresh(id) {
  const t = thumbs.get(id);
  return t && Date.now() - t.at < MAX_AGE_MS;
}

/**
 * Alle Vorschaubilder eines Ordners mit einer Anfrage holen (für das Fotoraster und die Titelbilder).
 * Diese Adressen funktionieren zuverlässig – einzeln angefragte (thumbnailUrl) lieferten teils Adressen, die nicht laden.
 * Läuft das Laden schon, warten alle auf dasselbe Ergebnis.
 */
export function loadFolder(folderId) {
  const known = folderLoaded.get(folderId);
  if (known && Date.now() - known.at < MAX_AGE_MS) return known.job;
  const job = (async () => {
    try {
      for (const item of await drive.listWithThumbnails(folderId)) {
        if (item.thumb) thumbs.set(item.id, { thumb: item.thumb, large: item.large, at: Date.now() });
      }
    } catch (e) {
      folderLoaded.delete(folderId);
      console.warn('Vorschaubilder', e);
    }
  })();
  folderLoaded.set(folderId, { at: Date.now(), job });
  return job;
}

/** Bilder mit data-item in diesem Bereich füllen, sobald sie sichtbar werden. */
export function fillThumbs(rootEl) {
  observer?.disconnect();
  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        observer.unobserve(e.target);
        show(e.target);
      }
    },
    { rootMargin: '300px' },
  );
  rootEl.querySelectorAll('img[data-item]').forEach((img) => observer.observe(img));
}

function show(img) {
  const id = img.dataset.item;
  if (fresh(id)) {
    setSrc(img, thumbs.get(id).thumb);
    return;
  }
  queue.push(img);
  pump();
}

/** Wie oft ein Vorschaubild nach einem Fehler neu geholt wird (mit frischer Adresse von OneDrive). */
const RETRIES = 2;
/** Fehlt ein Foto in der gemerkten Ordnerliste und ist sie älter als das, wird sie neu geholt. */
const LIST_RECHECK_MS = 5000;

/**
 * Bild setzen. Lädt es nicht (Adresse abgelaufen, OneDrive kurz überlastet …): gemerkte Adresse vergessen und nach
 * einer kurzen Pause eine frische holen. Geht es trotzdem nicht, wird das Bild versteckt – das Feld bleibt grau
 * statt das Zeichen für ein kaputtes Bild zu zeigen.
 */
function setSrc(img, url) {
  img.style.visibility = '';
  img.onload = () => {
    img.dataset.tries = '0';
  };
  img.onerror = () => {
    img.style.visibility = 'hidden';
    thumbs.delete(img.dataset.item);
    if (img.dataset.folder) folderLoaded.delete(img.dataset.folder); // Ordnerliste beim nächsten Versuch frisch holen
    retryLater(img, 1500);
  };
  img.src = url;
}

/** Höchstens RETRIES-mal nochmals versuchen, jedes Mal mit längerer Pause. */
function retryLater(img, pause) {
  const tries = Number(img.dataset.tries ?? 0);
  if (tries >= RETRIES || !img.isConnected) return;
  img.dataset.tries = String(tries + 1);
  setTimeout(() => {
    if (!img.isConnected) return;
    queue.push(img);
    pump();
  }, pause * (tries + 1));
}

function pump() {
  while (active < 4 && queue.length) {
    const img = queue.shift();
    if (!img.isConnected) continue;
    active++;
    load(img.dataset.item, img.dataset.folder)
      .then((url) => {
        if (!img.isConnected) return;
        if (url) setSrc(img, url);
        else {
          // Kein Vorschaubild auf OneDrive: grau statt kaputt. Bei neuen Fotos entsteht es erst kurz nach dem
          // Hochladen, darum etwas später nochmals fragen.
          img.style.visibility = 'hidden';
          retryLater(img, 8000);
        }
      })
      .finally(() => {
        active--;
        pump();
      });
  }
}

async function load(id, folderId) {
  if (fresh(id)) return thumbs.get(id).thumb;
  // Titelbild: über die Liste seines Ordners (wie im Fotoraster), nur notfalls einzeln
  if (folderId) {
    await loadFolder(folderId);
    if (fresh(id)) return thumbs.get(id).thumb;
    // Liste von vorher, das Foto kam erst danach dazu (gerade hochgeladen): Liste neu holen
    if (Date.now() - (folderLoaded.get(folderId)?.at ?? 0) > LIST_RECHECK_MS) folderLoaded.delete(folderId);
    await loadFolder(folderId); // evtl. holt ein anderes Bild die Liste gerade: auf dasselbe Ergebnis warten
    if (fresh(id)) return thumbs.get(id).thumb;
  }
  try {
    const url = await drive.thumbnailUrl(id, 'c400x400');
    if (url) thumbs.set(id, { thumb: url, large: null, at: Date.now() });
    return url;
  } catch {
    return null; // einzelnes fehlendes Bild: bleibt grau
  }
}

/**
 * Handy: War die App lange im Hintergrund, sind die Adressen der schon gezeigten Bilder evtl. abgelaufen.
 * Beim Zurückkommen werden Bilder, die nicht geladen sind, neu geholt.
 */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  document.querySelectorAll('img[data-item]').forEach((img) => {
    if (img.getAttribute('src') && img.complete && img.naturalWidth === 0) {
      img.dataset.tries = '0';
      thumbs.delete(img.dataset.item);
      if (img.dataset.folder) folderLoaded.delete(img.dataset.folder);
      queue.push(img);
    }
  });
  pump();
});
