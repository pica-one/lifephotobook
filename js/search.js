// Suche und Filter (Anforderungen Kap. 7): Freitext über Ordnername, Ort, Begleitung, Notizen.
// Filter Thema, Jahr, Person, Bewertung, nur Fotos mit Herz – alle kombinierbar.
// Reine Rechenfunktionen (gut testbar), die Darstellung ist in app.js.

import { hasDetails } from './book.js';
import { isLiked, isVideoName } from './media.js';

/** Leere Suche (nichts eingegeben, kein Filter). */
export function emptyQuery() {
  return { text: '', theme: null, year: null, person: null, minRating: 0, likedOnly: false };
}

export function isEmptyQuery(q) {
  return !q.text.trim() && !q.theme && !q.year && !q.person && !q.minRating && !q.likedOnly;
}

/** Klein, ohne Akzente/Umlaut-Punkte, "_" als Leerzeichen: «Zürich» findet man auch mit «zurich». */
export function normalize(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/_/g, ' ')
    .toLowerCase();
}

/** Alles, worin der Freitext sucht. */
function searchText(node) {
  const d = node.details;
  return normalize([...node.names, d?.place?.value, ...(d?.people?.value ?? []), d?.notes?.value].filter(Boolean).join(' \n '));
}

/** Kandidaten: Ordner mit eigenen Fotos (Events) und Ordner mit eingegebenen Details. Nie der Ablageordner. */
function candidates(lib) {
  return [...lib.byId.values()].filter((n) => n.depth > 0 && (n.media.length || hasDetails(n.details)));
}

/** Jahre, in denen ein Ordner liegt (bei mehrjährigen/laufenden alle Jahre von Anfang bis Ende). */
export function yearsOf(node) {
  const r = node.range;
  if (!r) return [];
  const a = Number(r.start.slice(0, 4));
  const b = Number(r.end.slice(0, 4));
  const list = [];
  for (let y = a; y <= b; y++) list.push(String(y));
  return list;
}

/** Fotos mit Herz (ohne Videos) eines Ordners. */
export function likedPhotos(node) {
  return node.media.filter((m) => isLiked(m) && !isVideoName(m.name));
}

/**
 * Fotos mit passendem Stichwort: mindestens ein Suchwort steckt in den Stichworten des Fotos, die übrigen Wörter
 * dürfen auch im Ordner stehen («dino sardinien» findet den Dino aus dem Ordner Sardinien).
 */
export function taggedPhotos(node, words, nodeText = searchText(node)) {
  if (!words.length) return [];
  return node.media.filter((m) => {
    if (!m.tags?.length) return false;
    const t = normalize(m.tags.join(' \n '));
    return words.some((w) => t.includes(w)) && words.every((w) => t.includes(w) || nodeText.includes(w));
  });
}

/**
 * Suchen. Ergebnis: [{ node, liked, tagged, nodeMatch }] in der Reihenfolge der Zeitleiste (neueste zuerst).
 * liked = Fotos mit Herz in diesem Ordner (nur gefüllt bei likedOnly).
 * tagged = Fotos, deren Stichworte zum Suchtext passen; nodeMatch = der Ordner selbst passt zum Suchtext.
 * «#» vor einem Wort ist erlaubt («#dino»).
 */
export function search(lib, q) {
  if (!lib) return [];
  const words = normalize(q.text).replace(/#/g, ' ').split(/\s+/).filter(Boolean);
  const person = q.person ? normalize(q.person) : null;
  const out = [];
  for (const node of candidates(lib)) {
    if (q.theme && node.names[0] !== q.theme) continue;
    if (q.year && !yearsOf(node).includes(q.year)) continue;
    if (person && !(node.details?.people?.value ?? []).some((p) => normalize(p) === person)) continue;
    if (q.minRating && (node.details?.rating?.value ?? 0) < q.minRating) continue;
    let nodeMatch = true;
    let tagged = [];
    if (words.length) {
      const t = searchText(node);
      nodeMatch = words.every((w) => t.includes(w));
      tagged = taggedPhotos(node, words, t);
      if (!nodeMatch && !tagged.length) continue;
    }
    let liked = [];
    if (q.likedOnly) {
      liked = likedPhotos(node);
      // nur über Stichworte gefunden: nur die passenden Fotos mit Herz
      if (!nodeMatch) liked = liked.filter((m) => tagged.includes(m));
      if (!liked.length) continue;
    }
    out.push({ node, liked, tagged, nodeMatch });
  }
  return out.sort((a, b) => cmp(b.node.sortDate ?? '', a.node.sortDate ?? '') || a.node.name.localeCompare(b.node.name, 'de', { numeric: true }));
}

/** Auswahl für die Filter-Knöpfe: Themen, Jahre (neueste zuerst), Personen (häufigste zuerst). */
export function filterOptions(lib) {
  if (!lib) return { themes: [], years: [], people: [] };
  const nodes = candidates(lib);
  const themes = lib.root.children.map((c) => c.name);
  const years = [...new Set(nodes.flatMap(yearsOf))].sort().reverse();
  const count = new Map();
  for (const n of nodes) {
    for (const p of n.details?.people?.value ?? []) {
      const key = normalize(p);
      const e = count.get(key) ?? { name: p, n: 0 };
      e.n++;
      count.set(key, e);
    }
  }
  const people = [...count.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, 'de')).map((e) => e.name);
  return { themes, years, people };
}

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
