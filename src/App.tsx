import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  BookOpen,
  ChevronsUpDown,
  Clock,
  Coins,
  FolderSync,
  Images,
  LogOut,
  Map as MapIcon,
  MapPin,
  Menu,
  Pause,
  Play,
  ScrollText,
  Sparkles,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { BardoView } from './components/BardoView';
import { CampaignModal } from './components/CampaignModal';
import { DiarioView } from './components/DiarioView';
import { EditDiaryModal } from './components/EditDiaryModal';
import { EntryModal } from './components/EntryModal';
import { GalleryView } from './components/GalleryView';
import { ImportModal } from './components/ImportModal';
import { LoginScreen } from './components/LoginScreen';
import { MapsView } from './components/MapsView';
import { PWAInstallButton } from './components/PWAInstallButton';
import { TimelineView } from './components/TimelineView';
import { WikiSectionView } from './components/WikiSectionView';
import {
  authorizeGoogleDrive,
  checkRedirectSignIn,
  formatFirestoreErrorMessage,
  getAccessToken,
  googleSignIn,
  googleSignInWithRedirect,
  isFirestoreQuotaError,
  logout,
  subscribeToAuth,
  testConnection,
} from './firebase';
import {
  addGalleryImage,
  batchAddGalleryImages,
  batchAddWikiEntries,
  createCampaign,
  deduplicateWikiEntries,
  deleteCampaign,
  deleteEmptyCronacheDrafts,
  deleteGalleryImage,
  deleteWikiEntry,
  disconnectCampaignDrive,
  discoverAndRepairUserMemberships,
  fetchCampaignOnce,
  fetchGalleryOnce,
  fetchUserMembershipsOnce,
  joinCampaignByInviteCode,
  leaveCampaign,
  loadDemoIntoCampaign,
  pickPreferredCampaignId,
  reconcileEntriesWithServer,
  reconcileGalleryWithServer,
  restoreCampaignBackup,
  saveWikiEntry,
  subscribeCampaign,
  subscribeEntries,
  subscribeGallery,
  subscribeUserMemberships,
  updateCampaignDiary,
} from './services/campaignService';
import { timestampToMillis } from './services/localCacheDb';
import { DriveAuthExpiredError, fetchDriveDocumentContent } from './services/driveService';
import {
  CATEGORY_CONFIG,
  type BardVoice,
  type Campaign,
  type CampaignBackupFile,
  type ChatMessage,
  type GalleryImage,
  type NavTab,
  type UserMembership,
  type WikiCategory,
  type WikiEntry,
} from './types';
import {
  compressImageFile,
  DEMO_DIARY_TEXT,
  DEMO_ENTRIES,
  parseSessions,
  splitTextIntoChunks,
} from './utils/campaignUtils';
import {
  areEntryNamesDuplicate,
  countDuplicateEntries,
  findDuplicateGroups,
} from './utils/entryDedupe';

interface ToastState {
  message: string;
  tone: 'info' | 'success' | 'error';
}

async function postApiWithSessionRecovery(url: string, body: unknown): Promise<Response> {
  const send = () =>
    fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  let res = await send();
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (res.redirected || ct.includes('text/html')) {
    await fetch('/api/health', {
      credentials: 'same-origin',
      cache: 'no-store',
    }).catch(() => undefined);
    res = await send();
  }
  return res;
}

async function safeReadJsonResponse<T>(res: Response): Promise<T> {
  const raw = await res.text();
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    if (res.status === 504 || res.status === 502 || res.status === 503) {
      throw new Error(
        `Il server AI ha impiegato troppo tempo o è momentaneamente sovraccarico (HTTP ${res.status}). Riprova tra qualche istante.`
      );
    }
    const lower = trimmed.toLowerCase();
    if (lower.startsWith('<!doctype') || lower.startsWith('<html') || lower.startsWith('<')) {
      const titleMatch = trimmed.match(/<title[^>]*>([^<]{1,80})<\/title>/i);
      const titleInfo = titleMatch?.[1]?.trim() ? ` · ${titleMatch[1].trim()}` : '';
      throw new Error(
        `La sessione di anteprima ha restituito una pagina HTML (HTTP ${res.status}${titleInfo}). Ricarica la pagina e riprova.`
      );
    }
    throw new Error(
      trimmed && trimmed.length < 200
        ? trimmed
        : `Risposta incompleta o non valida dal server (HTTP ${res.status}). Riprova tra qualche istante.`
    );
  }
}

interface LocalCampaignSnapshot {
  memberships?: UserMembership[];
  campaign?: Campaign | null;
  entries?: WikiEntry[];
}

function readLocalCampaignSnapshot(uid: string): LocalCampaignSnapshot | null {
  try {
    const raw = localStorage.getItem(`pf2e_snapshot_${uid}`);
    if (!raw) return null;
    return JSON.parse(raw) as LocalCampaignSnapshot;
  } catch {
    return null;
  }
}

function writeLocalCampaignSnapshot(uid: string, patch: LocalCampaignSnapshot): void {
  try {
    const prev = readLocalCampaignSnapshot(uid) || {};
    const next: LocalCampaignSnapshot = { ...prev, ...patch };
    localStorage.setItem(`pf2e_snapshot_${uid}`, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
}

export default function App() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [pendingInviteCode, setPendingInviteCode] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('join')?.trim().toUpperCase();
    if (fromUrl) {
      sessionStorage.setItem('pf2e_pending_invite', fromUrl);
      return fromUrl;
    }
    return sessionStorage.getItem('pf2e_pending_invite')?.trim().toUpperCase() || null;
  });

  const [memberships, setMemberships] = useState<UserMembership[]>([]);
  const [membershipsLoaded, setMembershipsLoaded] = useState(false);
  const [activeCampaignId, setActiveCampaignId] = useState<string | null>(() =>
    localStorage.getItem('pf2e_active_campaign')
  );
  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [campaignMissing, setCampaignMissing] = useState(false);
  const [campaignLoadError, setCampaignLoadError] = useState<string | null>(null);
  const [campaignLoadStalled, setCampaignLoadStalled] = useState(false);
  const [offlineCacheBanner, setOfflineCacheBanner] = useState<string | null>(null);
  const [loadRetryNonce, setLoadRetryNonce] = useState(0);
  const [entries, setEntries] = useState<WikiEntry[]>([]);
  const [gallery, setGallery] = useState<GalleryImage[]>([]);

  const [activeTab, setActiveTab] = useState<NavTab>('bardo');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);

  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatDraftInput, setChatDraftInput] = useState('');
  const [selectedVoice, setSelectedVoice] = useState<BardVoice>('Charon');
  const [loadingAudioId, setLoadingAudioId] = useState<string | null>(null);
  const [playingAudioId, setPlayingAudioId] = useState<string | null>(null);
  const [activeAudioChunk, setActiveAudioChunk] = useState<{
    msgId: string;
    index: number;
    total: number;
  } | null>(null);
  const [audioResume, setAudioResume] = useState<{
    msgId: string;
    voice: BardVoice;
    chunkIndex: number;
    totalChunks: number;
    currentTime: number;
    interrupted?: boolean;
  } | null>(null);
  const [isAsking, setIsAsking] = useState(false);
  const [isExtracting, setIsExtracting] = useState(false);
  const [extractProgress, setExtractProgress] = useState<{
    current: number;
    total: number;
    added: number;
  } | null>(null);
  const [isSyncingDrive, setIsSyncingDrive] = useState(false);
  const [isUploadingGallery, setIsUploadingGallery] = useState(false);
  const [isCleaningDrafts, setIsCleaningDrafts] = useState(false);
  const [isDeduplicating, setIsDeduplicating] = useState(false);
  const [galleryActivatedCampaignId, setGalleryActivatedCampaignId] = useState<string | null>(null);

  const [importOpen, setImportOpen] = useState(false);
  const [editDiaryOpen, setEditDiaryOpen] = useState(false);
  const [campaignModalOpen, setCampaignModalOpen] = useState(false);
  const [entryModalState, setEntryModalState] = useState<{
    open: boolean;
    category: WikiCategory;
    entry: WikiEntry | null;
  }>({ open: false, category: 'npcs', entry: null });

  const repairCheckedRef = useRef(false);
  const joiningInviteRef = useRef(false);
  const entriesCountRef = useRef(0);
  const galleryCountRef = useRef(0);
  const galleryActivatedRef = useRef<string | null>(null);
  const lastCampaignUpdatedAtMsRef = useRef<{ campaignId: string; ms: number } | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioCacheRef = useRef<Map<string, string>>(new Map());
  const inflightAudioRef = useRef<Map<string, Promise<string>>>(new Map());
  const prefetchTimerRef = useRef<number | null>(null);
  const activeAudioMetaRef = useRef<{
    msgId: string;
    voice: BardVoice;
    chunkIndex: number;
    totalChunks: number;
  } | null>(null);
  const playSessionRef = useRef(0);

  const showToast = (message: string, tone: ToastState['tone'] = 'info') => {
    const cleanMessage = message.trim().startsWith('{')
      ? formatFirestoreErrorMessage(message)
      : message;
    setToast({ message: cleanMessage, tone });
  };

  const clearPrefetchTimer = () => {
    if (prefetchTimerRef.current !== null) {
      window.clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
  };

  const stopBardoAudio = (preserveCheckpoint = false) => {
    playSessionRef.current += 1;
    clearPrefetchTimer();
    const meta = activeAudioMetaRef.current;
    const activeEl = audioRef.current;
    if (preserveCheckpoint && meta && activeEl) {
      const time = Math.max(0, activeEl.currentTime || 0);
      setAudioResume({
        msgId: meta.msgId,
        voice: meta.voice,
        chunkIndex: meta.chunkIndex,
        totalChunks: meta.totalChunks,
        currentTime: time,
        interrupted: false,
      });
    } else if (!preserveCheckpoint) {
      setAudioResume(null);
    }
    if (activeEl) {
      activeEl.pause();
      activeEl.currentTime = 0;
      audioRef.current = null;
    }
    activeAudioMetaRef.current = null;
    setActiveAudioChunk(null);
    setPlayingAudioId(null);
  };

  const clearBardoAudioCache = () => {
    stopBardoAudio(false);
    inflightAudioRef.current.clear();
    for (const url of audioCacheRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    audioCacheRef.current.clear();
  };

  useEffect(() => {
    return () => {
      playSessionRef.current += 1;
      clearPrefetchTimer();
      inflightAudioRef.current.clear();
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
      for (const url of audioCacheRef.current.values()) {
        URL.revokeObjectURL(url);
      }
      audioCacheRef.current.clear();
    };
  }, []);

  const splitSpeechChunks = (rawText: string, maxLen = 2100): string[] => {
    const cleaned = rawText
      .replace(/<\/?u>/gi, '')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*[-*•]\s+/gm, '')
      .replace(/^\s*>\s+/gm, '')
      .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/\*([^*\n]+)\*/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/\n{2,}/g, '. ')
      .replace(/\n/g, ', ')
      .replace(/\s{2,}/g, ' ')
      .trim();

    if (!cleaned) return [];
    const chunks: string[] = [];
    let remaining = cleaned;
    while (remaining.length > 0 && chunks.length < 4) {
      if (remaining.length <= maxLen) {
        chunks.push(remaining);
        break;
      }
      const slice = remaining.slice(0, maxLen);
      const lastBreak = Math.max(
        slice.lastIndexOf('. '),
        slice.lastIndexOf('! '),
        slice.lastIndexOf('? '),
        slice.lastIndexOf('; ')
      );
      const cutIdx = lastBreak > 500 ? lastBreak + 1 : maxLen;
      chunks.push(remaining.slice(0, cutIdx).trim());
      remaining = remaining.slice(cutIdx).trim();
    }
    return chunks.filter(Boolean);
  };

  const fetchSpeechChunkUrl = async (
    chunkText: string,
    voice: BardVoice,
    cacheKey: string,
    sessionId: number
  ): Promise<string> => {
    const cached = audioCacheRef.current.get(cacheKey);
    if (cached) return cached;

    const existingPromise = inflightAudioRef.current.get(cacheKey);
    if (existingPromise) return existingPromise;

    const promise = (async () => {
      let attempt = 0;
      while (attempt < 2) {
        attempt += 1;
        const res = await postApiWithSessionRecovery('/api/bardo/speak', {
          text: chunkText,
          voiceName: voice,
        });

        if (res.status === 429 && attempt === 1) {
          await new Promise((r) => window.setTimeout(r, 5000));
          if (playSessionRef.current !== sessionId) {
            throw new Error('Riproduzione annullata.');
          }
          continue;
        }

        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (!res.ok || ct.includes('application/json')) {
          const errData = await safeReadJsonResponse<{ error?: string }>(res);
          throw new Error(
            errData.error || `Impossibile generare la voce del Bardo (HTTP ${res.status}).`
          );
        }
        if (ct.includes('text/html')) {
          throw new Error(
            'La sessione di anteprima ha restituito una pagina HTML invece dell’audio. Ricarica la pagina e riprova.'
          );
        }

        const blob = await res.blob();
        if (blob.size < 44) {
          throw new Error(`Audio vuoto o non valido ricevuto dal server (HTTP ${res.status}).`);
        }
        const url = URL.createObjectURL(blob);
        audioCacheRef.current.set(cacheKey, url);
        return url;
      }
      throw new Error('Limite temporaneo di richieste audio raggiunto. Attendi qualche secondo e riprova.');
    })().finally(() => {
      inflightAudioRef.current.delete(cacheKey);
    });

    inflightAudioRef.current.set(cacheKey, promise);
    return promise;
  };

  const handleToggleSpeak = async (msg: ChatMessage, forceRestart = false) => {
    if (!forceRestart && playingAudioId === msg.id) {
      stopBardoAudio(true);
      return;
    }
    if (loadingAudioId) return;

    const voice = selectedVoice;
    const chunks = splitSpeechChunks(msg.content);
    if (chunks.length === 0) {
      showToast('Nessun testo leggibile in questo messaggio.', 'error');
      return;
    }

    const canResume =
      !forceRestart &&
      audioResume &&
      audioResume.msgId === msg.id &&
      audioResume.voice === voice;

    const startIndex = canResume
      ? Math.min(Math.max(0, audioResume.chunkIndex), chunks.length - 1)
      : 0;
    const startTime = canResume ? Math.max(0, audioResume.currentTime) : 0;

    stopBardoAudio(false);
    const sessionId = playSessionRef.current;

    const playChunk = async (index: number, seekTime = 0) => {
      if (playSessionRef.current !== sessionId) return;
      clearPrefetchTimer();

      const cacheKey = `${msg.id}:${voice}:${index}`;
      setLoadingAudioId(msg.id);

      let audioUrl: string;
      try {
        audioUrl = await fetchSpeechChunkUrl(chunks[index], voice, cacheKey, sessionId);
      } catch (err) {
        if (playSessionRef.current === sessionId) {
          activeAudioMetaRef.current = null;
          setActiveAudioChunk(null);
          setPlayingAudioId(null);
          setAudioResume({
            msgId: msg.id,
            voice,
            chunkIndex: index,
            totalChunks: chunks.length,
            currentTime: seekTime,
            interrupted: true,
          });
          showToast(
            `${
              err instanceof Error ? err.message : 'Errore durante la sintesi vocale.'
            } Clicca «Riprendi» per continuare da questo punto.`,
            'error'
          );
        }
        return;
      } finally {
        setLoadingAudioId(null);
      }

      if (playSessionRef.current !== sessionId) return;

      // Delay prefetch of next chunk by 15s while current audio plays to avoid RPM bursts
      if (index + 1 < chunks.length) {
        const nextKey = `${msg.id}:${voice}:${index + 1}`;
        if (!audioCacheRef.current.has(nextKey)) {
          prefetchTimerRef.current = window.setTimeout(() => {
            if (playSessionRef.current !== sessionId) return;
            fetchSpeechChunkUrl(chunks[index + 1], voice, nextKey, sessionId).catch(
              () => undefined
            );
          }, 15000);
        }
      }

      const audio = new Audio(audioUrl);
      audioRef.current = audio;
      activeAudioMetaRef.current = {
        msgId: msg.id,
        voice,
        chunkIndex: index,
        totalChunks: chunks.length,
      };
      setActiveAudioChunk({ msgId: msg.id, index, total: chunks.length });
      setPlayingAudioId(msg.id);

      if (seekTime > 0) {
        const applySeek = () => {
          if (Number.isFinite(audio.duration) && seekTime < audio.duration - 0.5) {
            audio.currentTime = seekTime;
          } else if (!Number.isFinite(audio.duration)) {
            audio.currentTime = seekTime;
          }
        };
        if (audio.readyState >= 1) {
          applySeek();
        } else {
          audio.addEventListener('loadedmetadata', applySeek, { once: true });
        }
      }

      audio.onended = () => {
        if (playSessionRef.current !== sessionId) return;
        if (index + 1 < chunks.length) {
          void playChunk(index + 1, 0);
        } else {
          if (audioRef.current === audio) {
            audioRef.current = null;
          }
          activeAudioMetaRef.current = null;
          setActiveAudioChunk(null);
          setPlayingAudioId(null);
          setAudioResume(null);
        }
      };
      audio.onerror = () => {
        const savedTime = Math.max(0, audio.currentTime || seekTime || 0);
        if (audioRef.current === audio) {
          audioRef.current = null;
          activeAudioMetaRef.current = null;
          setActiveAudioChunk(null);
          setPlayingAudioId(null);
        }
        if (playSessionRef.current === sessionId) {
          setAudioResume({
            msgId: msg.id,
            voice,
            chunkIndex: index,
            totalChunks: chunks.length,
            currentTime: savedTime,
            interrupted: true,
          });
          showToast(
            'Impossibile riprodurre questo segmento audio. Clicca «Riprendi» per riprovare da qui.',
            'error'
          );
        }
      };
      try {
        await audio.play();
      } catch {
        stopBardoAudio(true);
        showToast('Riproduzione bloccata dal browser. Clicca «Riprendi» per continuare.', 'error');
      }
    };

    await playChunk(startIndex, startTime);
  };

  useEffect(() => {
    testConnection();
    checkRedirectSignIn();
    const unsub = subscribeToAuth((nextUser, hasToken) => {
      setUser(nextUser);
      setAccessToken(hasToken ? getAccessToken() : null);
      setAuthReady(true);
      if (!nextUser) {
        setMemberships([]);
        setMembershipsLoaded(false);
        setCampaign(null);
        setEntries([]);
        setGallery([]);
        setChatMessages([]);
        setChatDraftInput('');
        clearBardoAudioCache();
        repairCheckedRef.current = false;
      }
    });
    return unsub;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isMemberOfActiveCampaign = Boolean(
    activeCampaignId && memberships.some((m) => m.campaignId === activeCampaignId)
  );

  // Subscribe to user's campaigns
  useEffect(() => {
    if (!user) return;
    setCampaignLoadError(null);
    const unsub = subscribeUserMemberships(
      user.uid,
      (list) => {
        setCampaignLoadError(null);
        setOfflineCacheBanner(null);
        setMemberships(list);
        setMembershipsLoaded(true);
        writeLocalCampaignSnapshot(user.uid, { memberships: list });
      },
      (err) => {
        if (isFirestoreQuotaError(err)) {
          const cached = readLocalCampaignSnapshot(user.uid);
          if (cached?.campaign) {
            if (cached.memberships?.length) {
              setMemberships(cached.memberships);
            }
            setActiveCampaignId(cached.campaign.id);
            setCampaign(cached.campaign);
            setEntries(cached.entries || []);
            setMembershipsLoaded(true);
            setCampaignLoadError(null);
            setOfflineCacheBanner(
              'Modalità lettura locale: la quota giornaliera gratuita di Firestore è stata raggiunta oggi. Puoi consultare diario, schede e usare il Bardo AI; la sincronizzazione riprenderà al reset giornaliero.'
            );
            return;
          }
        }
        setCampaignLoadError(formatFirestoreErrorMessage(err));
        setMembershipsLoaded(true);
      }
    );
    return unsub;
  }, [user, loadRetryNonce]);

  // Handle pending invite code, membership repair, and preferred campaign selection (never auto-create duplicates)
  useEffect(() => {
    if (!user || !membershipsLoaded) return;

    const handleMembershipFlow = async () => {
      if (joiningInviteRef.current) return;

      if (pendingInviteCode) {
        const code = pendingInviteCode;
        joiningInviteRef.current = true;
        try {
          const joinedId = await joinCampaignByInviteCode(user, code);
          setCampaignMissing(false);
          setActiveCampaignId(joinedId);
          localStorage.setItem('pf2e_active_campaign', joinedId);
          window.history.replaceState({}, '', window.location.pathname);
          showToast('Sei entrato nella campagna del gruppo.', 'success');
        } catch (err) {
          showToast(
            err instanceof Error ? err.message : 'Codice invito non valido.',
            'error'
          );
        } finally {
          sessionStorage.removeItem('pf2e_pending_invite');
          setPendingInviteCode(null);
          joiningInviteRef.current = false;
        }
        return;
      }

      if (
        memberships.length === 0 &&
        !repairCheckedRef.current &&
        !joiningInviteRef.current &&
        !campaignLoadError &&
        !offlineCacheBanner
      ) {
        repairCheckedRef.current = true;
        try {
          const recovered = await discoverAndRepairUserMemberships(user);
          if (recovered.length > 0) {
            setMemberships(recovered);
            const preferredId = pickPreferredCampaignId(recovered);
            if (preferredId) {
              setCampaignMissing(false);
              setActiveCampaignId(preferredId);
              localStorage.setItem('pf2e_active_campaign', preferredId);
            }
          }
        } catch (err) {
          if (!isFirestoreQuotaError(err)) {
            console.warn('Verifica campagne esistenti non riuscita:', formatFirestoreErrorMessage(err));
          }
        }
        return;
      }

      if (memberships.length > 0) {
        const valid = memberships.some((m) => m.campaignId === activeCampaignId);
        if (!valid) {
          const preferredId = pickPreferredCampaignId(memberships);
          if (preferredId) {
            setCampaignMissing(false);
            setActiveCampaignId(preferredId);
            localStorage.setItem('pf2e_active_campaign', preferredId);
          }
        }
      }
    };

    handleMembershipFlow();
  }, [
    user,
    membershipsLoaded,
    memberships,
    activeCampaignId,
    pendingInviteCode,
    campaignLoadError,
    offlineCacheBanner,
  ]);

  useEffect(() => {
    entriesCountRef.current = entries.length;
  }, [entries.length]);

  useEffect(() => {
    galleryCountRef.current = gallery.length;
  }, [gallery.length]);

  useEffect(() => {
    galleryActivatedRef.current = galleryActivatedCampaignId;
  }, [galleryActivatedCampaignId]);

  useEffect(() => {
    if (activeTab === 'gallery' && activeCampaignId && isMemberOfActiveCampaign) {
      setGalleryActivatedCampaignId(activeCampaignId);
    }
  }, [activeTab, activeCampaignId, isMemberOfActiveCampaign]);

  useEffect(() => {
    setGallery([]);
    lastCampaignUpdatedAtMsRef.current = null;
    if (activeTab !== 'gallery') {
      setGalleryActivatedCampaignId(null);
    } else if (activeCampaignId) {
      setGalleryActivatedCampaignId(activeCampaignId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCampaignId]);

  // Subscribe to active campaign and delta-synced entries only after verified membership
  useEffect(() => {
    if (!user || !membershipsLoaded || !activeCampaignId || !isMemberOfActiveCampaign) return;

    setCampaignMissing(false);
    setCampaignLoadError(null);

    const unsubCamp = subscribeCampaign(
      activeCampaignId,
      (nextCamp) => {
        setCampaignLoadError(null);
        setOfflineCacheBanner(null);
        if (!nextCamp) {
          setCampaign(null);
          setCampaignMissing(true);
        } else {
          setCampaignMissing(false);
          setCampaignLoadStalled(false);
          setCampaign(nextCamp);
          writeLocalCampaignSnapshot(user.uid, { campaign: nextCamp });

          const nextUpdatedMs = timestampToMillis(nextCamp.updatedAt);
          const prevMeta = lastCampaignUpdatedAtMsRef.current;
          if (prevMeta && prevMeta.campaignId === nextCamp.id && nextUpdatedMs > prevMeta.ms) {
            void reconcileEntriesWithServer(nextCamp.id, entriesCountRef.current).then((list) => {
              if (list) setEntries(list);
            });
            if (galleryActivatedRef.current === nextCamp.id) {
              void reconcileGalleryWithServer(nextCamp.id, galleryCountRef.current).then((list) => {
                if (list) setGallery(list);
              });
            }
          }
          lastCampaignUpdatedAtMsRef.current = { campaignId: nextCamp.id, ms: nextUpdatedMs };
        }
      },
      (err) => {
        if (isFirestoreQuotaError(err)) {
          const cached = readLocalCampaignSnapshot(user.uid);
          if (cached?.campaign && cached.campaign.id === activeCampaignId) {
            setCampaign(cached.campaign);
            setEntries(cached.entries || []);
            setCampaignLoadError(null);
            setOfflineCacheBanner(
              'Modalità lettura locale: la quota giornaliera gratuita di Firestore è stata raggiunta oggi. Puoi consultare diario, schede e usare il Bardo AI.'
            );
            return;
          }
        }
        setCampaignLoadError(formatFirestoreErrorMessage(err));
      }
    );
    const unsubEntries = subscribeEntries(
      activeCampaignId,
      (list) => {
        setEntries(list);
        writeLocalCampaignSnapshot(user.uid, { entries: list });
      },
      (err) => {
        console.warn('Errore caricamento schede wiki:', formatFirestoreErrorMessage(err));
      }
    );
    return () => {
      unsubCamp();
      unsubEntries();
    };
  }, [user, membershipsLoaded, isMemberOfActiveCampaign, activeCampaignId, loadRetryNonce]);

  // Lazy-subscribe to Gallery only when the user actually opens the Galleria tab
  useEffect(() => {
    if (
      !user ||
      !membershipsLoaded ||
      !activeCampaignId ||
      !isMemberOfActiveCampaign ||
      galleryActivatedCampaignId !== activeCampaignId
    ) {
      return;
    }
    const unsubGallery = subscribeGallery(activeCampaignId, setGallery, (err) => {
      console.warn('Errore caricamento galleria:', formatFirestoreErrorMessage(err));
    });
    return () => {
      unsubGallery();
    };
  }, [
    user,
    membershipsLoaded,
    isMemberOfActiveCampaign,
    activeCampaignId,
    galleryActivatedCampaignId,
    loadRetryNonce,
  ]);

  // Watchdog & one-shot fallback if Firestore real-time stream stalls (never fires when already errored)
  useEffect(() => {
    if (!user || campaign || campaignLoadError || campaignMissing) {
      setCampaignLoadStalled(false);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if (cancelled) return;
      try {
        const list = await fetchUserMembershipsOnce(user.uid);
        if (cancelled) return;
        setMemberships(list);
        setMembershipsLoaded(true);
        writeLocalCampaignSnapshot(user.uid, { memberships: list });

        const targetId =
          list.find((m) => m.campaignId === activeCampaignId)?.campaignId ||
          pickPreferredCampaignId(list);
        if (targetId) {
          if (targetId !== activeCampaignId) {
            setActiveCampaignId(targetId);
            localStorage.setItem('pf2e_active_campaign', targetId);
          }
          const camp = await fetchCampaignOnce(targetId);
          if (cancelled) return;
          if (camp) {
            setCampaignMissing(false);
            setCampaignLoadError(null);
            setCampaign(camp);
            writeLocalCampaignSnapshot(user.uid, { campaign: camp });
            return;
          }
          setCampaignMissing(true);
        }
      } catch (err) {
        if (!cancelled) {
          if (isFirestoreQuotaError(err)) {
            const cached = readLocalCampaignSnapshot(user.uid);
            if (cached?.campaign) {
              if (cached.memberships?.length) {
                setMemberships(cached.memberships);
              }
              setActiveCampaignId(cached.campaign.id);
              setCampaign(cached.campaign);
              setEntries(cached.entries || []);
              setMembershipsLoaded(true);
              setCampaignLoadError(null);
              setOfflineCacheBanner(
                'Modalità lettura locale: la quota giornaliera gratuita di Firestore è stata raggiunta oggi. Puoi consultare diario, schede e usare il Bardo AI.'
              );
              return;
            }
          }
          setCampaignLoadError(formatFirestoreErrorMessage(err));
        }
      }
      if (!cancelled) {
        setCampaignLoadStalled(true);
      }
    }, 8000);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [user, campaign, campaignLoadError, campaignMissing, activeCampaignId, loadRetryNonce]);

  const entriesByCat = useMemo(() => {
    const grouped: Record<WikiCategory, WikiEntry[]> = {
      npcs: [],
      locations: [],
      quests: [],
      loot: [],
      timeline: [],
      party: [],
    };
    for (const item of entries) {
      if (grouped[item.category]) {
        grouped[item.category].push(item);
      }
    }
    return grouped;
  }, [entries]);

  const duplicateSummary = useMemo(() => countDuplicateEntries(entries), [entries]);

  const sessionsCount = useMemo(
    () => (campaign ? parseSessions(campaign.diaryText).length : 0),
    [campaign]
  );

  const handleGoogleSignIn = async () => {
    setIsSigningIn(true);
    setLoginError(null);
    try {
      const res = await googleSignIn();
      setUser(res.user);
      setAccessToken(res.accessToken);
    } catch (err) {
      setLoginError(
        err instanceof Error ? err.message : 'Accesso con Google non completato.'
      );
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleGoogleSignInRedirect = async () => {
    setIsSigningIn(true);
    setLoginError(null);
    try {
      await googleSignInWithRedirect();
    } catch (err) {
      setLoginError(
        err instanceof Error ? err.message : 'Accesso con Google non completato.'
      );
      setIsSigningIn(false);
    }
  };

  const handleReauthorizeDrive = async (): Promise<string | null> => {
    const res = await authorizeGoogleDrive();
    setUser(res.user);
    setAccessToken(res.accessToken);
    return res.accessToken;
  };

  const handleSendMessage = async (question: string) => {
    if (!campaign) return;
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      content: question,
    };
    const nextHistory = [...chatMessages, userMsg];
    setChatMessages(nextHistory);
    setIsAsking(true);

    try {
      const res = await postApiWithSessionRecovery('/api/bardo/chat', {
        question,
        diaryText: campaign.diaryText,
        campaignName: campaign.name,
        history: nextHistory.slice(-6).map((m) => ({ role: m.role, content: m.content })),
      });
      const data = await safeReadJsonResponse<{ answer?: string; error?: string }>(res);
      if (!res.ok || data.error) {
        throw new Error(data.error || 'Il Bardo non è riuscito a rispondere.');
      }
      setChatMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: 'assistant',
          content: data.answer || 'Nessuna risposta generata.',
        },
      ]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Errore chiamata Bardo AI.', 'error');
    } finally {
      setIsAsking(false);
    }
  };

  const handleExtractWiki = async (overrideDiary?: string) => {
    if (!campaign || !user) return;
    const textToAnalyze = overrideDiary ?? campaign.diaryText;
    if (!textToAnalyze.trim()) {
      showToast('Carica o collega prima il testo del diario.', 'error');
      return;
    }

    const chunks = splitTextIntoChunks(textToAnalyze.slice(0, 780000), 45000);
    if (chunks.length === 0) {
      showToast('Il diario non contiene testo sufficiente da analizzare.', 'error');
      return;
    }

    setIsExtracting(true);
    setExtractProgress({ current: 1, total: chunks.length, added: 0 });

    const existingByCat: Record<WikiCategory, string[]> = {
      npcs: entriesByCat.npcs.map((e) => e.name),
      locations: entriesByCat.locations.map((e) => e.name),
      quests: entriesByCat.quests.map((e) => e.name),
      loot: entriesByCat.loot.map((e) => e.name),
      timeline: entriesByCat.timeline.map((e) => e.name),
      party: entriesByCat.party.map((e) => e.name),
    };
    const exactNameByCat: Record<WikiCategory, Set<string>> = {
      npcs: new Set(entriesByCat.npcs.map((e) => e.name.trim().toLowerCase())),
      locations: new Set(entriesByCat.locations.map((e) => e.name.trim().toLowerCase())),
      quests: new Set(entriesByCat.quests.map((e) => e.name.trim().toLowerCase())),
      loot: new Set(entriesByCat.loot.map((e) => e.name.trim().toLowerCase())),
      timeline: new Set(entriesByCat.timeline.map((e) => e.name.trim().toLowerCase())),
      party: new Set(entriesByCat.party.map((e) => e.name.trim().toLowerCase())),
    };
    const knownNames = entries.map((e) => e.name);
    let totalAdded = 0;
    let nextTimelineOrder = entriesByCat.timeline.reduce(
      (max, item) => Math.max(max, item.order ?? 0),
      0
    ) + 1;
    let completedChunks = 0;
    let partialErrorMsg: string | null = null;

    try {
      for (let i = 0; i < chunks.length; i++) {
        setExtractProgress({ current: i + 1, total: chunks.length, added: totalAdded });

        try {
          const res = await postApiWithSessionRecovery('/api/bardo/extract', {
            chunkText: chunks[i],
            chunkIndex: i,
            totalChunks: chunks.length,
            existingNames: knownNames.slice(-350),
          });

          const data = await safeReadJsonResponse<{
            extracted?: Record<
              WikiCategory,
              Array<{ name: string; role: string; status: string; desc: string; order?: number }>
            >;
            error?: string;
          }>(res);

          if (!res.ok || !data.extracted) {
            throw new Error(data.error || 'Errore durante l’estrazione Wiki AI.');
          }

          const toInsert: Array<{
            category: WikiCategory;
            name: string;
            role: string;
            status: string;
            desc: string;
            order?: number | null;
          }> = [];

          (['npcs', 'locations', 'quests', 'loot', 'timeline', 'party'] as WikiCategory[]).forEach(
            (cat) => {
              const list = Array.isArray(data.extracted?.[cat]) ? data.extracted[cat] : [];
              for (const item of list) {
                const trimmedName = (item.name || '').trim();
                const norm = trimmedName.toLowerCase();
                if (!norm) continue;
                const alreadyExact = exactNameByCat[cat].has(norm);
                const alreadySimilar = existingByCat[cat].some((existingName) =>
                  areEntryNamesDuplicate(existingName, trimmedName)
                );
                if (!alreadyExact && !alreadySimilar) {
                  exactNameByCat[cat].add(norm);
                  existingByCat[cat].push(trimmedName);
                  knownNames.push(trimmedName);
                  toInsert.push({
                    category: cat,
                    name: trimmedName,
                    role: item.role || '',
                    status: item.status || '',
                    desc: item.desc || '',
                    order: cat === 'timeline' ? nextTimelineOrder++ : null,
                  });
                }
              }
            }
          );

          if (toInsert.length > 0) {
            if (campaign.id === 'local_offline') {
              const localNew: WikiEntry[] = toInsert.map((item, idx) => ({
                id: `local_${Date.now()}_${i}_${idx}`,
                category: item.category,
                name: item.name,
                role: item.role,
                status: item.status,
                desc: item.desc,
                order: item.order ?? null,
                createdBy: user.uid,
              }));
              setEntries((prev) => {
                const updated = [...prev, ...localNew];
                writeLocalCampaignSnapshot(user.uid, { entries: updated });
                return updated;
              });
              totalAdded += localNew.length;
            } else {
              const added = await batchAddWikiEntries(campaign.id, user.uid, toInsert);
              totalAdded += added;
            }
          }
          completedChunks++;
          setExtractProgress({ current: i + 1, total: chunks.length, added: totalAdded });
        } catch (chunkErr) {
          const msg = chunkErr instanceof Error ? chunkErr.message : 'Errore estrazione AI.';
          if (completedChunks > 0) {
            partialErrorMsg = msg;
            break;
          }
          throw chunkErr;
        }
      }

      if (partialErrorMsg) {
        showToast(
          `Analisi parziale: elaborate ${completedChunks} sezioni su ${chunks.length} (${totalAdded} schede aggiunte). ${partialErrorMsg}`,
          'info'
        );
      } else {
        showToast(
          totalAdded > 0
            ? `Wiki aggiornata: aggiunte ${totalAdded} nuove schede da ${chunks.length} sezioni.`
            : 'Analisi completata: nessuna nuova voce rispetto alle schede già presenti.',
          'success'
        );
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Errore estrazione AI.', 'error');
    } finally {
      setIsExtracting(false);
      setExtractProgress(null);
    }
  };

  const handleDeduplicateEntries = async (onlyCategory?: WikiCategory) => {
    if (!campaign || !user || isDeduplicating) return;
    setIsDeduplicating(true);
    try {
      if (campaign.id === 'local_offline') {
        const targetPool = onlyCategory
          ? entries.filter((e) => e.category === onlyCategory)
          : entries;
        const groups = findDuplicateGroups(targetPool);
        if (groups.length === 0) {
          showToast('Nessun doppione rilevato.', 'info');
          return;
        }
        const deletedIds = new Set<string>();
        const keeperReplacements = new Map<string, WikiEntry>();
        for (const g of groups) {
          if (g.needsKeeperUpdate) {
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
          }
        }
        const updated = entries
          .filter((e) => !deletedIds.has(e.id))
          .map((e) => keeperReplacements.get(e.id) || e);
        setEntries(updated);
        writeLocalCampaignSnapshot(user.uid, { entries: updated });
        showToast(
          `Rimossi ${deletedIds.size} ${deletedIds.size === 1 ? 'doppione' : 'doppioni'} (uniti in ${groups.length} ${groups.length === 1 ? 'scheda' : 'schede'}).`,
          'success'
        );
        return;
      }

      const res = await deduplicateWikiEntries(campaign.id, entries, onlyCategory);
      if (res.deletedCount === 0) {
        showToast('Nessun doppione rilevato.', 'info');
        return;
      }
      setEntries(res.updatedEntries);
      writeLocalCampaignSnapshot(user.uid, { entries: res.updatedEntries });
      showToast(
        `Rimossi ${res.deletedCount} ${res.deletedCount === 1 ? 'doppione' : 'doppioni'} (uniti in ${res.groupsCleaned} ${res.groupsCleaned === 1 ? 'scheda' : 'schede'}).`,
        'success'
      );
    } catch (err) {
      showToast(
        err instanceof Error ? formatFirestoreErrorMessage(err) : 'Errore durante la pulizia dei doppioni.',
        'error'
      );
    } finally {
      setIsDeduplicating(false);
    }
  };

  const enterOfflineFallbackMode = () => {
    if (!user) return;
    const cached = readLocalCampaignSnapshot(user.uid);
    if (cached?.campaign) {
      if (cached.memberships?.length) {
        setMemberships(cached.memberships);
      }
      setActiveCampaignId(cached.campaign.id);
      setCampaign(cached.campaign);
      setEntries(cached.entries || []);
      setMembershipsLoaded(true);
      setCampaignLoadError(null);
      setCampaignLoadStalled(false);
      setOfflineCacheBanner(
        'Modalità lettura locale: la quota giornaliera gratuita di Firestore è stata raggiunta oggi. Puoi consultare diario, schede e usare il Bardo AI.'
      );
      return;
    }

    const offlineCamp: Campaign = {
      id: 'local_offline',
      name: 'Cronache di Golarion (Modalità Locale)',
      system: 'Pathfinder 2E',
      diaryText: '',
      driveFileId: null,
      driveFileName: null,
      ownerId: user.uid,
      inviteCode: 'LOCALE',
      memberUids: [user.uid],
    };
    setCampaign(offlineCamp);
    setEntries([]);
    setMembershipsLoaded(true);
    setCampaignLoadError(null);
    setCampaignLoadStalled(false);
    writeLocalCampaignSnapshot(user.uid, { campaign: offlineCamp, entries: [] });
    setOfflineCacheBanner(
      'Modalità locale temporanea: quota giornaliera di Firestore esaurita per oggi. Puoi importare un file/diario, estrarre la Wiki e usare il Bardo AI in locale.'
    );
  };

  const handleSaveImportedDiary = async (
    text: string,
    stagedImages: Array<{ title: string; dataUrl: string }>,
    runAi: boolean,
    driveMeta?: { fileId: string; fileName: string } | null
  ) => {
    if (!campaign || !user) return;
    if (campaign.id === 'local_offline') {
      const updatedCamp: Campaign = {
        ...campaign,
        diaryText: text,
        driveFileId: driveMeta?.fileId ?? campaign.driveFileId ?? null,
        driveFileName: driveMeta?.fileName ?? campaign.driveFileName ?? null,
      };
      setCampaign(updatedCamp);
      writeLocalCampaignSnapshot(user.uid, { campaign: updatedCamp });
      showToast('Diario salvato nella sessione locale temporanea.', 'success');
      if (runAi) {
        await handleExtractWiki(text);
      }
      return;
    }

    await updateCampaignDiary(campaign.id, text, driveMeta);

    const existingUrls = new Set(gallery.map((g) => g.dataUrl));
    const uniqueNewImages = stagedImages.filter((img) => {
      if (existingUrls.has(img.dataUrl)) return false;
      existingUrls.add(img.dataUrl);
      return true;
    });
    const addedImagesCount = await batchAddGalleryImages(
      campaign.id,
      user.uid,
      uniqueNewImages
    );

    const imageSuffix =
      addedImagesCount > 0 ? ` (+${addedImagesCount} immagini salvate in Galleria)` : '';
    showToast(
      driveMeta
        ? `Documento «${driveMeta.fileName}» collegato e sincronizzato${imageSuffix}.`
        : `Diario importato con successo${imageSuffix}.`,
      'success'
    );
    if (runAi) {
      await handleExtractWiki(text);
    }
  };

  const handleSyncDrive = async () => {
    if (!campaign?.driveFileId || !user) {
      setImportOpen(true);
      return;
    }
    setIsSyncingDrive(true);
    try {
      let token = accessToken || getAccessToken();
      if (!token) {
        token = await handleReauthorizeDrive();
      }
      if (!token) return;

      let result;
      try {
        result = await fetchDriveDocumentContent(token, campaign.driveFileId);
      } catch (err) {
        if (err instanceof DriveAuthExpiredError) {
          token = await handleReauthorizeDrive();
          if (!token) return;
          result = await fetchDriveDocumentContent(token, campaign.driveFileId);
        } else {
          throw err;
        }
      }

      if (campaign.id === 'local_offline') {
        const updatedCamp: Campaign = {
          ...campaign,
          diaryText: result.text,
          driveFileId: result.id,
          driveFileName: result.name,
        };
        setCampaign(updatedCamp);
        writeLocalCampaignSnapshot(user.uid, { campaign: updatedCamp });
        showToast(`Diario sincronizzato localmente da «${result.name}».`, 'success');
        return;
      }

      await updateCampaignDiary(campaign.id, result.text, {
        fileId: result.id,
        fileName: result.name,
      });

      const existingUrls = new Set(gallery.map((g) => g.dataUrl));
      const newImages = result.images.filter((img) => {
        if (existingUrls.has(img.dataUrl)) return false;
        existingUrls.add(img.dataUrl);
        return true;
      });
      const addedImagesCount = await batchAddGalleryImages(campaign.id, user.uid, newImages);
      const imageSuffix =
        addedImagesCount > 0 ? ` (+${addedImagesCount} nuove immagini in Galleria)` : '';

      showToast(
        result.wasTruncated
          ? `Sincronizzato «${result.name}» (testo tagliato al limite archivio di 800.000 caratteri)${imageSuffix}.`
          : `Diario aggiornato da «${result.name}»${imageSuffix}.`,
        'success'
      );
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Errore durante la sincronizzazione Drive.',
        'error'
      );
    } finally {
      setIsSyncingDrive(false);
    }
  };

  const handleUploadGalleryFiles = async (files: FileList) => {
    if (!campaign || !user) return;
    setIsUploadingGallery(true);
    try {
      if (campaign.id === 'local_offline') {
        const localImgs: GalleryImage[] = [];
        for (const file of Array.from(files)) {
          const dataUrl = await compressImageFile(file, 1024, 0.78, 420000);
          localImgs.push({
            id: `local_img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            title: file.name,
            dataUrl,
            createdBy: user.uid,
          });
        }
        setGallery((prev) => [...localImgs, ...prev]);
        showToast('Immagini caricate nella sessione locale temporanea.', 'success');
        return;
      }
      for (const file of Array.from(files)) {
        const dataUrl = await compressImageFile(file, 1024, 0.78, 420000);
        await addGalleryImage(campaign.id, user.uid, file.name, dataUrl);
      }
      showToast('Immagini salvate nella galleria del party.', 'success');
    } catch (err) {
      showToast(
        err instanceof Error ? formatFirestoreErrorMessage(err) : 'Errore caricamento immagine.',
        'error'
      );
    } finally {
      setIsUploadingGallery(false);
    }
  };

  const navItems: Array<{
    id: NavTab;
    label: string;
    count?: number;
    Icon: React.FC<{ className?: string }>;
  }> = [
    { id: 'bardo', label: 'Bardo AI', Icon: Sparkles },
    { id: 'diario', label: 'Diario', count: sessionsCount, Icon: BookOpen },
    { id: 'npcs', label: 'PNG & Fazioni', count: entriesByCat.npcs.length, Icon: Users },
    { id: 'locations', label: 'Luoghi', count: entriesByCat.locations.length, Icon: MapPin },
    { id: 'quests', label: 'Missioni', count: entriesByCat.quests.length, Icon: ScrollText },
    { id: 'loot', label: 'Tesori', count: entriesByCat.loot.length, Icon: Coins },
    { id: 'timeline', label: 'Timeline', count: entriesByCat.timeline.length, Icon: Clock },
    { id: 'party', label: 'Gruppo', count: entriesByCat.party.length, Icon: Wallet },
    { id: 'gallery', label: 'Galleria', count: gallery.length, Icon: Images },
    { id: 'maps', label: 'Mappe', Icon: MapIcon },
  ];

  const activeNavLabel = navItems.find((n) => n.id === activeTab)?.label || 'Bardo AI';

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#12100e] text-[#b9afa2] flex items-center justify-center text-sm">
        Caricamento archivio...
      </div>
    );
  }

  if (!user) {
    return (
      <LoginScreen
        onSignIn={handleGoogleSignIn}
        onSignInRedirect={handleGoogleSignInRedirect}
        isSigningIn={isSigningIn}
        error={loginError}
        pendingInviteCode={pendingInviteCode}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#12100e] text-[#ede8e0] flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-60 shrink-0 flex-col bg-[#161310] border-r border-[#2b251f] sticky top-0 h-screen">
        <div className="px-5 h-14 flex items-center border-b border-[#2b251f]">
          <span className="font-display font-bold text-base text-[#d4af37] whitespace-nowrap truncate">
            Cronache di Golarion
          </span>
        </div>

        <div className="p-3 border-b border-[#2b251f]">
          <button
            type="button"
            onClick={() => setCampaignModalOpen(true)}
            className="w-full px-3 py-2 rounded-lg bg-[#1e1a16] hover:bg-[#26211c] border border-[#322b24] flex items-center justify-between gap-2 text-left cursor-pointer transition-colors"
          >
            <div className="min-w-0">
              <p className="text-xs font-semibold text-[#ede8e0] truncate">
                {campaign?.name || 'Seleziona campagna'}
              </p>
              <p className="text-[11px] text-[#8f8578] truncate">
                {campaign?.system || 'Pathfinder 2E'}
              </p>
            </div>
            <ChevronsUpDown className="w-4 h-4 text-[#8f8578] shrink-0" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
          {navItems.map(({ id, label, count, Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`w-full px-3 py-2 rounded-lg text-sm font-medium flex items-center justify-between gap-2 transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-[#262019] text-[#d4af37]'
                    : 'text-[#b2a89b] hover:text-[#ede8e0] hover:bg-[#1d1915]'
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{label}</span>
                </span>
                {typeof count === 'number' && (
                  <span className="text-xs font-mono tabular-nums text-[#8f8578] shrink-0">
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-[#2b251f] flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="text-xs font-medium text-[#ede8e0] truncate">
              {user.displayName || user.email}
            </p>
            <p className="text-[11px] text-[#8f8578] truncate">
              {accessToken ? 'Drive collegato' : 'Account Google'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => logout()}
            title="Esci"
            className="p-2 rounded-lg text-[#8f8578] hover:text-[#ede8e0] hover:bg-[#231f1b] transition-colors cursor-pointer shrink-0"
          >
            <LogOut className="w-4 h-4" />
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/75"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside className="relative w-64 max-w-[80vw] bg-[#161310] border-r border-[#2b251f] flex flex-col h-full z-10">
            <div className="px-4 h-14 flex items-center justify-between border-b border-[#2b251f]">
              <span className="font-display font-bold text-base text-[#d4af37]">
                Cronache di Golarion
              </span>
              <button
                type="button"
                onClick={() => setMobileNavOpen(false)}
                className="p-1.5 text-[#9c9285] hover:text-[#ede8e0] cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-3 border-b border-[#2b251f]">
              <button
                type="button"
                onClick={() => {
                  setMobileNavOpen(false);
                  setCampaignModalOpen(true);
                }}
                className="w-full px-3 py-2 rounded-lg bg-[#1e1a16] border border-[#322b24] flex items-center justify-between gap-2 text-left cursor-pointer"
              >
                <span className="text-xs font-semibold text-[#ede8e0] truncate">
                  {campaign?.name || 'Campagne'}
                </span>
                <ChevronsUpDown className="w-4 h-4 text-[#8f8578] shrink-0" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
              {navItems.map(({ id, label, count, Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setActiveTab(id);
                    setMobileNavOpen(false);
                  }}
                  className={`w-full px-3 py-2.5 rounded-lg text-sm font-medium flex items-center justify-between gap-2 cursor-pointer ${
                    activeTab === id
                      ? 'bg-[#262019] text-[#d4af37]'
                      : 'text-[#b2a89b] hover:text-[#ede8e0]'
                  }`}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon className="w-4 h-4" />
                    <span>{label}</span>
                  </span>
                  {typeof count === 'number' && (
                    <span className="text-xs font-mono tabular-nums text-[#8f8578]">{count}</span>
                  )}
                </button>
              ))}
            </nav>
            <div className="p-3 border-t border-[#2b251f] flex items-center justify-between">
              <span className="text-xs text-[#b9afa2] truncate">
                {user.displayName || user.email}
              </span>
              <button
                type="button"
                onClick={() => logout()}
                className="text-xs text-[#9c9285] hover:text-[#ede8e0] px-2 py-1 cursor-pointer"
              >
                Esci
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar (Clean 3-zone / contextual breadcrumb + primary CTA) */}
        <header className="h-14 px-4 sm:px-6 border-b border-[#2b251f] bg-[#141210]/95 backdrop-blur-xs sticky top-0 z-30 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-2 -ml-2 text-[#b9afa2] hover:text-[#ede8e0] cursor-pointer"
              aria-label="Apri menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-[#8f8578] truncate hidden sm:inline">
                {campaign?.name || 'Campagna'}
              </span>
              <span className="text-[#5d544a] hidden sm:inline" aria-hidden="true">
                /
              </span>
              <span className="font-semibold text-[#ede8e0] truncate">{activeNavLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {playingAudioId && activeTab !== 'bardo' && (
              <button
                type="button"
                onClick={() => stopBardoAudio(true)}
                title="Metti in pausa la lettura del Bardo"
                className="px-2.5 py-2 bg-[#5e0b15] hover:bg-[#73111d] border border-[#d4af37]/40 text-[#f3d67d] font-medium text-xs rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Pause className="w-3 h-3 fill-current shrink-0" />
                <span className="hidden sm:inline">Pausa voce</span>
              </button>
            )}
            {!playingAudioId && !loadingAudioId && audioResume && activeTab !== 'bardo' && (() => {
              const resumeMsg = chatMessages.find((m) => m.id === audioResume.msgId);
              if (!resumeMsg) return null;
              return (
                <button
                  type="button"
                  onClick={() => void handleToggleSpeak(resumeMsg)}
                  title="Riprendi la lettura del Bardo dal punto salvato"
                  className="px-2.5 py-2 bg-[#2a2319] hover:bg-[#352c20] border border-[#d4af37]/50 text-[#f3d67d] font-medium text-xs rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Play className="w-3 h-3 fill-current shrink-0" />
                  <span className="hidden sm:inline">Riprendi voce</span>
                </button>
              );
            })()}
            <PWAInstallButton />
            <button
              type="button"
              onClick={() => setCampaignModalOpen(true)}
              className="px-3 py-2 bg-[#1e1a16] hover:bg-[#26211c] border border-[#342e27] text-[#ede8e0] font-medium text-xs sm:text-sm rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Users className="w-4 h-4 text-[#d4af37] shrink-0" />
              <span className="sm:hidden">Party</span>
              <span className="hidden sm:inline">Invita Party</span>
            </button>
            <button
              type="button"
              onClick={() => setImportOpen(true)}
              className="px-3 sm:px-4 py-2 bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] font-semibold text-xs sm:text-sm rounded-lg transition-colors flex items-center gap-1.5 sm:gap-2 cursor-pointer whitespace-nowrap shrink-0"
            >
              <FolderSync className="w-4 h-4 shrink-0" />
              <span className="sm:hidden">Drive / Diario</span>
              <span className="hidden sm:inline">Collega Drive / Diario</span>
            </button>
          </div>
        </header>

        <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-6 space-y-5">
          {toast && (
            <div
              className={`px-4 py-3 rounded-lg border flex items-center justify-between gap-4 text-sm ${
                toast.tone === 'error'
                  ? 'bg-[#2c1517] border-[#74282e] text-[#f3b6ba]'
                  : toast.tone === 'success'
                  ? 'bg-[#15241b] border-[#28543a] text-emerald-300'
                  : 'bg-[#1b1815] border-[#d4af37]/40 text-[#ede8e0]'
              }`}
            >
              <span>{toast.message}</span>
              <button
                type="button"
                onClick={() => setToast(null)}
                className="text-current opacity-70 hover:opacity-100 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {offlineCacheBanner && (
            <div className="px-4 py-3 rounded-lg border bg-[#261f12] border-[#d4af37]/45 text-[#f3d67d] flex items-center justify-between gap-4 text-xs sm:text-sm">
              <span>{offlineCacheBanner}</span>
              <button
                type="button"
                onClick={() => setOfflineCacheBanner(null)}
                className="text-current opacity-70 hover:opacity-100 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {campaign &&
            campaign.id !== 'local_offline' &&
            campaign.name.trim().toLowerCase() === 'cronache di golarion' &&
            !campaign.diaryText.trim() &&
            entries.length === 0 &&
            (() => {
              const targetNamed = memberships.find(
                (m) =>
                  m.campaignId !== campaign.id &&
                  m.campaignName.trim().toLowerCase() !== 'cronache di golarion'
              );
              if (!targetNamed) return null;
              return (
                <div className="px-4 py-3.5 rounded-xl border bg-[#241f18] border-[#d4af37]/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold text-[#d4af37]">
                      Sei dentro una bozza vuota «{campaign.name}»
                    </p>
                    <p className="text-xs text-[#cfc5b7]">
                      La tua campagna principale «{targetNamed.campaignName}» è già salvata nel tuo
                      account.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={isCleaningDrafts}
                      onClick={() => {
                        setActiveCampaignId(targetNamed.campaignId);
                        setChatMessages([]);
                        setChatDraftInput('');
                        clearBardoAudioCache();
                        localStorage.setItem('pf2e_active_campaign', targetNamed.campaignId);
                        showToast(`Aperta la campagna «${targetNamed.campaignName}».`, 'success');
                      }}
                      className="px-3.5 py-2 bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] text-xs font-bold rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                    >
                      Apri «{targetNamed.campaignName}»
                    </button>
                    <button
                      type="button"
                      disabled={isCleaningDrafts}
                      onClick={async () => {
                        setIsCleaningDrafts(true);
                        try {
                          const removed = await deleteEmptyCronacheDrafts(
                            user,
                            memberships,
                            targetNamed.campaignId
                          );
                          setActiveCampaignId(targetNamed.campaignId);
                          setChatMessages([]);
                          setChatDraftInput('');
                          clearBardoAudioCache();
                          localStorage.setItem('pf2e_active_campaign', targetNamed.campaignId);
                          showToast(
                            removed > 0
                              ? `Aperta «${targetNamed.campaignName}» ed eliminate ${removed} bozze vuote «Cronache di Golarion».`
                              : `Aperta «${targetNamed.campaignName}».`,
                            'success'
                          );
                        } catch (err) {
                          showToast(
                            err instanceof Error
                              ? formatFirestoreErrorMessage(err)
                              : 'Impossibile pulire le bozze vuote.',
                            'error'
                          );
                        } finally {
                          setIsCleaningDrafts(false);
                        }
                      }}
                      className="px-3 py-2 bg-[#191613] hover:bg-[#2a241e] border border-[#3a332b] text-[#ede8e0] text-xs font-medium rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {isCleaningDrafts ? 'Pulizia...' : 'Passa ed elimina bozze vuote'}
                    </button>
                  </div>
                </div>
              );
            })()}

          {!campaign ? (
            campaignMissing ? (
              <div className="bg-[#1b1815] border border-[#2f2923] rounded-xl p-10 text-center space-y-4">
                <p className="font-display text-lg font-bold text-[#d4af37]">
                  Campagna non trovata o non più disponibile
                </p>
                <p className="text-sm text-[#a59b8e] max-w-md mx-auto">
                  La campagna selezionata potrebbe essere stata eliminata dal Game Master. Puoi
                  selezionarne un&apos;altra, crearne una nuova o unirti tramite codice invito.
                </p>
                <div className="flex flex-wrap items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => setCampaignModalOpen(true)}
                    className="px-4 py-2.5 bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] text-sm font-semibold rounded-lg transition-colors cursor-pointer"
                  >
                    Gestisci o cambia campagna
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCampaignMissing(false);
                      setLoadRetryNonce((n) => n + 1);
                    }}
                    className="px-4 py-2.5 bg-[#231f1b] hover:bg-[#2d2722] border border-[#3a332b] text-[#ede8e0] text-sm font-medium rounded-lg transition-colors cursor-pointer"
                  >
                    Riprova
                  </button>
                </div>
              </div>
            ) : membershipsLoaded && memberships.length === 0 && !campaignLoadError ? (
              <div className="bg-[#1b1815] border border-[#2f2923] rounded-xl p-10 text-center space-y-4">
                <p className="font-display text-lg font-bold text-[#d4af37]">
                  Nessuna campagna attiva
                </p>
                <p className="text-sm text-[#a59b8e] max-w-md mx-auto">
                  Crea una nuova campagna per iniziare il compendio oppure unisciti a quella del
                  tuo gruppo tramite codice invito.
                </p>
                <button
                  type="button"
                  onClick={() => setCampaignModalOpen(true)}
                  className="px-4 py-2.5 bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] text-sm font-semibold rounded-lg transition-colors cursor-pointer"
                >
                  Gestisci o crea campagna
                </button>
              </div>
            ) : (
              <div className="bg-[#1b1815] border border-[#2f2923] rounded-xl p-10 text-center space-y-4">
                <p className="text-sm text-[#a59b8e]">
                  {campaignLoadError
                    ? 'Impossibile completare il caricamento della campagna.'
                    : 'Caricamento campagna in corso...'}
                </p>
                {campaignLoadError && (
                  <p className="text-xs text-[#f3b6ba] max-w-md mx-auto break-words">
                    {campaignLoadError}
                  </p>
                )}
                {(campaignLoadError || campaignLoadStalled) && (
                  <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setCampaignLoadError(null);
                        setCampaignLoadStalled(false);
                        setLoadRetryNonce((n) => n + 1);
                      }}
                      className="px-4 py-2 bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] text-xs sm:text-sm font-semibold rounded-lg transition-colors cursor-pointer"
                    >
                      Riprova connessione
                    </button>
                    <button
                      type="button"
                      onClick={enterOfflineFallbackMode}
                      className="px-4 py-2 bg-[#2a2319] hover:bg-[#352c20] border border-[#d4af37]/50 text-[#f3d67d] text-xs sm:text-sm font-semibold rounded-lg transition-colors cursor-pointer"
                    >
                      Usa in modalità locale
                    </button>
                    <button
                      type="button"
                      onClick={() => setCampaignModalOpen(true)}
                      className="px-4 py-2 bg-[#231f1b] hover:bg-[#2d2722] border border-[#3a332b] text-[#ede8e0] text-xs sm:text-sm font-medium rounded-lg transition-colors cursor-pointer"
                    >
                      Gestisci campagne
                    </button>
                    <button
                      type="button"
                      onClick={() => window.location.reload()}
                      className="px-4 py-2 bg-[#191613] hover:bg-[#231f1b] border border-[#342e27] text-[#cfc5b7] text-xs sm:text-sm font-medium rounded-lg transition-colors cursor-pointer"
                    >
                      Ricarica pagina
                    </button>
                  </div>
                )}
              </div>
            )
          ) : (
            <>
              {activeTab === 'bardo' && (
                <BardoView
                  campaign={campaign}
                  entriesCount={entries.length}
                  imagesCount={gallery.length}
                  messages={chatMessages}
                  draftInput={chatDraftInput}
                  onDraftInputChange={setChatDraftInput}
                  onSendMessage={handleSendMessage}
                  onClearChat={() => setChatMessages([])}
                  onExtractWiki={() => handleExtractWiki()}
                  isAsking={isAsking}
                  isExtracting={isExtracting}
                  extractProgress={extractProgress}
                  onOpenImport={() => setImportOpen(true)}
                  onOpenCampaignModal={() => setCampaignModalOpen(true)}
                  onSyncDrive={handleSyncDrive}
                  isSyncingDrive={isSyncingDrive}
                  onOpenEditDiary={() => setEditDiaryOpen(true)}
                  onLoadDemo={async () => {
                    if (campaign.id === 'local_offline') {
                      const updatedCamp = { ...campaign, diaryText: DEMO_DIARY_TEXT };
                      const existingNames = new Set(entries.map((e) => e.name.trim().toLowerCase()));
                      const demoEntries: WikiEntry[] = DEMO_ENTRIES.filter(
                        (d) => !existingNames.has(d.name.toLowerCase())
                      ).map((d, idx) => ({
                        id: `local_demo_${Date.now()}_${idx}`,
                        ...d,
                        order: d.order ?? null,
                        createdBy: user.uid,
                      }));
                      const mergedEntries = [...entries, ...demoEntries];
                      setCampaign(updatedCamp);
                      setEntries(mergedEntries);
                      writeLocalCampaignSnapshot(user.uid, {
                        campaign: updatedCamp,
                        entries: mergedEntries,
                      });
                      showToast('Campagna di esempio PF2E caricata in modalità locale.', 'success');
                      return;
                    }
                    await loadDemoIntoCampaign(campaign.id, user.uid, entries);
                    showToast('Campagna di esempio PF2E (Otari & Gauntlight) caricata.', 'success');
                  }}
                  selectedVoice={selectedVoice}
                  onChangeVoice={setSelectedVoice}
                  loadingAudioId={loadingAudioId}
                  playingAudioId={playingAudioId}
                  activeAudioChunk={activeAudioChunk}
                  audioResume={
                    audioResume && audioResume.voice === selectedVoice ? audioResume : null
                  }
                  onToggleSpeak={(msg) => handleToggleSpeak(msg, false)}
                  onRestartSpeak={(msg) => handleToggleSpeak(msg, true)}
                  onStopAudio={() => stopBardoAudio(false)}
                />
              )}

              {activeTab === 'diario' && (
                <DiarioView
                  campaign={campaign}
                  entries={entries}
                  onOpenEditDiary={() => setEditDiaryOpen(true)}
                  onOpenImport={() => setImportOpen(true)}
                  onSyncDrive={handleSyncDrive}
                  isSyncingDrive={isSyncingDrive}
                  onSelectEntry={(entry) =>
                    setEntryModalState({ open: true, category: entry.category, entry })
                  }
                  onNavigateTab={setActiveTab}
                />
              )}

              {(activeTab === 'npcs' ||
                activeTab === 'locations' ||
                activeTab === 'quests' ||
                activeTab === 'loot' ||
                activeTab === 'party') && (
                <WikiSectionView
                  category={activeTab}
                  entries={entriesByCat[activeTab]}
                  totalCampaignDuplicates={duplicateSummary.redundantCount}
                  isDeduplicating={isDeduplicating}
                  onCreate={() =>
                    setEntryModalState({ open: true, category: activeTab, entry: null })
                  }
                  onEdit={(entry) =>
                    setEntryModalState({ open: true, category: entry.category, entry })
                  }
                  onDeduplicateCategory={() => handleDeduplicateEntries(activeTab)}
                  onDeduplicateAll={() => handleDeduplicateEntries()}
                />
              )}

              {activeTab === 'timeline' && (
                <TimelineView
                  entries={entriesByCat.timeline}
                  totalCampaignDuplicates={duplicateSummary.redundantCount}
                  isDeduplicating={isDeduplicating}
                  onCreate={() =>
                    setEntryModalState({ open: true, category: 'timeline', entry: null })
                  }
                  onEdit={(entry) =>
                    setEntryModalState({ open: true, category: 'timeline', entry })
                  }
                  onDeduplicateCategory={() => handleDeduplicateEntries('timeline')}
                  onDeduplicateAll={() => handleDeduplicateEntries()}
                />
              )}

              {activeTab === 'gallery' && (
                <GalleryView
                  images={gallery}
                  onUploadFiles={handleUploadGalleryFiles}
                  onDeleteImage={async (id) => {
                    if (campaign.id === 'local_offline') {
                      setGallery((prev) => prev.filter((img) => img.id !== id));
                      showToast('Immagine rimossa dalla sessione locale.', 'info');
                      return;
                    }
                    await deleteGalleryImage(campaign.id, id);
                    setGallery((prev) => prev.filter((img) => img.id !== id));
                    showToast('Immagine rimossa.', 'info');
                  }}
                  isUploading={isUploadingGallery}
                />
              )}

              {activeTab === 'maps' && <MapsView />}
            </>
          )}
        </main>
      </div>

      {/* Modals */}
      {campaign && (
        <>
          <ImportModal
            isOpen={importOpen}
            onClose={() => setImportOpen(false)}
            campaign={campaign}
            accessToken={accessToken}
            onReauthorizeDrive={handleReauthorizeDrive}
            onSaveImportedDiary={handleSaveImportedDiary}
            onDisconnectDrive={async () => {
              if (campaign.id === 'local_offline') {
                const updated = { ...campaign, driveFileId: null, driveFileName: null };
                setCampaign(updated);
                writeLocalCampaignSnapshot(user.uid, { campaign: updated });
                showToast('Documento Google Drive scollegato localmente.', 'info');
                return;
              }
              await disconnectCampaignDrive(campaign.id);
              showToast('Documento Google Drive scollegato.', 'info');
            }}
          />

          <EditDiaryModal
            isOpen={editDiaryOpen}
            initialText={campaign.diaryText}
            onClose={() => setEditDiaryOpen(false)}
            onSave={async (newText) => {
              if (campaign.id === 'local_offline') {
                const updated = { ...campaign, diaryText: newText };
                setCampaign(updated);
                writeLocalCampaignSnapshot(user.uid, { campaign: updated });
                showToast('Diario aggiornato in modalità locale.', 'success');
                return;
              }
              await updateCampaignDiary(campaign.id, newText);
              showToast('Testo del diario aggiornato.', 'success');
            }}
          />

          <EntryModal
            isOpen={entryModalState.open}
            category={entryModalState.category}
            entry={entryModalState.entry}
            defaultOrder={entriesByCat.timeline.length + 1}
            onClose={() => setEntryModalState((prev) => ({ ...prev, open: false }))}
            onSave={async (payload, entryId) => {
              if (campaign.id === 'local_offline') {
                setEntries((prev) => {
                  const updated = entryId
                    ? prev.map((e) => (e.id === entryId ? { ...e, ...payload } : e))
                    : [
                        ...prev,
                        {
                          id: `local_${Date.now()}`,
                          ...payload,
                          createdBy: user.uid,
                        },
                      ];
                  writeLocalCampaignSnapshot(user.uid, { entries: updated });
                  return updated;
                });
                showToast('Scheda salvata in modalità locale.', 'success');
                return;
              }
              await saveWikiEntry(campaign.id, user.uid, payload, entryId);
              showToast('Scheda salvata.', 'success');
            }}
            onDelete={async (entryId) => {
              if (campaign.id === 'local_offline') {
                setEntries((prev) => {
                  const updated = prev.filter((e) => e.id !== entryId);
                  writeLocalCampaignSnapshot(user.uid, { entries: updated });
                  return updated;
                });
                showToast(
                  CATEGORY_CONFIG[entryModalState.category].singular + ' eliminata localmente.',
                  'info'
                );
                return;
              }
              await deleteWikiEntry(campaign.id, entryId);
              setEntries((prev) => prev.filter((e) => e.id !== entryId));
              showToast(CATEGORY_CONFIG[entryModalState.category].singular + ' eliminata.', 'info');
            }}
          />
        </>
      )}

      <CampaignModal
        isOpen={campaignModalOpen}
        onClose={() => setCampaignModalOpen(false)}
        memberships={memberships}
        activeCampaign={campaign}
        duplicateCount={duplicateSummary.redundantCount}
        isDeduplicating={isDeduplicating}
        onDeduplicateAll={() => handleDeduplicateEntries()}
        onSelectCampaign={(id) => {
          setActiveCampaignId(id);
          setChatMessages([]);
          setChatDraftInput('');
          clearBardoAudioCache();
          localStorage.setItem('pf2e_active_campaign', id);
        }}
        onCreateCampaign={async (name, system) => {
          const newId = await createCampaign(user, name, system);
          setActiveCampaignId(newId);
          setChatMessages([]);
          setChatDraftInput('');
          clearBardoAudioCache();
          localStorage.setItem('pf2e_active_campaign', newId);
          showToast(`Campagna «${name}» creata.`, 'success');
        }}
        onJoinCampaign={async (code) => {
          const joinedId = await joinCampaignByInviteCode(user, code);
          setActiveCampaignId(joinedId);
          setChatMessages([]);
          setChatDraftInput('');
          clearBardoAudioCache();
          localStorage.setItem('pf2e_active_campaign', joinedId);
          showToast('Sei entrato nella campagna condivisa.', 'success');
        }}
        onDeleteCampaign={async (campaignId, campaignName) => {
          repairCheckedRef.current = true;
          await deleteCampaign(user, campaignId);
          if (activeCampaignId === campaignId) {
            const next = pickPreferredCampaignId(
              memberships.filter((m) => m.campaignId !== campaignId)
            );
            setActiveCampaignId(next);
            setCampaign(null);
            setEntries([]);
            setGallery([]);
            setChatMessages([]);
            setChatDraftInput('');
            clearBardoAudioCache();
            if (next) {
              localStorage.setItem('pf2e_active_campaign', next);
            } else {
              localStorage.removeItem('pf2e_active_campaign');
            }
          }
          showToast(`Campagna «${campaignName}» eliminata.`, 'info');
        }}
        onLeaveCampaign={async (campaignId, campaignName) => {
          repairCheckedRef.current = true;
          await leaveCampaign(user, campaignId);
          if (activeCampaignId === campaignId) {
            const next = pickPreferredCampaignId(
              memberships.filter((m) => m.campaignId !== campaignId)
            );
            setActiveCampaignId(next);
            setCampaign(null);
            setEntries([]);
            setGallery([]);
            setChatMessages([]);
            setChatDraftInput('');
            clearBardoAudioCache();
            if (next) {
              localStorage.setItem('pf2e_active_campaign', next);
            } else {
              localStorage.removeItem('pf2e_active_campaign');
            }
          }
          showToast(`Hai abbandonato la campagna «${campaignName}».`, 'info');
        }}
        onExportBackup={async () => {
          if (!campaign) return;
          const galleryItems =
            campaign.id === 'local_offline' || galleryActivatedCampaignId === campaign.id
              ? gallery
              : await fetchGalleryOnce(campaign.id);

          const backup: CampaignBackupFile = {
            format: 'cronache-golarion-backup-v1',
            exportedAt: new Date().toISOString(),
            campaign: {
              name: campaign.name,
              system: campaign.system,
              diaryText: campaign.diaryText,
              driveFileId: campaign.driveFileId ?? null,
              driveFileName: campaign.driveFileName ?? null,
            },
            entries: entries.map((e) => ({
              category: e.category,
              name: e.name,
              role: e.role,
              status: e.status,
              desc: e.desc,
              order: e.order ?? null,
              image: e.image ?? null,
            })),
            gallery: galleryItems.map((img) => ({
              title: img.title,
              dataUrl: img.dataUrl,
            })),
          };

          const slug =
            campaign.name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/(^-|-$)/g, '') || 'campagna';
          const dateTag = new Date().toISOString().slice(0, 10);
          const blob = new Blob([JSON.stringify(backup, null, 2)], {
            type: 'application/json',
          });
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = `${slug}-backup-${dateTag}.json`;
          document.body.appendChild(anchor);
          anchor.click();
          document.body.removeChild(anchor);
          URL.revokeObjectURL(url);
          showToast(
            `Backup di «${campaign.name}» esportato (${backup.entries.length} schede, ${backup.gallery.length} immagini).`,
            'success'
          );
        }}
        onImportBackup={async (backup, mode) => {
          if (campaign?.id === 'local_offline' && mode === 'merge') {
            const updatedCamp: Campaign = {
              ...campaign,
              name: backup.campaign.name || campaign.name,
              system: backup.campaign.system || campaign.system,
              diaryText: backup.campaign.diaryText || campaign.diaryText,
            };
            const newEntries: WikiEntry[] = backup.entries
              .filter(
                (candidate) =>
                  !entries.some(
                    (existing) =>
                      existing.category === candidate.category &&
                      areEntryNamesDuplicate(existing.name, candidate.name)
                  )
              )
              .map((e, idx) => ({
                id: `local_imp_${Date.now()}_${idx}`,
                ...e,
                createdBy: user.uid,
              }));
            const mergedEntries = [...entries, ...newEntries];
            setCampaign(updatedCamp);
            setEntries(mergedEntries);
            writeLocalCampaignSnapshot(user.uid, {
              campaign: updatedCamp,
              entries: mergedEntries,
            });
            showToast(
              `Backup importato localmente (+${newEntries.length} schede Wiki).`,
              'success'
            );
            return;
          }

          if (mode === 'merge' && campaign && campaign.id !== 'local_offline') {
            const existingGallery =
              galleryActivatedCampaignId === campaign.id
                ? gallery
                : await fetchGalleryOnce(campaign.id);
            const res = await restoreCampaignBackup(user, backup, {
              mode: 'merge',
              campaignId: campaign.id,
              existingEntries: entries,
              existingGallery,
            });
            showToast(
              `Campagna «${campaign.name}» aggiornata dal backup (+${res.addedEntries} schede, +${res.addedImages} immagini).`,
              'success'
            );
            return;
          }

          const res = await restoreCampaignBackup(user, backup, { mode: 'create' });
          setActiveCampaignId(res.campaignId);
          setChatMessages([]);
          setChatDraftInput('');
          clearBardoAudioCache();
          localStorage.setItem('pf2e_active_campaign', res.campaignId);
          showToast(
            `Campagna «${backup.campaign.name}» importata (${res.addedEntries} schede, ${res.addedImages} immagini).`,
            'success'
          );
        }}
      />
    </div>
  );
}
