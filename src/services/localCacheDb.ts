import { Timestamp } from 'firebase/firestore';
import type { GalleryImage, WikiEntry } from '../types';

const DB_NAME = 'pf2e_compendium_cache_v1';
const DB_VERSION = 1;
const STORE_ENTRIES = 'entriesCache';
const STORE_GALLERY = 'galleryCache';

interface SerializedTimestamp {
  seconds: number;
  nanoseconds: number;
}

interface StoredWikiEntry extends Omit<WikiEntry, 'createdAt' | 'updatedAt'> {
  createdAt?: SerializedTimestamp | null;
  updatedAt?: SerializedTimestamp | null;
}

interface StoredGalleryImage extends Omit<GalleryImage, 'createdAt'> {
  createdAt?: SerializedTimestamp | null;
}

export interface EntriesCacheRecord {
  campaignId: string;
  entries: WikiEntry[];
  maxUpdatedAtMs: number;
  savedAtMs: number;
}

export interface GalleryCacheRecord {
  campaignId: string;
  images: GalleryImage[];
  maxCreatedAtMs: number;
  savedAtMs: number;
}

interface RawEntriesCacheRecord {
  campaignId: string;
  entries: StoredWikiEntry[];
  maxUpdatedAtMs: number;
  savedAtMs: number;
}

interface RawGalleryCacheRecord {
  campaignId: string;
  images: StoredGalleryImage[];
  maxCreatedAtMs: number;
  savedAtMs: number;
}

function serializeTimestamp(ts: unknown): SerializedTimestamp | null {
  if (!ts || typeof ts !== 'object') return null;
  const obj = ts as { seconds?: unknown; nanoseconds?: unknown; toMillis?: () => number };
  if (typeof obj.seconds === 'number' && typeof obj.nanoseconds === 'number') {
    return { seconds: obj.seconds, nanoseconds: obj.nanoseconds };
  }
  if (typeof obj.toMillis === 'function') {
    const ms = obj.toMillis();
    return {
      seconds: Math.floor(ms / 1000),
      nanoseconds: (ms % 1000) * 1_000_000,
    };
  }
  return null;
}

function deserializeTimestamp(raw: SerializedTimestamp | null | undefined): Timestamp | undefined {
  if (!raw || typeof raw.seconds !== 'number' || typeof raw.nanoseconds !== 'number') {
    return undefined;
  }
  try {
    return new Timestamp(raw.seconds, raw.nanoseconds);
  } catch {
    return undefined;
  }
}

export function timestampToMillis(ts: unknown): number {
  if (!ts || typeof ts !== 'object') return 0;
  const obj = ts as { toMillis?: () => number; seconds?: unknown; nanoseconds?: unknown };
  if (typeof obj.toMillis === 'function') {
    return obj.toMillis();
  }
  if (typeof obj.seconds === 'number') {
    const nanos = typeof obj.nanoseconds === 'number' ? obj.nanoseconds : 0;
    return obj.seconds * 1000 + Math.floor(nanos / 1_000_000);
  }
  return 0;
}

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
          db.createObjectStore(STORE_ENTRIES, { keyPath: 'campaignId' });
        }
        if (!db.objectStoreNames.contains(STORE_GALLERY)) {
          db.createObjectStore(STORE_GALLERY, { keyPath: 'campaignId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export function computeMaxUpdatedAtMs(entries: WikiEntry[]): number {
  let maxMs = 0;
  for (const e of entries) {
    const ms = timestampToMillis(e.updatedAt);
    if (ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

export function computeMaxCreatedAtMs(images: GalleryImage[]): number {
  let maxMs = 0;
  for (const img of images) {
    const ms = timestampToMillis(img.createdAt);
    if (ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

export async function readEntriesCache(campaignId: string): Promise<EntriesCacheRecord | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_ENTRIES, 'readonly');
      const store = tx.objectStore(STORE_ENTRIES);
      const req = store.get(campaignId);
      req.onsuccess = () => {
        const raw = req.result as RawEntriesCacheRecord | undefined;
        if (!raw || !Array.isArray(raw.entries)) {
          resolve(null);
          return;
        }
        const entries: WikiEntry[] = raw.entries.map((item) => ({
          ...item,
          createdAt: deserializeTimestamp(item.createdAt),
          updatedAt: deserializeTimestamp(item.updatedAt),
        }));
        resolve({
          campaignId: raw.campaignId,
          entries,
          maxUpdatedAtMs: raw.maxUpdatedAtMs || computeMaxUpdatedAtMs(entries),
          savedAtMs: raw.savedAtMs || 0,
        });
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function writeEntriesCache(campaignId: string, entries: WikiEntry[]): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  const maxUpdatedAtMs = computeMaxUpdatedAtMs(entries);
  const record: RawEntriesCacheRecord = {
    campaignId,
    entries: entries.map((item) => ({
      ...item,
      createdAt: serializeTimestamp(item.createdAt),
      updatedAt: serializeTimestamp(item.updatedAt),
    })),
    maxUpdatedAtMs,
    savedAtMs: Date.now(),
  };
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_ENTRIES, 'readwrite');
      tx.objectStore(STORE_ENTRIES).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function removeEntryFromCache(campaignId: string, entryId: string): Promise<void> {
  const existing = await readEntriesCache(campaignId);
  if (!existing) return;
  const filtered = existing.entries.filter((e) => e.id !== entryId);
  await writeEntriesCache(campaignId, filtered);
}

export async function readGalleryCache(campaignId: string): Promise<GalleryCacheRecord | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_GALLERY, 'readonly');
      const store = tx.objectStore(STORE_GALLERY);
      const req = store.get(campaignId);
      req.onsuccess = () => {
        const raw = req.result as RawGalleryCacheRecord | undefined;
        if (!raw || !Array.isArray(raw.images)) {
          resolve(null);
          return;
        }
        const images: GalleryImage[] = raw.images.map((item) => ({
          ...item,
          createdAt: deserializeTimestamp(item.createdAt),
        }));
        resolve({
          campaignId: raw.campaignId,
          images,
          maxCreatedAtMs: raw.maxCreatedAtMs || computeMaxCreatedAtMs(images),
          savedAtMs: raw.savedAtMs || 0,
        });
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function writeGalleryCache(campaignId: string, images: GalleryImage[]): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  const maxCreatedAtMs = computeMaxCreatedAtMs(images);
  const record: RawGalleryCacheRecord = {
    campaignId,
    images: images.map((item) => ({
      ...item,
      createdAt: serializeTimestamp(item.createdAt),
    })),
    maxCreatedAtMs,
    savedAtMs: Date.now(),
  };
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_GALLERY, 'readwrite');
      tx.objectStore(STORE_GALLERY).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function removeGalleryImageFromCache(
  campaignId: string,
  imageId: string
): Promise<void> {
  const existing = await readGalleryCache(campaignId);
  if (!existing) return;
  const filtered = existing.images.filter((img) => img.id !== imageId);
  await writeGalleryCache(campaignId, filtered);
}

export async function clearCampaignLocalCache(campaignId: string): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([STORE_ENTRIES, STORE_GALLERY], 'readwrite');
      tx.objectStore(STORE_ENTRIES).delete(campaignId);
      tx.objectStore(STORE_GALLERY).delete(campaignId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
