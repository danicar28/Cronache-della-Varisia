import type { User } from 'firebase/auth';
import {
  Timestamp,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getCountFromServer,
  getDoc,
  getDocFromCache,
  getDocs,
  getDocsFromCache,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  updateDoc,
  where,
  writeBatch,
  type DocumentReference,
} from 'firebase/firestore';
import {
  db,
  formatFirestoreErrorMessage,
  handleFirestoreError,
  isFirestoreQuotaError,
  OperationType,
} from '../firebase';
import {
  FIELD_LIMITS,
  type Campaign,
  type CampaignBackupFile,
  type GalleryImage,
  type UserMembership,
  type WikiCategory,
  type WikiEntry,
} from '../types';
import { DEMO_DIARY_TEXT, DEMO_ENTRIES, generateInviteCode } from '../utils/campaignUtils';
import { areEntryNamesDuplicate, findDuplicateGroups } from '../utils/entryDedupe';
import {
  clearCampaignLocalCache,
  computeMaxCreatedAtMs,
  computeMaxUpdatedAtMs,
  readEntriesCache,
  readGalleryCache,
  removeEntryFromCache,
  removeGalleryImageFromCache,
  timestampToMillis,
  writeEntriesCache,
  writeGalleryCache,
} from './localCacheDb';

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
}

function makeDocId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return sanitizeId(`${prefix}_${Date.now()}_${rand}`);
}

function trimToMaxBytes(text: string, maxBytes: number): string {
  const sliced = text.slice(0, maxBytes);
  const encoder = new TextEncoder();
  if (encoder.encode(sliced).length <= maxBytes) {
    return sliced;
  }
  let end = sliced.length;
  while (end > 0 && encoder.encode(sliced.slice(0, end)).length > maxBytes) {
    end = Math.max(0, end - Math.max(1, Math.ceil((encoder.encode(sliced.slice(0, end)).length - maxBytes) / 2)));
  }
  return sliced.slice(0, end);
}

async function batchDeleteRefs(refs: DocumentReference[], pathForErrors: string): Promise<void> {
  for (let i = 0; i < refs.length; i += 400) {
    const slice = refs.slice(i, i + 400);
    const batch = writeBatch(db);
    for (const ref of slice) {
      batch.delete(ref);
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, pathForErrors);
    }
  }
}

function sortMembershipsDesc(items: UserMembership[]): UserMembership[] {
  return [...items].sort((a, b) => {
    const ta =
      a.joinedAt && typeof (a.joinedAt as { toMillis?: () => number }).toMillis === 'function'
        ? (a.joinedAt as { toMillis: () => number }).toMillis()
        : 0;
    const tb =
      b.joinedAt && typeof (b.joinedAt as { toMillis?: () => number }).toMillis === 'function'
        ? (b.joinedAt as { toMillis: () => number }).toMillis()
        : 0;
    return tb - ta;
  });
}

export async function fetchUserMembershipsOnce(uid: string): Promise<UserMembership[]> {
  try {
    const cached = await getDocsFromCache(collection(db, 'users', uid, 'memberships'));
    if (!cached.empty) {
      return sortMembershipsDesc(cached.docs.map((d) => d.data() as UserMembership));
    }
  } catch {
    // fallback to server
  }
  const snap = await getDocs(collection(db, 'users', uid, 'memberships'));
  const items = snap.docs.map((d) => d.data() as UserMembership);
  return sortMembershipsDesc(items);
}

export async function fetchCampaignOnce(campaignId: string): Promise<Campaign | null> {
  try {
    const cached = await getDocFromCache(doc(db, 'campaigns', campaignId));
    if (cached.exists()) {
      return { id: cached.id, ...(cached.data() as Omit<Campaign, 'id'>) };
    }
  } catch {
    // fallback to server
  }
  const snap = await getDoc(doc(db, 'campaigns', campaignId));
  if (!snap.exists()) return null;
  return { id: snap.id, ...(snap.data() as Omit<Campaign, 'id'>) };
}

export function pickPreferredCampaignId(memberships: UserMembership[]): string | null {
  if (memberships.length === 0) return null;
  const named = memberships.find(
    (m) => m.campaignName.trim().toLowerCase() !== 'cronache di golarion'
  );
  if (named) return named.campaignId;
  return memberships[memberships.length - 1]?.campaignId || memberships[0]?.campaignId || null;
}

export async function discoverAndRepairUserMemberships(user: User): Promise<UserMembership[]> {
  const q = query(collection(db, 'campaigns'), where('memberUids', 'array-contains', user.uid));
  const snap = await getDocs(q);
  if (snap.empty) return [];

  const repaired: UserMembership[] = [];
  for (const campDoc of snap.docs) {
    const data = campDoc.data() as {
      name?: string;
      ownerId?: string;
      joinedAt?: unknown;
    };
    const role: 'gm' | 'player' = data.ownerId === user.uid ? 'gm' : 'player';
    const membershipRef = doc(db, 'users', user.uid, 'memberships', campDoc.id);
    const existing = await getDoc(membershipRef).catch(() => null);
    if (!existing?.exists()) {
      const batch = writeBatch(db);
      batch.set(membershipRef, {
        campaignId: campDoc.id,
        campaignName: (data.name || 'Campagna PF2E').slice(0, FIELD_LIMITS.campaignNameMax),
        role,
        joinedAt: serverTimestamp(),
      });
      await batch.commit().catch(() => undefined);
    }
    repaired.push({
      campaignId: campDoc.id,
      campaignName: data.name || 'Campagna PF2E',
      role,
    });
  }
  return sortMembershipsDesc(repaired);
}

export async function deleteEmptyCronacheDrafts(
  user: User,
  memberships: UserMembership[],
  keepCampaignId: string
): Promise<number> {
  const candidates = memberships.filter(
    (m) =>
      m.campaignId !== keepCampaignId &&
      m.role === 'gm' &&
      m.campaignName.trim().toLowerCase() === 'cronache di golarion'
  );
  let deleted = 0;
  for (const m of candidates) {
    try {
      const campSnap = await getDoc(doc(db, 'campaigns', m.campaignId));
      if (!campSnap.exists()) {
        await deleteDoc(doc(db, 'users', user.uid, 'memberships', m.campaignId)).catch(() => undefined);
        deleted++;
        continue;
      }
      const data = campSnap.data() as { diaryText?: string; ownerId?: string };
      if (data.ownerId === user.uid && !(data.diaryText || '').trim()) {
        const entriesSnap = await getDocs(collection(db, 'campaigns', m.campaignId, 'entries'));
        if (entriesSnap.empty) {
          await deleteCampaign(user, m.campaignId);
          deleted++;
        }
      }
    } catch {
      // skip if unable to inspect or delete
    }
  }
  return deleted;
}

export function subscribeUserMemberships(
  uid: string,
  onData: (memberships: UserMembership[]) => void,
  onError?: (err: Error) => void
): () => void {
  const path = `users/${uid}/memberships`;
  return onSnapshot(
    collection(db, 'users', uid, 'memberships'),
    (snap) => {
      if (snap.empty && snap.metadata.fromCache) {
        return;
      }
      const items = snap.docs.map((d) => d.data() as UserMembership);
      onData(sortMembershipsDesc(items));
    },
    (err) => {
      if (isFirestoreQuotaError(err)) {
        console.warn(`Firestore quota reached (${path}):`, err.message);
      } else {
        console.error(`Firestore LIST error (${path}):`, err);
      }
      if (onError) {
        onError(err instanceof Error ? err : new Error(String(err)));
      } else {
        handleFirestoreError(err, OperationType.LIST, path);
      }
    }
  );
}

export function subscribeCampaign(
  campaignId: string,
  onData: (campaign: Campaign | null) => void,
  onError?: (err: Error) => void
): () => void {
  const path = `campaigns/${campaignId}`;
  return onSnapshot(
    doc(db, 'campaigns', campaignId),
    (snap) => {
      if (!snap.exists()) {
        onData(null);
        return;
      }
      onData({ id: snap.id, ...(snap.data() as Omit<Campaign, 'id'>) });
    },
    (err) => {
      if (isFirestoreQuotaError(err)) {
        console.warn(`Firestore quota reached (${path}):`, err.message);
      } else {
        console.error(`Firestore GET error (${path}):`, err);
      }
      if (onError) {
        onError(err instanceof Error ? err : new Error(String(err)));
      } else {
        handleFirestoreError(err, OperationType.GET, path);
      }
    }
  );
}

const activeEntriesSync = new Map<
  string,
  {
    remove: (id: string) => void;
    replace: (list: WikiEntry[]) => void;
  }
>();

const activeGallerySync = new Map<
  string,
  {
    remove: (id: string) => void;
    replace: (list: GalleryImage[]) => void;
  }
>();

export function subscribeEntries(
  campaignId: string,
  onData: (entries: WikiEntry[]) => void,
  onError?: (err: Error) => void
): () => void {
  const path = `campaigns/${campaignId}/entries`;
  let cancelled = false;
  let unsub: (() => void) | null = null;
  const entriesMap = new Map<string, WikiEntry>();

  const syncControl = {
    remove: (id: string) => {
      entriesMap.delete(id);
    },
    replace: (list: WikiEntry[]) => {
      entriesMap.clear();
      for (const item of list) {
        entriesMap.set(item.id, item);
      }
    },
  };
  activeEntriesSync.set(campaignId, syncControl);

  const handleErr = (err: unknown) => {
    if (cancelled) return;
    if (isFirestoreQuotaError(err)) {
      console.warn(`Firestore quota reached (${path}):`, err instanceof Error ? err.message : err);
    } else {
      console.error(`Firestore LIST error (${path}):`, err);
    }
    if (onError) {
      onError(err instanceof Error ? err : new Error(String(err)));
    } else {
      handleFirestoreError(err, OperationType.LIST, path);
    }
  };

  const startDeltaListener = (sinceMs: number) => {
    if (cancelled) return;
    const target =
      sinceMs > 0
        ? query(
            collection(db, 'campaigns', campaignId, 'entries'),
            where('updatedAt', '>', Timestamp.fromMillis(sinceMs))
          )
        : collection(db, 'campaigns', campaignId, 'entries');

    unsub = onSnapshot(
      target,
      (snap) => {
        if (cancelled) return;
        if (sinceMs > 0 && snap.empty) {
          return;
        }
        let changed = false;
        for (const d of snap.docs) {
          entriesMap.set(d.id, {
            id: d.id,
            ...(d.data() as Omit<WikiEntry, 'id'>),
          });
          changed = true;
        }
        if (changed || sinceMs === 0) {
          const list = Array.from(entriesMap.values());
          void writeEntriesCache(campaignId, list);
          onData(list);
        }
      },
      handleErr
    );
  };

  (async () => {
    try {
      const cached = await readEntriesCache(campaignId);
      if (cancelled) return;

      if (cached && cached.entries.length > 0) {
        for (const item of cached.entries) {
          entriesMap.set(item.id, item);
        }
        onData(cached.entries);
      }

      if (cached && cached.entries.length > 0 && cached.maxUpdatedAtMs > 0) {
        const countSnap = await getCountFromServer(
          collection(db, 'campaigns', campaignId, 'entries')
        );
        if (cancelled) return;
        const serverCount = countSnap.data().count;

        if (serverCount === cached.entries.length) {
          startDeltaListener(Math.max(0, cached.maxUpdatedAtMs - 2000));
          return;
        }
      }

      const fullSnap = await getDocs(collection(db, 'campaigns', campaignId, 'entries'));
      if (cancelled) return;

      entriesMap.clear();
      const list = fullSnap.docs.map((d) => {
        const item = { id: d.id, ...(d.data() as Omit<WikiEntry, 'id'>) };
        entriesMap.set(d.id, item);
        return item;
      });
      await writeEntriesCache(campaignId, list);
      if (cancelled) return;
      onData(list);

      const maxMs = computeMaxUpdatedAtMs(list);
      startDeltaListener(maxMs > 0 ? Math.max(0, maxMs - 2000) : 0);
    } catch (err) {
      handleErr(err);
    }
  })();

  return () => {
    cancelled = true;
    if (activeEntriesSync.get(campaignId) === syncControl) {
      activeEntriesSync.delete(campaignId);
    }
    if (unsub) {
      unsub();
      unsub = null;
    }
  };
}

export async function reconcileEntriesWithServer(
  campaignId: string,
  currentCount: number
): Promise<WikiEntry[] | null> {
  try {
    const countSnap = await getCountFromServer(collection(db, 'campaigns', campaignId, 'entries'));
    const serverCount = countSnap.data().count;
    if (serverCount === currentCount) {
      return null;
    }
    const fullSnap = await getDocs(collection(db, 'campaigns', campaignId, 'entries'));
    const list = fullSnap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<WikiEntry, 'id'>),
    }));
    await writeEntriesCache(campaignId, list);
    activeEntriesSync.get(campaignId)?.replace(list);
    return list;
  } catch {
    return null;
  }
}

function sortGalleryDesc(items: GalleryImage[]): GalleryImage[] {
  return [...items].sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt));
}

export function subscribeGallery(
  campaignId: string,
  onData: (images: GalleryImage[]) => void,
  onError?: (err: Error) => void
): () => void {
  const path = `campaigns/${campaignId}/gallery`;
  let cancelled = false;
  let unsub: (() => void) | null = null;
  const galleryMap = new Map<string, GalleryImage>();

  const syncControl = {
    remove: (id: string) => {
      galleryMap.delete(id);
    },
    replace: (list: GalleryImage[]) => {
      galleryMap.clear();
      for (const item of list) {
        galleryMap.set(item.id, item);
      }
    },
  };
  activeGallerySync.set(campaignId, syncControl);

  const handleErr = (err: unknown) => {
    if (cancelled) return;
    if (isFirestoreQuotaError(err)) {
      console.warn(`Firestore quota reached (${path}):`, err instanceof Error ? err.message : err);
    } else {
      console.error(`Firestore LIST error (${path}):`, err);
    }
    if (onError) {
      onError(err instanceof Error ? err : new Error(String(err)));
    } else {
      handleFirestoreError(err, OperationType.LIST, path);
    }
  };

  const startDeltaListener = (sinceMs: number) => {
    if (cancelled) return;
    const q =
      sinceMs > 0
        ? query(
            collection(db, 'campaigns', campaignId, 'gallery'),
            where('createdAt', '>', Timestamp.fromMillis(sinceMs)),
            orderBy('createdAt', 'desc')
          )
        : query(collection(db, 'campaigns', campaignId, 'gallery'), orderBy('createdAt', 'desc'));

    unsub = onSnapshot(
      q,
      (snap) => {
        if (cancelled) return;
        if (sinceMs > 0 && snap.empty) {
          return;
        }
        let changed = false;
        for (const d of snap.docs) {
          galleryMap.set(d.id, {
            id: d.id,
            ...(d.data() as Omit<GalleryImage, 'id'>),
          });
          changed = true;
        }
        if (changed || sinceMs === 0) {
          const list = sortGalleryDesc(Array.from(galleryMap.values()));
          void writeGalleryCache(campaignId, list);
          onData(list);
        }
      },
      handleErr
    );
  };

  (async () => {
    try {
      const cached = await readGalleryCache(campaignId);
      if (cancelled) return;

      if (cached && cached.images.length > 0) {
        for (const img of cached.images) {
          galleryMap.set(img.id, img);
        }
        onData(sortGalleryDesc(cached.images));
      }

      if (cached && cached.images.length > 0 && cached.maxCreatedAtMs > 0) {
        const countSnap = await getCountFromServer(
          collection(db, 'campaigns', campaignId, 'gallery')
        );
        if (cancelled) return;
        if (countSnap.data().count === cached.images.length) {
          startDeltaListener(Math.max(0, cached.maxCreatedAtMs - 2000));
          return;
        }
      }

      const fullSnap = await getDocs(
        query(collection(db, 'campaigns', campaignId, 'gallery'), orderBy('createdAt', 'desc'))
      );
      if (cancelled) return;

      galleryMap.clear();
      const list = fullSnap.docs.map((d) => {
        const img = { id: d.id, ...(d.data() as Omit<GalleryImage, 'id'>) };
        galleryMap.set(d.id, img);
        return img;
      });
      const sorted = sortGalleryDesc(list);
      await writeGalleryCache(campaignId, sorted);
      if (cancelled) return;
      onData(sorted);

      const maxMs = computeMaxCreatedAtMs(sorted);
      startDeltaListener(maxMs > 0 ? Math.max(0, maxMs - 2000) : 0);
    } catch (err) {
      handleErr(err);
    }
  })();

  return () => {
    cancelled = true;
    if (activeGallerySync.get(campaignId) === syncControl) {
      activeGallerySync.delete(campaignId);
    }
    if (unsub) {
      unsub();
      unsub = null;
    }
  };
}

export async function reconcileGalleryWithServer(
  campaignId: string,
  currentCount: number
): Promise<GalleryImage[] | null> {
  try {
    const countSnap = await getCountFromServer(collection(db, 'campaigns', campaignId, 'gallery'));
    if (countSnap.data().count === currentCount) {
      return null;
    }
    const fullSnap = await getDocs(
      query(collection(db, 'campaigns', campaignId, 'gallery'), orderBy('createdAt', 'desc'))
    );
    const list = sortGalleryDesc(
      fullSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<GalleryImage, 'id'>),
      }))
    );
    await writeGalleryCache(campaignId, list);
    activeGallerySync.get(campaignId)?.replace(list);
    return list;
  } catch {
    return null;
  }
}

export async function fetchGalleryOnce(campaignId: string): Promise<GalleryImage[]> {
  const cached = await readGalleryCache(campaignId);
  try {
    const countSnap = await getCountFromServer(collection(db, 'campaigns', campaignId, 'gallery'));
    if (cached && cached.images.length === countSnap.data().count) {
      return sortGalleryDesc(cached.images);
    }
    const fullSnap = await getDocs(
      query(collection(db, 'campaigns', campaignId, 'gallery'), orderBy('createdAt', 'desc'))
    );
    const list = sortGalleryDesc(
      fullSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<GalleryImage, 'id'>),
      }))
    );
    await writeGalleryCache(campaignId, list);
    return list;
  } catch {
    return cached ? sortGalleryDesc(cached.images) : [];
  }
}

export async function createCampaign(
  user: User,
  name: string,
  system = 'Pathfinder 2E'
): Promise<string> {
  const campaignId = makeDocId('camp');
  const inviteCode = generateInviteCode();
  const safeName = (name.trim() || 'Cronache di Golarion').slice(0, FIELD_LIMITS.campaignNameMax);
  const safeSystem = (system.trim() || 'Pathfinder 2E').slice(0, FIELD_LIMITS.systemMax);
  const displayName = (user.displayName || user.email?.split('@')[0] || 'Game Master').slice(0, 80);

  const batch = writeBatch(db);
  batch.set(doc(db, 'campaigns', campaignId), {
    name: safeName,
    system: safeSystem,
    diaryText: '',
    driveFileId: null,
    driveFileName: null,
    driveSyncedAt: null,
    ownerId: user.uid,
    inviteCode,
    memberUids: [user.uid],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  batch.set(doc(db, 'campaigns', campaignId, 'members', user.uid), {
    uid: user.uid,
    displayName,
    role: 'gm',
    inviteCode,
    campaignOwnerId: user.uid,
    joinedAt: serverTimestamp(),
  });

  batch.set(doc(db, 'users', user.uid, 'memberships', campaignId), {
    campaignId,
    campaignName: safeName,
    role: 'gm',
    joinedAt: serverTimestamp(),
  });

  batch.set(doc(db, 'campaignInvites', inviteCode), {
    campaignId,
    campaignName: safeName,
    ownerId: user.uid,
    createdAt: serverTimestamp(),
  });

  try {
    await batch.commit();
    return campaignId;
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `campaigns/${campaignId}`);
  }
}

export async function joinCampaignByInviteCode(user: User, rawCode: string): Promise<string> {
  const code = rawCode.trim().toUpperCase();
  if (!FIELD_LIMITS.inviteCodeRegex.test(code) || code.length < FIELD_LIMITS.inviteCodeMin) {
    throw new Error('Codice invito non valido.');
  }

  let inviteData: { campaignId: string; campaignName: string; ownerId: string } | null = null;
  try {
    const inviteSnap = await getDoc(doc(db, 'campaignInvites', code));
    if (!inviteSnap.exists()) {
      throw new Error('Codice invito inesistente o scaduto.');
    }
    inviteData = inviteSnap.data() as { campaignId: string; campaignName: string; ownerId: string };
  } catch (err) {
    if (err instanceof Error && err.message.includes('Codice invito')) {
      throw err;
    }
    if (isFirestoreQuotaError(err)) {
      throw new Error(formatFirestoreErrorMessage(err));
    }
    handleFirestoreError(err, OperationType.GET, `campaignInvites/${code}`);
  }

  const { campaignId, campaignName, ownerId } = inviteData;
  const memberRef = doc(db, 'campaigns', campaignId, 'members', user.uid);
  const membershipRef = doc(db, 'users', user.uid, 'memberships', campaignId);

  let existingMemberSnap;
  try {
    existingMemberSnap = await getDoc(memberRef);
  } catch (err) {
    if (isFirestoreQuotaError(err)) {
      throw new Error(formatFirestoreErrorMessage(err));
    }
    // If read failed unexpectedly while user is already the owner, return cleanly rather than attempting an illegal member overwrite
    if (ownerId === user.uid) {
      return campaignId;
    }
    handleFirestoreError(err, OperationType.GET, `campaigns/${campaignId}/members/${user.uid}`);
  }

  if (existingMemberSnap.exists()) {
    const membershipSnap = await getDoc(membershipRef).catch(() => null);
    if (!membershipSnap?.exists()) {
      const memberData = existingMemberSnap.data() as { role?: 'gm' | 'player' };
      const repairBatch = writeBatch(db);
      repairBatch.set(membershipRef, {
        campaignId,
        campaignName: campaignName.slice(0, FIELD_LIMITS.campaignNameMax),
        role: ownerId === user.uid || memberData?.role === 'gm' ? 'gm' : 'player',
        joinedAt: serverTimestamp(),
      });
      await repairBatch.commit().catch(() => undefined);
    }
    return campaignId;
  }

  const existingMembershipSnap = await getDoc(membershipRef).catch(() => null);
  const role: 'gm' | 'player' = ownerId === user.uid ? 'gm' : 'player';
  const displayName = (
    user.displayName ||
    user.email?.split('@')[0] ||
    (role === 'gm' ? 'Game Master' : 'Avventuriero')
  ).slice(0, 80);

  const batch = writeBatch(db);

  batch.set(memberRef, {
    uid: user.uid,
    displayName,
    role,
    inviteCode: code,
    campaignOwnerId: ownerId,
    joinedAt: serverTimestamp(),
  });

  if (existingMembershipSnap?.exists()) {
    batch.update(membershipRef, {
      campaignName: campaignName.slice(0, FIELD_LIMITS.campaignNameMax),
    });
  } else {
    batch.set(membershipRef, {
      campaignId,
      campaignName: campaignName.slice(0, FIELD_LIMITS.campaignNameMax),
      role,
      joinedAt: serverTimestamp(),
    });
  }

  batch.update(doc(db, 'campaigns', campaignId), {
    memberUids: arrayUnion(user.uid),
    updatedAt: serverTimestamp(),
  });

  try {
    await batch.commit();
    return campaignId;
  } catch (err) {
    if (isFirestoreQuotaError(err)) {
      throw new Error(formatFirestoreErrorMessage(err));
    }
    handleFirestoreError(err, OperationType.WRITE, `campaigns/${campaignId}/members/${user.uid}`);
  }
}

export async function updateCampaignDiary(
  campaignId: string,
  diaryText: string,
  driveMeta?: { fileId: string; fileName: string } | null
): Promise<void> {
  const safeDiary = trimToMaxBytes(diaryText, FIELD_LIMITS.diaryTextMax);
  const payload: Record<string, unknown> = {
    diaryText: safeDiary,
    updatedAt: serverTimestamp(),
  };

  if (driveMeta) {
    payload.driveFileId = sanitizeId(driveMeta.fileId);
    payload.driveFileName = driveMeta.fileName.slice(0, FIELD_LIMITS.driveFileNameMax);
    payload.driveSyncedAt = serverTimestamp();
  }

  try {
    await updateDoc(doc(db, 'campaigns', campaignId), payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `campaigns/${campaignId}`);
  }
}

export async function deleteCampaign(user: User, campaignId: string): Promise<void> {
  const campRef = doc(db, 'campaigns', campaignId);
  const membershipRef = doc(db, 'users', user.uid, 'memberships', campaignId);

  let campSnap;
  try {
    campSnap = await getDoc(campRef);
  } catch {
    // If campaign is already deleted or inaccessible, clean up own membership doc
    await deleteDoc(membershipRef).catch(() => undefined);
    return;
  }

  if (!campSnap.exists()) {
    await deleteDoc(membershipRef).catch(() => undefined);
    return;
  }

  const campData = campSnap.data() as { ownerId?: string; inviteCode?: string };
  if (campData.ownerId !== user.uid) {
    throw new Error('Solo il Game Master creatore può eliminare definitivamente questa campagna.');
  }

  // 1. Delete entries and gallery while campaign and membership still exist
  const [entriesSnap, gallerySnap, membersSnap] = await Promise.all([
    getDocs(collection(db, 'campaigns', campaignId, 'entries')),
    getDocs(collection(db, 'campaigns', campaignId, 'gallery')),
    getDocs(
      query(
        collection(db, 'campaigns', campaignId, 'members'),
        where('campaignOwnerId', '==', user.uid)
      )
    ),
  ]);

  if (!entriesSnap.empty) {
    await batchDeleteRefs(
      entriesSnap.docs.map((d) => d.ref),
      `campaigns/${campaignId}/entries`
    );
  }

  if (!gallerySnap.empty) {
    await batchDeleteRefs(
      gallerySnap.docs.map((d) => d.ref),
      `campaigns/${campaignId}/gallery`
    );
  }

  // 2. Delete invite doc if present
  if (campData.inviteCode) {
    try {
      await deleteDoc(doc(db, 'campaignInvites', campData.inviteCode));
    } catch {
      // Ignore if invite already removed
    }
  }

  // 3. Delete member docs (other members first, then own member doc) while campaign doc exists
  const otherMemberRefs = membersSnap.docs
    .filter((d) => d.id !== user.uid)
    .map((d) => d.ref);
  if (otherMemberRefs.length > 0) {
    await batchDeleteRefs(otherMemberRefs, `campaigns/${campaignId}/members`);
  }

  const selfMemberDoc = membersSnap.docs.find((d) => d.id === user.uid);
  if (selfMemberDoc) {
    try {
      await deleteDoc(selfMemberDoc.ref);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `campaigns/${campaignId}/members/${user.uid}`);
    }
  }

  // 4. Finally delete own membership pointer and the campaign document itself
  try {
    const finalBatch = writeBatch(db);
    finalBatch.delete(membershipRef);
    finalBatch.delete(campRef);
    await finalBatch.commit();
    await clearCampaignLocalCache(campaignId);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `campaigns/${campaignId}`);
  }
}

export async function leaveCampaign(user: User, campaignId: string): Promise<void> {
  try {
    await deleteDoc(doc(db, 'campaigns', campaignId, 'members', user.uid));
  } catch {
    // Campaign may already be deleted by GM; still remove local membership pointer
  }

  try {
    await deleteDoc(doc(db, 'users', user.uid, 'memberships', campaignId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `users/${user.uid}/memberships/${campaignId}`);
  }
}

export async function disconnectCampaignDrive(campaignId: string): Promise<void> {
  try {
    await updateDoc(doc(db, 'campaigns', campaignId), {
      driveFileId: null,
      driveFileName: null,
      driveSyncedAt: null,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `campaigns/${campaignId}`);
  }
}

export async function saveWikiEntry(
  campaignId: string,
  userUid: string,
  input: {
    category: WikiCategory;
    name: string;
    role: string;
    status: string;
    desc: string;
    order?: number | null;
    image?: string | null;
  },
  entryId?: string
): Promise<void> {
  const safeName = input.name.trim().slice(0, FIELD_LIMITS.entryNameMax);
  if (!safeName) throw new Error('Il nome è obbligatorio.');

  const safePayload = {
    category: input.category,
    name: safeName,
    role: input.role.trim().slice(0, FIELD_LIMITS.entryRoleMax),
    status: input.status.trim().slice(0, FIELD_LIMITS.entryStatusMax),
    desc: input.desc.trim().slice(0, FIELD_LIMITS.entryDescMax),
    order:
      input.category === 'timeline' && typeof input.order === 'number' && Number.isFinite(input.order)
        ? Math.max(0, Math.min(100000, Math.round(input.order)))
        : null,
    image:
      input.image && input.image.length <= FIELD_LIMITS.entryImageMax ? input.image : null,
  };

  if (entryId) {
    const path = `campaigns/${campaignId}/entries/${entryId}`;
    try {
      await updateDoc(doc(db, 'campaigns', campaignId, 'entries', entryId), {
        ...safePayload,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  } else {
    const newId = makeDocId(input.category);
    const path = `campaigns/${campaignId}/entries/${newId}`;
    try {
      const batch = writeBatch(db);
      batch.set(doc(db, 'campaigns', campaignId, 'entries', newId), {
        ...safePayload,
        createdBy: userUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  }
}

export async function batchAddWikiEntries(
  campaignId: string,
  userUid: string,
  entries: Array<{
    category: WikiCategory;
    name: string;
    role: string;
    status: string;
    desc: string;
    order?: number | null;
    image?: string | null;
  }>
): Promise<number> {
  if (entries.length === 0) return 0;

  let added = 0;
  for (let i = 0; i < entries.length; i += 400) {
    const slice = entries.slice(i, i + 400);
    const batch = writeBatch(db);
    for (const item of slice) {
      const safeName = item.name.trim().slice(0, FIELD_LIMITS.entryNameMax);
      if (!safeName) continue;
      const newId = makeDocId(item.category);
      batch.set(doc(db, 'campaigns', campaignId, 'entries', newId), {
        category: item.category,
        name: safeName,
        role: (item.role || '').trim().slice(0, FIELD_LIMITS.entryRoleMax),
        status: (item.status || '').trim().slice(0, FIELD_LIMITS.entryStatusMax),
        desc: (item.desc || '').trim().slice(0, FIELD_LIMITS.entryDescMax),
        order:
          item.category === 'timeline' && typeof item.order === 'number'
            ? Math.max(0, Math.min(100000, Math.round(item.order)))
            : null,
        image:
          item.image && item.image.length <= FIELD_LIMITS.entryImageMax ? item.image : null,
        createdBy: userUid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      added++;
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `campaigns/${campaignId}/entries`);
    }
  }
  return added;
}

export async function deleteWikiEntry(campaignId: string, entryId: string): Promise<void> {
  const path = `campaigns/${campaignId}/entries/${entryId}`;
  try {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'campaigns', campaignId, 'entries', entryId));
    batch.update(doc(db, 'campaigns', campaignId), { updatedAt: serverTimestamp() });
    await batch.commit();
    activeEntriesSync.get(campaignId)?.remove(entryId);
    await removeEntryFromCache(campaignId, entryId);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function addGalleryImage(
  campaignId: string,
  userUid: string,
  title: string,
  dataUrl: string
): Promise<void> {
  const newId = makeDocId('img');
  const path = `campaigns/${campaignId}/gallery/${newId}`;
  const safeTitle = (title.trim() || 'Mappa o Illustrazione').slice(0, FIELD_LIMITS.galleryTitleMax);
  if (dataUrl.length > FIELD_LIMITS.galleryDataUrlMax) {
    throw new Error('Immagine troppo pesante anche dopo la compressione.');
  }

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'campaigns', campaignId, 'gallery', newId), {
      title: safeTitle,
      dataUrl,
      createdBy: userUid,
      createdAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function batchAddGalleryImages(
  campaignId: string,
  userUid: string,
  images: Array<{ title: string; dataUrl: string }>
): Promise<number> {
  const valid = images.filter(
    (img) => img.dataUrl && img.dataUrl.length >= 10 && img.dataUrl.length <= FIELD_LIMITS.galleryDataUrlMax
  );
  if (valid.length === 0) return 0;

  let added = 0;
  for (let i = 0; i < valid.length; i += 15) {
    const slice = valid.slice(i, i + 15);
    const batch = writeBatch(db);
    for (const img of slice) {
      const newId = makeDocId('img');
      const safeTitle = (img.title.trim() || 'Mappa o Illustrazione').slice(
        0,
        FIELD_LIMITS.galleryTitleMax
      );
      batch.set(doc(db, 'campaigns', campaignId, 'gallery', newId), {
        title: safeTitle,
        dataUrl: img.dataUrl,
        createdBy: userUid,
        createdAt: serverTimestamp(),
      });
      added++;
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `campaigns/${campaignId}/gallery`);
    }
  }
  return added;
}

export async function deleteGalleryImage(campaignId: string, imageId: string): Promise<void> {
  const path = `campaigns/${campaignId}/gallery/${imageId}`;
  try {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'campaigns', campaignId, 'gallery', imageId));
    batch.update(doc(db, 'campaigns', campaignId), { updatedAt: serverTimestamp() });
    await batch.commit();
    activeGallerySync.get(campaignId)?.remove(imageId);
    await removeGalleryImageFromCache(campaignId, imageId);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function loadDemoIntoCampaign(
  campaignId: string,
  userUid: string,
  existingEntries: WikiEntry[]
): Promise<void> {
  await updateCampaignDiary(campaignId, DEMO_DIARY_TEXT);
  const existingNames = new Set(existingEntries.map((e) => e.name.trim().toLowerCase()));
  const missing = DEMO_ENTRIES.filter((d) => !existingNames.has(d.name.toLowerCase()));
  if (missing.length > 0) {
    await batchAddWikiEntries(campaignId, userUid, missing);
  }
}

const VALID_CATEGORIES = new Set<WikiCategory>([
  'npcs',
  'locations',
  'quests',
  'loot',
  'timeline',
  'party',
]);

export function parseCampaignBackupJson(rawText: string): CampaignBackupFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('Il file selezionato non è un JSON valido.');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Struttura del file di backup non valida.');
  }
  const obj = parsed as Partial<CampaignBackupFile>;
  if (!obj.campaign || typeof obj.campaign.name !== 'string' || !obj.campaign.name.trim()) {
    throw new Error('File di backup non riconosciuto: manca il nome della campagna.');
  }

  const cleanEntries: CampaignBackupFile['entries'] = Array.isArray(obj.entries)
    ? obj.entries
        .filter(
          (e) =>
            e &&
            typeof e.name === 'string' &&
            e.name.trim().length > 0 &&
            VALID_CATEGORIES.has(e.category)
        )
        .map((e) => ({
          category: e.category,
          name: e.name.trim().slice(0, FIELD_LIMITS.entryNameMax),
          role: typeof e.role === 'string' ? e.role.slice(0, FIELD_LIMITS.entryRoleMax) : '',
          status: typeof e.status === 'string' ? e.status.slice(0, FIELD_LIMITS.entryStatusMax) : '',
          desc: typeof e.desc === 'string' ? e.desc.slice(0, FIELD_LIMITS.entryDescMax) : '',
          order: typeof e.order === 'number' && Number.isFinite(e.order) ? e.order : null,
          image:
            typeof e.image === 'string' && e.image.length <= FIELD_LIMITS.entryImageMax
              ? e.image
              : null,
        }))
    : [];

  const cleanGallery: CampaignBackupFile['gallery'] = Array.isArray(obj.gallery)
    ? obj.gallery
        .filter(
          (img) =>
            img &&
            typeof img.dataUrl === 'string' &&
            img.dataUrl.length >= 10 &&
            img.dataUrl.length <= FIELD_LIMITS.galleryDataUrlMax
        )
        .map((img) => ({
          title:
            typeof img.title === 'string' && img.title.trim()
              ? img.title.trim().slice(0, FIELD_LIMITS.galleryTitleMax)
              : 'Mappa o Illustrazione',
          dataUrl: img.dataUrl,
        }))
    : [];

  return {
    format: 'cronache-golarion-backup-v1',
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : new Date().toISOString(),
    campaign: {
      name: obj.campaign.name.trim().slice(0, FIELD_LIMITS.campaignNameMax),
      system:
        typeof obj.campaign.system === 'string' && obj.campaign.system.trim()
          ? obj.campaign.system.trim().slice(0, FIELD_LIMITS.systemMax)
          : 'Pathfinder 2E',
      diaryText: typeof obj.campaign.diaryText === 'string' ? obj.campaign.diaryText : '',
      driveFileId:
        typeof obj.campaign.driveFileId === 'string' ? obj.campaign.driveFileId : null,
      driveFileName:
        typeof obj.campaign.driveFileName === 'string' ? obj.campaign.driveFileName : null,
    },
    entries: cleanEntries,
    gallery: cleanGallery,
  };
}

export async function restoreCampaignBackup(
  user: User,
  backup: CampaignBackupFile,
  options:
    | { mode: 'create' }
    | {
        mode: 'merge';
        campaignId: string;
        existingEntries: WikiEntry[];
        existingGallery: GalleryImage[];
      }
): Promise<{ campaignId: string; addedEntries: number; addedImages: number }> {
  let targetCampaignId: string;
  let entriesToAdd = backup.entries;
  let imagesToAdd = backup.gallery;

  if (options.mode === 'create') {
    targetCampaignId = await createCampaign(user, backup.campaign.name, backup.campaign.system);
    if (backup.campaign.diaryText.trim()) {
      await updateCampaignDiary(targetCampaignId, backup.campaign.diaryText);
    }
  } else {
    targetCampaignId = options.campaignId;
    if (backup.campaign.diaryText.trim()) {
      await updateCampaignDiary(targetCampaignId, backup.campaign.diaryText);
    }
    entriesToAdd = backup.entries.filter(
      (candidate) =>
        !options.existingEntries.some(
          (existing) =>
            existing.category === candidate.category &&
            areEntryNamesDuplicate(existing.name, candidate.name)
        )
    );
    const existingTitles = new Set(
      options.existingGallery.map((g) => g.title.trim().toLowerCase())
    );
    imagesToAdd = backup.gallery.filter(
      (g) => !existingTitles.has(g.title.trim().toLowerCase())
    );
  }

  const addedEntries = await batchAddWikiEntries(targetCampaignId, user.uid, entriesToAdd);
  const addedImages = await batchAddGalleryImages(targetCampaignId, user.uid, imagesToAdd);

  return { campaignId: targetCampaignId, addedEntries, addedImages };
}

export async function deduplicateWikiEntries(
  campaignId: string,
  allEntries: WikiEntry[],
  onlyCategory?: WikiCategory
): Promise<{ groupsCleaned: number; deletedCount: number; updatedEntries: WikiEntry[] }> {
  const targetPool = onlyCategory
    ? allEntries.filter((e) => e.category === onlyCategory)
    : allEntries;
  const groups = findDuplicateGroups(targetPool);
  if (groups.length === 0) {
    return { groupsCleaned: 0, deletedCount: 0, updatedEntries: allEntries };
  }

  const deletedIds = new Set<string>();
  const keeperReplacements = new Map<string, WikiEntry>();

  type BatchOp =
    | { type: 'update'; entry: WikiEntry; desc: string; role: string; status: string; image: string | null; order: number | null }
    | { type: 'delete'; entryId: string };

  const ops: BatchOp[] = [];
  for (const g of groups) {
    if (g.needsKeeperUpdate) {
      ops.push({
        type: 'update',
        entry: g.keeper,
        desc: g.mergedDesc,
        role: g.mergedRole,
        status: g.mergedStatus,
        image: g.mergedImage,
        order: g.mergedOrder,
      });
      keeperReplacements.set(g.keeper.id, {
        ...g.keeper,
        desc: g.mergedDesc,
        role: g.mergedRole,
        status: g.mergedStatus,
        image: g.mergedImage,
        order: g.mergedOrder,
      });
    }
    for (const dup of g.duplicates) {
      deletedIds.add(dup.id);
      ops.push({ type: 'delete', entryId: dup.id });
    }
  }

  // Execute in chunks of <= 350 ops, touching campaigns/{id}.updatedAt on the final batch
  for (let i = 0; i < ops.length; i += 350) {
    const slice = ops.slice(i, i + 350);
    const isLast = i + 350 >= ops.length;
    const batch = writeBatch(db);
    for (const op of slice) {
      if (op.type === 'update') {
        batch.update(doc(db, 'campaigns', campaignId, 'entries', op.entry.id), {
          desc: op.desc,
          role: op.role,
          status: op.status,
          image: op.image,
          order: op.order,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.delete(doc(db, 'campaigns', campaignId, 'entries', op.entryId));
      }
    }
    if (isLast) {
      batch.update(doc(db, 'campaigns', campaignId), { updatedAt: serverTimestamp() });
    }
    try {
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `campaigns/${campaignId}/entries`);
    }
  }

  const updatedEntries = allEntries
    .filter((e) => !deletedIds.has(e.id))
    .map((e) => keeperReplacements.get(e.id) || e);

  activeEntriesSync.get(campaignId)?.replace(updatedEntries);
  await writeEntriesCache(campaignId, updatedEntries);

  return {
    groupsCleaned: groups.length,
    deletedCount: deletedIds.size,
    updatedEntries,
  };
}
