// Zugriff auf OneDrive über Microsoft Graph (wie GraphOneDriveApi.kt in der App).

const BASE = 'https://graph.microsoft.com/v1.0';
/** Stückgrösse muss ein Vielfaches von 320 KiB sein (Vorgabe von Microsoft): 16 x 320 KiB = 5 MiB. */
const CHUNK_SIZE = 16 * 320 * 1024;
/** Bis zu dieser Grösse in einem Schritt hochladen (normales Handy-Foto), grössere (Videos) in Stücken. */
const SIMPLE_UPLOAD_MAX = 8 * 1024 * 1024;

export class OneDriveError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
/** Anmeldung abgelaufen. */
export class AuthError extends OneDriveError {}
/** Die Datei wurde inzwischen von einem anderen Gerät geändert (409/412). */
export class ConflictError extends OneDriveError {}
/** Die gemerkten Änderungen sind zu alt: alles neu einlesen. */
export class ResyncError extends OneDriveError {}
/** OneDrive gerade nicht erreichbar oder überlastet. */
export class BusyError extends OneDriveError {}
/** Ordner soll gelöscht werden, ist auf OneDrive aber nicht leer. */
export class NotEmptyError extends OneDriveError {}

export function encodePath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** Graph-Zugriff mit einem Zugangsschlüssel (getToken liefert ihn). */
export function createOneDrive(getToken, fetchFn = (...a) => fetch(...a)) {
  async function call(url, options = {}) {
    const token = await getToken();
    let res;
    try {
      res = await fetchFn(url, { ...options, headers: { ...(options.headers || {}), Authorization: `Bearer ${token}` } });
    } catch {
      throw new BusyError('Keine Verbindung zu OneDrive.', 0);
    }
    if (res.ok) return res;
    throw await toError(res);
  }

  return {
    /** Liest eine Datei: { text, eTag } oder null, wenn es sie noch nicht gibt. */
    async readFile(path) {
      let item;
      try {
        item = await (await call(`${BASE}/me/drive/root:/${encodePath(path)}`)).json();
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
      const url = item['@microsoft.graph.downloadUrl'];
      if (!item.eTag || !url) throw new OneDriveError('OneDrive hat unvollständig geantwortet.', 0);
      // Die Download-Adresse ist vorab berechtigt – kein Zugangsschlüssel mitschicken
      let res;
      try {
        res = await fetchFn(url);
      } catch {
        throw new BusyError('Keine Verbindung zu OneDrive.', 0);
      }
      if (!res.ok) throw await toError(res);
      return { text: await res.text(), eTag: item.eTag };
    },

    /**
     * Schreibt eine kleine Datei. Mit ifMatch nur, wenn sie noch diese Version hat,
     * ohne ifMatch nur, wenn es sie noch nicht gibt. Sonst ConflictError.
     */
    async writeFile(path, text, ifMatch) {
      const conflict = ifMatch ? '' : '?@microsoft.graph.conflictBehavior=fail';
      const headers = { 'Content-Type': 'application/json' };
      if (ifMatch) headers['If-Match'] = ifMatch;
      const res = await call(`${BASE}/me/drive/root:/${encodePath(path)}:/content${conflict}`, { method: 'PUT', headers, body: text });
      return (await res.json()).eTag;
    },

    /**
     * Lädt eine Datei hoch (in Stücken, mit Fortschritt). Existiert der Name schon, bekommt die neue Datei
     * einen anderen Namen – es wird nie etwas überschrieben.
     * target: { folderId, name } (name darf "Topos/x.pdf" sein) oder { path } (ganzer Pfad, Ordner werden angelegt)
     * Ergebnis: { id, name, path, parentId }
     */
    async upload(target, file, onProgress = () => {}) {
      if (!file.size) throw new OneDriveError('Die Datei ist leer.', 0);
      const base = target.folderId
        ? `${BASE}/me/drive/items/${encodeURIComponent(target.folderId)}:/${encodePath(target.name)}:`
        : `${BASE}/me/drive/root:/${encodePath(target.path)}:`;
      // Normale Fotos (bis 8 MiB) in einem Schritt: eine Anfrage statt Upload-Sitzung + Stücke (schneller)
      if (file.size <= SIMPLE_UPLOAD_MAX) {
        const res = await call(`${base}/content?@microsoft.graph.conflictBehavior=rename`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
        });
        onProgress(1);
        return uploadedItem(await res.json());
      }
      const url = target.folderId
        ? `${BASE}/me/drive/items/${encodeURIComponent(target.folderId)}:/${encodePath(target.name)}:/createUploadSession`
        : `${BASE}/me/drive/root:/${encodePath(target.path)}:/createUploadSession`;
      const session = await (
        await call(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'rename' } }),
        })
      ).json();
      const size = file.size;
      let offset = 0;
      try {
        return await sendChunks();
      } catch (e) {
        // Abgebrochen: Upload-Sitzung beenden, damit kein leerer Platzhalter (0 Byte) im Ordner bleibt
        fetchFn(session.uploadUrl, { method: 'DELETE' }).catch(() => {});
        throw e;
      }

      async function sendChunks() {
      while (offset < size) {
        const end = Math.min(offset + CHUNK_SIZE, size);
        let res;
        try {
          // Die Upload-Adresse ist vorab berechtigt – kein Zugangsschlüssel mitschicken
          res = await fetchFn(session.uploadUrl, {
            method: 'PUT',
            headers: { 'Content-Range': `bytes ${offset}-${end - 1}/${size}` },
            body: file.slice(offset, end),
          });
        } catch {
          throw new BusyError('Verbindung unterbrochen.', 0);
        }
        if (!res.ok) throw await toError(res);
        offset = end;
        onProgress(offset / size);
        if (res.status === 200 || res.status === 201) return uploadedItem(await res.json());
      }
      throw new OneDriveError('Upload unvollständig.', 0);
      }
    },

    /** Wie listChildren, aber über den Pfad (z. B. "Pictures/Tourenbuch"); null, wenn es den Ordner nicht gibt. */
    listChildrenByPath(path) {
      return this.listChildren(null, `${BASE}/me/drive/root:/${encodePath(path)}:/children?$top=999&$select=id,name,size,folder,file,photo`);
    },

    /** Inhalt eines Ordners: [{ id, name, isFolder, mimeType, takenDateTime }]; null, wenn es ihn nicht gibt. */
    async listChildren(folderId, firstUrl = null) {
      const items = [];
      let next = firstUrl ?? `${BASE}/me/drive/items/${encodeURIComponent(folderId)}/children?$top=999&$select=id,name,size,folder,file,photo`;
      try {
        while (next) {
          const json = await (await call(next)).json();
          for (const v of json.value ?? []) {
            items.push({ id: v.id, name: v.name, size: v.size ?? null, isFolder: !!v.folder, mimeType: v.file?.mimeType ?? null, takenDateTime: v.photo?.takenDateTime ?? null });
          }
          next = json['@odata.nextLink'] ?? null;
        }
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
      return items;
    },

    /** Dateien eines Ordners mit Vorschaubildern: [{ id, name, thumb, large }] */
    async listWithThumbnails(folderId) {
      const items = [];
      // 400 px für das Raster (scharf auf dem Handy), "large" (800 px) als erstes Bild im Betrachter
      let next = `${BASE}/me/drive/items/${encodeURIComponent(folderId)}/children?$top=200&$expand=thumbnails($select=c400x400,large)&$select=id,name,file`;
      while (next) {
        const json = await (await call(next)).json();
        for (const v of json.value ?? []) {
          if (!v.file) continue;
          const t = v.thumbnails?.[0];
          items.push({ id: v.id, name: v.name, thumb: t?.c400x400?.url ?? t?.large?.url ?? null, large: t?.large?.url ?? null });
        }
        next = json['@odata.nextLink'] ?? null;
      }
      return items;
    },

    /** Vorschaubild (Adresse) eines Fotos oder null. */
    async thumbnailUrl(itemId, size = 'c400x400') {
      try {
        // Über $expand (die Adresse ".../thumbnails/0/c400x400" beantwortet OneDrive mit einem Fehler)
        const res = await call(`${BASE}/me/drive/items/${encodeURIComponent(itemId)}?$select=id&$expand=thumbnails($select=${size},large)`);
        const t = (await res.json()).thumbnails?.[0];
        return t?.[size]?.url ?? t?.large?.url ?? t?.medium?.url ?? null;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    /** Original direkt über Graph (mit Anmeldung) – falls die vorab berechtigte Adresse nicht geht. */
    async contentBlob(itemId) {
      return (await call(`${BASE}/me/drive/items/${encodeURIComponent(itemId)}/content`)).blob();
    },

    /** Vorschaubild in der gewünschten Grösse direkt über Graph (mit Anmeldung). */
    async thumbnailBlob(itemId, size) {
      return (await call(`${BASE}/me/drive/items/${encodeURIComponent(itemId)}/thumbnails/0/${size}/content`)).blob();
    },

    /** Adresse zum Herunterladen in Originalqualität oder null. */
    async downloadUrl(itemId) {
      try {
        const res = await call(`${BASE}/me/drive/items/${encodeURIComponent(itemId)}`);
        return (await res.json())['@microsoft.graph.downloadUrl'] ?? null;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    /** Link zum Öffnen im OneDrive-Web oder null. */
    async webUrl(itemId) {
      try {
        const res = await call(`${BASE}/me/drive/items/${encodeURIComponent(itemId)}?$select=webUrl`);
        return (await res.json()).webUrl ?? null;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    /** Neuer Ordner in parentId. Gibt es den Namen schon: ConflictError. Ergebnis: rohes OneDrive-Element. */
    async createFolder(parentId, name) {
      const res = await call(`${BASE}/me/drive/items/${encodeURIComponent(parentId)}/children`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      });
      return res.json();
    },

    /** Ordner/Datei umbenennen. Gibt es den Namen schon: ConflictError. Ergebnis: rohes OneDrive-Element. */
    async rename(itemId, name) {
      const res = await call(`${BASE}/me/drive/items/${encodeURIComponent(itemId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, '@microsoft.graph.conflictBehavior': 'fail' }),
      });
      return res.json();
    },

    /**
     * Löscht einen Ordner – aber nur, wenn er auf OneDrive ganz leer ist (auch keine versteckten Dateien).
     * Er kommt in den OneDrive-Papierkorb. Nicht leer: NotEmptyError. Inzwischen geändert: ConflictError.
     */
    async deleteEmptyFolder(folderId) {
      const url = `${BASE}/me/drive/items/${encodeURIComponent(folderId)}`;
      const item = await (await call(`${url}?$select=id,folder,eTag`)).json();
      if (!item.folder) throw new OneDriveError('Das ist kein Ordner.', 0);
      if (item.folder.childCount !== 0) throw new NotEmptyError('Der Ordner ist nicht leer – er wird nicht gelöscht.', 0);
      await call(url, { method: 'DELETE', headers: item.eTag ? { 'If-Match': item.eTag } : {} });
    },

    /**
     * Ordner, in den die OneDrive-App am Handy die Fotos lädt ("Eigene Aufnahmen" / "Camera Roll"):
     * { id, name, childCount } oder null, wenn es ihn nicht gibt.
     */
    async cameraRoll() {
      try {
        const v = await (await call(`${BASE}/me/drive/special/cameraroll?$select=id,name,folder`)).json();
        return v.folder ? { id: v.id, name: v.name, childCount: v.folder.childCount ?? 0 } : null;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    /**
     * Eine Seite eines Ordners mit Vorschaubildern, neueste zuerst (für die Auswahl aus der OneDrive-App).
     * Ergebnis: { items: [{ id, name, size, isFolder, childCount, mimeType, taken, modified, thumb, driveId }], next }
     */
    async listPage(folderId, nextUrl = null) {
      const select = 'id,name,size,file,folder,photo,parentReference,lastModifiedDateTime,createdDateTime';
      const first = `${BASE}/me/drive/items/${encodeURIComponent(folderId)}/children?$top=100&$expand=thumbnails($select=c400x400,large)&$select=${select}`;
      let json;
      if (nextUrl) json = await (await call(nextUrl)).json();
      else {
        try {
          json = await (await call(`${first}&$orderby=lastModifiedDateTime%20desc`)).json();
        } catch (e) {
          if (e.status !== 400) throw e;
          json = await (await call(first)).json(); // Sortieren nicht möglich: dann eben ohne
        }
      }
      const items = (json.value ?? []).map((v) => {
        const t = v.thumbnails?.[0];
        return {
          id: v.id,
          name: v.name,
          size: v.size ?? null,
          isFolder: !!v.folder,
          childCount: v.folder?.childCount ?? null,
          mimeType: v.file?.mimeType ?? null,
          taken: v.photo?.takenDateTime ?? null,
          modified: v.lastModifiedDateTime ?? v.createdDateTime ?? null,
          thumb: t?.c400x400?.url ?? t?.large?.url ?? null,
          driveId: v.parentReference?.driveId ?? null,
        };
      });
      return { items, next: json['@odata.nextLink'] ?? null };
    },

    /** Datei in einem Ordner über ihren Namen: { id, name, size, path, parentId } oder null. */
    async itemInFolder(folderId, name) {
      try {
        const res = await call(`${BASE}/me/drive/items/${encodeURIComponent(folderId)}:/${encodePath(name)}?$select=id,name,size,parentReference`);
        const v = await res.json();
        return { ...uploadedItem(v), size: v.size ?? null };
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    /**
     * Kopiert eine Datei auf OneDrive in einen Ordner. OneDrive kopiert selbst – nichts geht übers Handy,
     * alle Angaben im Foto wie Ort und Aufnahmedatum bleiben. Gibt es den Namen dort schon: ConflictError.
     * Wartet, bis die Kopie da ist. Ergebnis: { id, name, path, parentId, size }
     */
    async copyInto(sourceId, folderId, name, driveId = null, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
      await call(`${BASE}/me/drive/items/${encodeURIComponent(sourceId)}/copy?@microsoft.graph.conflictBehavior=fail`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentReference: { ...(driveId ? { driveId } : {}), id: folderId }, name }),
      });
      // OneDrive kopiert im Hintergrund: warten, bis die Datei im Ordner erscheint (meist 1–3 Sekunden)
      for (const ms of [700, 1000, 1500, 2000, 3000, 3000, 5000, 5000, 10000, 10000, 20000, 20000]) {
        await wait(ms);
        const item = await this.itemInFolder(folderId, name);
        if (item) return item;
      }
      throw new OneDriveError('OneDrive kopiert noch – das Foto erscheint etwas später (Seite neu laden).', 0);
    },

    /** Spezialordner von OneDrive (z. B. "photos" = Bilder/Pictures): { id, name } oder null. */
    async specialFolder(name) {
      try {
        const res = await call(`${BASE}/me/drive/special/${encodeURIComponent(name)}?$select=id,name`);
        const j = await res.json();
        return { id: j.id, name: j.name };
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    /**
     * Änderungen in einem Ordner (und allem darunter) seit dem letzten Mal (Graph "delta").
     * Ohne deltaLink: alles. Ergebnis: { items: [rohe OneDrive-Elemente], deltaLink }.
     * Ist der deltaLink zu alt, meldet OneDrive 410 → ResyncError (dann alles neu einlesen).
     * onPage(anzahlBisher) für die Fortschrittsanzeige.
     */
    async delta(folderId, deltaLink = null, onPage = () => {}) {
      const select = 'id,name,size,folder,file,photo,video,fileSystemInfo,parentReference,createdDateTime,deleted';
      let next = deltaLink ?? `${BASE}/me/drive/items/${encodeURIComponent(folderId)}/delta?$select=${select}`;
      const items = [];
      for (;;) {
        let json;
        try {
          json = await (await call(next)).json();
        } catch (e) {
          if (e.status === 410) throw new ResyncError('Alles neu einlesen nötig.', 410);
          throw e;
        }
        items.push(...(json.value ?? []));
        onPage(items.length);
        if (json['@odata.nextLink']) next = json['@odata.nextLink'];
        else return { items, deltaLink: json['@odata.deltaLink'] ?? null };
      }
    },

    /** Kennung eines Ordners/einer Datei über den Pfad oder null. */
    async itemIdByPath(path) {
      try {
        const res = await call(`${BASE}/me/drive/root:/${encodePath(path)}?$select=id`);
        return (await res.json()).id ?? null;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },

    /** Link zum Öffnen eines Ordners über seinen Pfad oder null. */
    async webUrlByPath(path) {
      try {
        const res = await call(`${BASE}/me/drive/root:/${encodePath(path)}?$select=webUrl`);
        return (await res.json()).webUrl ?? null;
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },
  };
}

/** Antwort von OneDrive nach dem Hochladen -> { id, name, path, parentId } */
function uploadedItem(item) {
  const parentPath = decodeURIComponent((item.parentReference?.path ?? '').split('root:')[1] ?? '').replace(/^\/+/, '');
  return { id: item.id, name: item.name, path: parentPath ? `${parentPath}/${item.name}` : item.name, parentId: item.parentReference?.id ?? null };
}

async function toError(res) {
  let code = '';
  try {
    code = (await res.json())?.error?.code ?? '';
  } catch {
    /* keine Fehlerangabe */
  }
  const s = res.status;
  if (s === 401) return new AuthError('Bitte neu anmelden.', s);
  if (s === 409 || s === 412) return new ConflictError(`Datei wurde inzwischen geändert (${s}).`, s);
  if (s === 404) return new OneDriveError('Nicht gefunden.', s);
  if (s === 507 || code === 'quotaLimitReached') return new OneDriveError('Dein OneDrive-Speicher ist voll.', s);
  if (s === 403) return new OneDriveError('OneDrive erlaubt diesen Zugriff nicht.', s);
  if (s === 429 || s >= 500) return new BusyError(`OneDrive ist gerade nicht erreichbar (${s}).`, s);
  return new OneDriveError(`OneDrive-Fehler ${s} ${code}`.trim(), s);
}
