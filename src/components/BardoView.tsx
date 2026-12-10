import React, { useLayoutEffect, useRef } from 'react';
import {
  BookOpen,
  FolderSync,
  Loader2,
  Pause,
  PenLine,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Users,
  Volume2,
  Wand2,
} from 'lucide-react';
import type { BardVoice, Campaign, ChatMessage } from '../types';
import { parseSessions } from '../utils/campaignUtils';
import { FormattedMessage } from './FormattedMessage';

const VOICE_OPTIONS: Array<{ id: BardVoice; label: string }> = [
  { id: 'Charon', label: 'Voce: Profonda (Charon)' },
  { id: 'Fenrir', label: 'Voce: Epica (Fenrir)' },
  { id: 'Puck', label: 'Voce: Vivace (Puck)' },
];

interface BardoViewProps {
  campaign: Campaign;
  entriesCount: number;
  imagesCount: number;
  messages: ChatMessage[];
  draftInput: string;
  onDraftInputChange: (val: string) => void;
  onSendMessage: (question: string) => Promise<void>;
  onClearChat: () => void;
  onExtractWiki: () => Promise<void>;
  isAsking: boolean;
  isExtracting: boolean;
  extractProgress: { current: number; total: number; added: number } | null;
  onOpenImport: () => void;
  onOpenCampaignModal: () => void;
  onSyncDrive: () => Promise<void>;
  isSyncingDrive: boolean;
  onOpenEditDiary: () => void;
  onLoadDemo: () => Promise<void>;
  selectedVoice: BardVoice;
  onChangeVoice: (voice: BardVoice) => void;
  loadingAudioId: string | null;
  playingAudioId: string | null;
  activeAudioChunk: { msgId: string; index: number; total: number } | null;
  audioResume: {
    msgId: string;
    chunkIndex: number;
    totalChunks: number;
    currentTime: number;
    interrupted?: boolean;
  } | null;
  onToggleSpeak: (msg: ChatMessage) => void;
  onRestartSpeak: (msg: ChatMessage) => void;
  onStopAudio: () => void;
}

const QUICK_PROMPTS = [
  {
    label: 'Recap ultima sessione',
    prompt:
      "Fai un recap chiaro e avvincente in stile 'Nelle puntate precedenti' basato sull'ultima sessione presente nel diario.",
  },
  {
    label: 'Indizi irrisolti',
    prompt: 'Quali sono i misteri, le piste o gli indizi ancora irrisolti emersi finora nel diario?',
  },
  {
    label: 'Antagonisti e minacce',
    prompt: 'Chi sono i principali nemici, fazioni ostili o minacce attive incontrate finora?',
  },
];

export const BardoView: React.FC<BardoViewProps> = ({
  campaign,
  entriesCount,
  imagesCount,
  messages,
  draftInput,
  onDraftInputChange,
  onSendMessage,
  onClearChat,
  onExtractWiki,
  isAsking,
  isExtracting,
  extractProgress,
  onOpenImport,
  onOpenCampaignModal,
  onSyncDrive,
  isSyncingDrive,
  onOpenEditDiary,
  onLoadDemo,
  selectedVoice,
  onChangeVoice,
  loadingAudioId,
  playingAudioId,
  activeAudioChunk,
  audioResume,
  onToggleSpeak,
  onRestartSpeak,
  onStopAudio,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, isAsking]);

  const wordCount = campaign.diaryText.trim()
    ? campaign.diaryText.trim().split(/\s+/).length
    : 0;
  const sessionCount = parseSessions(campaign.diaryText).length;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = draftInput.trim();
    if (!q || isAsking) return;
    onDraftInputChange('');
    await onSendMessage(q);
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
    });
  };

  const handleQuickPrompt = async (q: string) => {
    if (isAsking) return;
    await onSendMessage(q);
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
    });
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
      {/* Main Chat Panel */}
      <div className="lg:col-span-8 bg-[#1b1815] border border-[#2f2923] rounded-xl flex flex-col min-h-[560px] max-h-[75vh]">
        <div className="px-5 py-3 border-b border-[#2b251f] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <BookOpen className="w-4 h-4 text-[#d4af37] shrink-0" />
            <h2 className="font-display text-base font-bold text-[#f3eee4] truncate">
              Interroga le Cronache
            </h2>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <select
              aria-label="Seleziona voce del Bardo"
              value={selectedVoice}
              onChange={(e) => {
                onStopAudio();
                onChangeVoice(e.target.value as BardVoice);
              }}
              className="bg-[#12100e] border border-[#342e27] rounded-md px-2.5 py-1 text-xs text-[#d6cec2] focus:outline-none focus:border-[#d4af37] cursor-pointer"
            >
              {VOICE_OPTIONS.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => {
                onStopAudio();
                onClearChat();
              }}
              className="text-xs text-[#a59b8e] hover:text-[#ede8e0] flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Pulisci chat</span>
            </button>
          </div>
        </div>

        <div ref={scrollRef} className="flex-1 p-5 overflow-y-auto space-y-4">
          {!campaign.diaryText.trim() && (
            <div className="bg-[#241f18] border border-[#d4af37]/35 rounded-lg p-4 space-y-3">
              <div className="space-y-1">
                <p className="text-sm font-semibold text-[#d4af37]">
                  Nessun diario presente in «{campaign.name}»
                </p>
                <p className="text-xs text-[#cfc5b7] leading-relaxed">
                  Se sei un giocatore invitato dal tuo Game Master, probabilmente sei dentro una
                  nuova campagna vuota: entra nella campagna condivisa inserendo il codice invito,
                  oppure collega il diario se sei il GM.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={onOpenCampaignModal}
                  className="px-3 py-1.5 rounded-md bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Users className="w-3.5 h-3.5" />
                  <span>Unisciti con codice invito</span>
                </button>
                <button
                  type="button"
                  onClick={onOpenImport}
                  className="px-3 py-1.5 rounded-md bg-[#191613] hover:bg-[#2b251f] border border-[#3a332b] text-xs font-medium text-[#ede8e0] inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <FolderSync className="w-3.5 h-3.5 text-[#d4af37]" />
                  <span>Collega Drive / Diario</span>
                </button>
              </div>
            </div>
          )}

          {messages.length === 0 ? (
            <div className="bg-[#231f1b] border border-[#342e27] rounded-lg p-5 space-y-2 max-w-2xl">
              <p className="text-sm font-semibold text-[#d4af37]">
                Salute, avventuriero!
              </p>
              <p className="text-sm text-[#cbc2b6] leading-relaxed">
                {campaign.diaryText.trim()
                  ? 'Il diario della campagna è carico e pronto: fai una domanda o usa i pulsanti rapidi qui sotto per interrogare il Bardo.'
                  : 'Collega il tuo documento su Google Drive, incolla gli appunti oppure unisciti alla campagna di un compagno tramite codice invito.'}
              </p>
            </div>
          ) : (
            messages.map((msg) => {
              const isAssistant = msg.role === 'assistant';
              const isLoading = loadingAudioId === msg.id;
              const isPlaying = playingAudioId === msg.id;
              const isResumable =
                !isPlaying &&
                !isLoading &&
                audioResume?.msgId === msg.id &&
                (audioResume.chunkIndex > 0 ||
                  audioResume.currentTime > 1 ||
                  Boolean(audioResume.interrupted));
              const playingLabel =
                activeAudioChunk &&
                activeAudioChunk.msgId === msg.id &&
                activeAudioChunk.total > 1
                  ? `Pausa (${activeAudioChunk.index + 1}/${activeAudioChunk.total})`
                  : 'Metti in pausa';
              const resumeLabel =
                audioResume && audioResume.totalChunks > 1
                  ? `Riprendi (${audioResume.chunkIndex + 1}/${audioResume.totalChunks})`
                  : 'Riprendi lettura';
              return (
                <div
                  key={msg.id}
                  className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                >
                  <div
                    className={
                      msg.role === 'user'
                        ? 'max-w-xl bg-[#2a2319] border border-[#d4af37]/35 rounded-lg px-4 py-3 text-sm text-[#f3eee4]'
                        : 'max-w-2xl bg-[#221e1a] border border-[#342e27] rounded-lg px-4 py-3.5 text-sm text-[#dcd4c8] space-y-3'
                    }
                  >
                    <FormattedMessage content={msg.content} />
                    {isAssistant && (
                      <div className="pt-2 border-t border-[#2f2923] flex flex-wrap items-center justify-end gap-2">
                        {isResumable && (
                          <button
                            type="button"
                            disabled={Boolean(loadingAudioId)}
                            onClick={() => onRestartSpeak(msg)}
                            title="Ricomincia la lettura dall'inizio"
                            className="px-2.5 py-1 rounded-md border border-[#342e27] bg-[#191613] hover:bg-[#2a241e] text-xs font-medium text-[#a59b8e] hover:text-[#f3eee4] inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Dall&apos;inizio</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={Boolean(loadingAudioId) && !isLoading}
                          onClick={() => onToggleSpeak(msg)}
                          className={`px-2.5 py-1 rounded-md border text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${
                            isPlaying
                              ? 'bg-[#5e0b15] border-[#d4af37]/40 text-[#f3d67d]'
                              : isResumable
                              ? 'bg-[#2a2319] hover:bg-[#352c20] border-[#d4af37]/50 text-[#f3d67d]'
                              : 'bg-[#191613] hover:bg-[#2a241e] border-[#342e27] text-[#cfc5b7] hover:text-[#f3eee4]'
                          }`}
                        >
                          {isLoading ? (
                            <>
                              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#d4af37]" />
                              <span>Preparo voce...</span>
                            </>
                          ) : isPlaying ? (
                            <>
                              <Pause className="w-3 h-3 fill-current" />
                              <span>{playingLabel}</span>
                            </>
                          ) : isResumable ? (
                            <>
                              <Play className="w-3 h-3 fill-current text-[#d4af37]" />
                              <span>{resumeLabel}</span>
                            </>
                          ) : (
                            <>
                              <Volume2 className="w-3.5 h-3.5 text-[#d4af37]" />
                              <span>Ascolta il Bardo</span>
                            </>
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}

          {isAsking && (
            <div className="flex justify-start">
              <div className="bg-[#221e1a] border border-[#342e27] rounded-lg px-4 py-3 text-sm text-[#b9afa2]">
                Il Bardo sta consultando le pergamene...
              </div>
            </div>
          )}
        </div>

        {/* Quick Prompts */}
        <div className="px-4 py-2.5 border-t border-[#2b251f] bg-[#161411] flex items-center gap-2 overflow-x-auto">
          {QUICK_PROMPTS.map((qp) => (
            <button
              key={qp.label}
              type="button"
              disabled={isAsking}
              onClick={() => handleQuickPrompt(qp.prompt)}
              className="px-3 py-1.5 rounded-md bg-[#231f1b] hover:bg-[#2d2722] border border-[#38312a] text-xs font-medium text-[#d6cec2] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              {qp.label}
            </button>
          ))}
        </div>

        {/* Input */}
        <form onSubmit={handleSubmit} className="p-3.5 border-t border-[#2b251f] flex gap-2.5">
          <input
            type="text"
            value={draftInput}
            onChange={(e) => onDraftInputChange(e.target.value)}
            placeholder="Chiedi qualcosa sulla campagna (es. Chi ci ha dato la chiave d'argento?)..."
            className="flex-1 bg-[#12100e] border border-[#342e27] rounded-lg px-3.5 py-2.5 text-sm text-[#ede8e0] placeholder-[#736a5e] focus:outline-none focus:border-[#d4af37]"
          />
          <button
            type="submit"
            disabled={isAsking || !draftInput.trim()}
            className="px-4 py-2.5 bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] font-semibold text-sm rounded-lg transition-colors flex items-center gap-2 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <span>Chiedi</span>
            <Send className="w-4 h-4" />
          </button>
        </form>
      </div>

      {/* Side Actions & Campaign Metrics */}
      <div className="lg:col-span-4 flex flex-col gap-5">
        {/* Drive Linkage Card */}
        <div className="bg-[#1b1815] border border-[#2f2923] rounded-xl p-5 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-display text-sm font-bold text-[#d4af37]">
              Collegamento Google Drive
            </h3>
            <FolderSync className="w-4 h-4 text-[#d4af37] shrink-0" />
          </div>

          {campaign.driveFileId ? (
            <div className="space-y-3">
              <div className="space-y-1">
                <p className="text-sm font-medium text-[#ede8e0] truncate">
                  {campaign.driveFileName || 'Documento collegato'}
                </p>
                <p className="text-xs text-[#9c9285] font-mono tabular-nums">
                  {campaign.driveSyncedAt &&
                  typeof (campaign.driveSyncedAt as { toDate?: () => Date }).toDate === 'function'
                    ? `Sincronizzato: ${(campaign.driveSyncedAt as { toDate: () => Date })
                        .toDate()
                        .toLocaleString('it-IT')}`
                    : 'Documento pronto per la sincronizzazione'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onSyncDrive}
                  disabled={isSyncingDrive}
                  className="flex-1 px-3.5 py-2 bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] font-semibold text-xs rounded-lg transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isSyncingDrive ? 'animate-spin' : ''}`} />
                  <span>{isSyncingDrive ? 'Sincronizzazione...' : 'Sincronizza da Drive'}</span>
                </button>
                <button
                  type="button"
                  onClick={onOpenImport}
                  className="px-3 py-2 bg-[#26211c] hover:bg-[#312b25] border border-[#3a332b] text-xs text-[#d6cec2] rounded-lg transition-colors cursor-pointer whitespace-nowrap"
                >
                  Cambia
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-xs text-[#a59b8e] leading-relaxed">
                Il tuo riassunto è su Google Drive? Collegalo qui per leggere anche documenti molto
                lunghi senza limiti di copia-incolla.
              </p>
              <button
                type="button"
                onClick={onOpenImport}
                className="w-full px-4 py-2.5 bg-[#26211c] hover:bg-[#312b25] border border-[#3f372f] text-sm font-semibold text-[#ede8e0] rounded-lg transition-colors flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap"
              >
                <FolderSync className="w-4 h-4 text-[#d4af37]" />
                <span>Collega file da Google Drive</span>
              </button>
            </div>
          )}
        </div>

        {/* AI Extraction Card */}
        <div className="bg-[#1b1815] border border-[#2f2923] rounded-xl p-5 space-y-3.5">
          <h3 className="font-display text-sm font-bold text-[#d4af37]">
            Estrazione Wiki AI
          </h3>
          <p className="text-xs text-[#a59b8e] leading-relaxed">
            Analizza l’intero testo del diario per estrarre e aggiungere automaticamente nuovi PNG,
            Luoghi, Missioni, Tesori, Timeline e Note di Gruppo.
          </p>
          <button
            type="button"
            onClick={onExtractWiki}
            disabled={isExtracting || !campaign.diaryText.trim()}
            className="w-full py-2.5 px-4 bg-[#5e0b15] hover:bg-[#73111d] border border-[#d4af37]/35 text-[#f3d67d] font-semibold text-sm rounded-lg transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <Wand2 className="w-4 h-4 shrink-0" />
            <span>
              {isExtracting && extractProgress
                ? `Sezione ${extractProgress.current}/${extractProgress.total}...`
                : isExtracting
                ? 'Analisi in corso...'
                : 'Genera / Aggiorna Wiki'}
            </span>
          </button>
          {isExtracting && extractProgress && (
            <p className="text-[11px] text-[#cbb67a] font-mono tabular-nums text-center">
              Analisi sezione {extractProgress.current} di {extractProgress.total} ·{' '}
              {extractProgress.added} schede salvate
            </p>
          )}
        </div>

        {/* Campaign Stats */}
        <div className="bg-[#1b1815] border border-[#2f2923] rounded-xl p-5 space-y-4 flex-1 flex flex-col justify-between">
          <div className="space-y-3">
            <h3 className="font-display text-sm font-bold text-[#ede8e0]">
              Stato dell’Archivio
            </h3>
            <dl className="divide-y divide-[#2a241e] text-xs">
              <div className="py-2 flex items-center justify-between">
                <dt className="text-[#a59b8e]">Parole nel diario</dt>
                <dd className="font-mono tabular-nums font-semibold text-[#ede8e0]">
                  {wordCount.toLocaleString('it-IT')}
                </dd>
              </div>
              <div className="py-2 flex items-center justify-between">
                <dt className="text-[#a59b8e]">Sessioni rilevate</dt>
                <dd className="font-mono tabular-nums font-semibold text-[#ede8e0]">
                  {sessionCount}
                </dd>
              </div>
              <div className="py-2 flex items-center justify-between">
                <dt className="text-[#a59b8e]">Schede catalogate</dt>
                <dd className="font-mono tabular-nums font-semibold text-[#ede8e0]">
                  {entriesCount}
                </dd>
              </div>
              <div className="py-2 flex items-center justify-between">
                <dt className="text-[#a59b8e]">Immagini e mappe</dt>
                <dd className="font-mono tabular-nums font-semibold text-[#ede8e0]">
                  {imagesCount}
                </dd>
              </div>
            </dl>
          </div>

          <div className="space-y-2 pt-2">
            <button
              type="button"
              onClick={onOpenEditDiary}
              className="w-full py-2 px-3 bg-[#24201c] hover:bg-[#2e2924] border border-[#38312a] text-xs font-medium text-[#dcd4c8] rounded-lg transition-colors flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <PenLine className="w-3.5 h-3.5" />
              <span>Modifica testo diario</span>
            </button>
            <button
              type="button"
              onClick={onLoadDemo}
              className="w-full py-2 px-3 bg-transparent hover:bg-[#231f1b] border border-[#2c2620] text-xs text-[#9c9285] rounded-lg transition-colors cursor-pointer"
            >
              Carica campagna di esempio (PF2E)
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
