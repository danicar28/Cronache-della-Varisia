import { FIELD_LIMITS, type WikiCategory, type WikiEntry } from '../types';
import { timestampToMillis } from '../services/localCacheDb';

const STOP_WORDS = new Set([
  'il',
  'lo',
  'la',
  'i',
  'gli',
  'le',
  'l',
  'un',
  'uno',
  'una',
  'del',
  'dello',
  'della',
  'dei',
  'degli',
  'delle',
  'dell',
  'al',
  'allo',
  'alla',
  'ai',
  'agli',
  'alle',
  'all',
  'di',
  'da',
  'in',
  'su',
  'per',
  'con',
  'tra',
  'fra',
  'a',
  'ad',
  'e',
  'ed',
  'the',
  'of',
  'and',
]);

const QUALIFIER_WORDS = new Set([
  're',
  'regina',
  'principe',
  'principessa',
  'barone',
  'baronessa',
  'conte',
  'contessa',
  'duca',
  'duchessa',
  'lord',
  'lady',
  'sir',
  'ser',
  'mastro',
  'maestro',
  'maestra',
  'capitano',
  'comandante',
  'tenente',
  'sergente',
  'guardia',
  'arcimago',
  'mago',
  'stregone',
  'sacerdote',
  'sacerdotessa',
  'padre',
  'madre',
  'fratello',
  'sorella',
  'fabbro',
  'mercante',
  'oste',
  'locanda',
  'taverna',
  'tempio',
  'chiesa',
  'castello',
  'torre',
  'fortezza',
  'rovine',
  'citta',
  'villaggio',
  'borgo',
  'porto',
  'bosco',
  'foresta',
  'caverna',
  'cripta',
  'grotta',
  'palazzo',
  'villa',
  'casa',
  'sessione',
  'capitolo',
  'episodio',
  'missione',
  'incarico',
  'quest',
  'oggetto',
  'spada',
  'lama',
  'anello',
  'amuleto',
  'pergamena',
  'pozione',
  'chiave',
  'diario',
  'lettera',
  'nota',
  'fazione',
  'gilda',
  'ordine',
  'gruppo',
  'party',
]);

export function normalizeEntryName(raw: string): string {
  return (raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`"]/g, ' ')
    .replace(/[^\p{L}\p{N}+]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function stripParenthetical(raw: string): string {
  return (raw || '').replace(/\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ');
}

export function canonicalTokens(raw: string): string[] {
  const cleaned = normalizeEntryName(stripParenthetical(raw));
  const tokens = cleaned.split(' ').filter(Boolean);
  const meaningful = tokens.filter((t) => !STOP_WORDS.has(t));
  return meaningful.length > 0 ? meaningful : tokens;
}

export function canonicalizeEntryName(raw: string): string {
  return canonicalTokens(raw).join(' ');
}

function extractNumericTokens(raw: string): string[] {
  const norm = normalizeEntryName(raw);
  const matches = norm.match(/\d+/g);
  return matches ? matches : [];
}

function haveConflictingNumbers(a: string, b: string): boolean {
  const numsA = extractNumericTokens(a);
  const numsB = extractNumericTokens(b);
  if (numsA.length === 0 && numsB.length === 0) return false;
  if (numsA.length !== numsB.length) return true;
  return numsA.some((val, idx) => val !== numsB[idx]);
}

function diceBigramsSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigramsA = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) || 0;
    if (count > 0) {
      bigramsA.set(bg, count - 1);
      hits++;
    }
  }
  return (2 * hits) / (a.length - 1 + (b.length - 1));
}

export function areEntryNamesDuplicate(nameA: string, nameB: string): boolean {
  const normA = normalizeEntryName(nameA);
  const normB = normalizeEntryName(nameB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  if (haveConflictingNumbers(nameA, nameB)) {
    return false;
  }

  const canonA = canonicalizeEntryName(nameA);
  const canonB = canonicalizeEntryName(nameB);
  if (!canonA || !canonB) return false;
  if (canonA === canonB) return true;

  const tokensA = canonicalTokens(nameA);
  const tokensB = canonicalTokens(nameB);
  const [shorter, longer] =
    tokensA.length <= tokensB.length ? [tokensA, tokensB] : [tokensB, tokensA];

  if (shorter.length >= 1 && shorter.length < longer.length) {
    const longerSet = new Set(longer);
    const allIncluded = shorter.every((t) => longerSet.has(t));
    if (allIncluded) {
      const shorterStr = shorter.join(' ');
      if (shorterStr.length >= 4) {
        const extraTokens = longer.filter((t) => !shorter.includes(t));
        const allExtraQualifiers = extraTokens.every((t) => QUALIFIER_WORDS.has(t));
        if (allExtraQualifiers) {
          return true;
        }
      }
    }
  }

  const minLen = Math.min(canonA.length, canonB.length);
  if (minLen >= 6 && diceBigramsSimilarity(canonA, canonB) >= 0.88) {
    return true;
  }

  return false;
}

export interface DuplicateGroup {
  category: WikiCategory;
  keeper: WikiEntry;
  duplicates: WikiEntry[];
  allEntries: WikiEntry[];
  mergedDesc: string;
  mergedRole: string;
  mergedStatus: string;
  mergedImage: string | null;
  mergedOrder: number | null;
  needsKeeperUpdate: boolean;
}

function scoreEntryRichness(entry: WikiEntry): number {
  let score = 0;
  if (entry.image) score += 10000;
  score += Math.min(5000, (entry.desc || '').trim().length);
  if ((entry.role || '').trim()) score += 150;
  if ((entry.status || '').trim()) score += 100;
  if (typeof entry.order === 'number') score += 20;
  return score;
}

function mergeDescriptions(keeperDesc: string, others: string[]): string {
  const base = (keeperDesc || '').trim();
  const seenNormalized = new Set<string>();
  const chunks: string[] = [];

  const pushChunk = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const norm = normalizeEntryName(trimmed);
    if (!norm) return;
    for (const existing of seenNormalized) {
      if (existing.includes(norm) || (norm.length > 20 && norm.includes(existing))) {
        return;
      }
    }
    seenNormalized.add(norm);
    chunks.push(trimmed);
  };

  for (const part of base.split(/\n{2,}/)) {
    pushChunk(part);
  }
  for (const other of others) {
    for (const part of (other || '').split(/\n{2,}/)) {
      pushChunk(part);
    }
  }

  return chunks.join('\n\n').slice(0, FIELD_LIMITS.entryDescMax);
}

export function findDuplicateGroups(entries: WikiEntry[]): DuplicateGroup[] {
  const byCategory = new Map<WikiCategory, WikiEntry[]>();
  for (const item of entries) {
    const list = byCategory.get(item.category) || [];
    list.push(item);
    byCategory.set(item.category, list);
  }

  const groups: DuplicateGroup[] = [];

  for (const [category, catEntries] of byCategory.entries()) {
    if (catEntries.length < 2) continue;

    // Fast exact-canonical bucket + pairwise similarity check via Union-Find
    const parent = catEntries.map((_, idx) => idx);
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const unite = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    for (let i = 0; i < catEntries.length; i++) {
      for (let j = i + 1; j < catEntries.length; j++) {
        if (find(i) === find(j)) continue;
        if (areEntryNamesDuplicate(catEntries[i].name, catEntries[j].name)) {
          unite(i, j);
        }
      }
    }

    const clusters = new Map<number, WikiEntry[]>();
    for (let i = 0; i < catEntries.length; i++) {
      const root = find(i);
      const bucket = clusters.get(root) || [];
      bucket.push(catEntries[i]);
      clusters.set(root, bucket);
    }

    for (const bucket of clusters.values()) {
      if (bucket.length < 2) continue;
      const sorted = [...bucket].sort((a, b) => {
        const diff = scoreEntryRichness(b) - scoreEntryRichness(a);
        if (diff !== 0) return diff;
        const ta = timestampToMillis(a.createdAt);
        const tb = timestampToMillis(b.createdAt);
        if (ta !== tb) return ta - tb;
        return a.id.localeCompare(b.id);
      });

      const keeper = sorted[0];
      const duplicates = sorted.slice(1);
      const mergedDesc = mergeDescriptions(
        keeper.desc || '',
        duplicates.map((d) => d.desc || '')
      );
      const mergedRole =
        (keeper.role || '').trim() ||
        duplicates.map((d) => (d.role || '').trim()).find(Boolean) ||
        '';
      const mergedStatus =
        (keeper.status || '').trim() ||
        duplicates.map((d) => (d.status || '').trim()).find(Boolean) ||
        '';
      const mergedImage =
        keeper.image || duplicates.map((d) => d.image).find(Boolean) || null;

      let mergedOrder: number | null = keeper.order ?? null;
      if (category === 'timeline') {
        const orders = sorted
          .map((item) => item.order)
          .filter((o): o is number => typeof o === 'number' && Number.isFinite(o));
        if (orders.length > 0) {
          mergedOrder = Math.min(...orders);
        }
      }

      const needsKeeperUpdate =
        mergedDesc !== (keeper.desc || '') ||
        mergedRole !== (keeper.role || '') ||
        mergedStatus !== (keeper.status || '') ||
        mergedImage !== (keeper.image ?? null) ||
        mergedOrder !== (keeper.order ?? null);

      groups.push({
        category,
        keeper,
        duplicates,
        allEntries: sorted,
        mergedDesc,
        mergedRole,
        mergedStatus,
        mergedImage,
        mergedOrder,
        needsKeeperUpdate,
      });
    }
  }

  return groups;
}

export function countDuplicateEntries(entries: WikiEntry[]): {
  groupCount: number;
  redundantCount: number;
  duplicateIds: Set<string>;
} {
  const groups = findDuplicateGroups(entries);
  const duplicateIds = new Set<string>();
  let redundantCount = 0;
  for (const g of groups) {
    redundantCount += g.duplicates.length;
    for (const item of g.allEntries) {
      duplicateIds.add(item.id);
    }
  }
  return {
    groupCount: groups.length,
    redundantCount,
    duplicateIds,
  };
}
