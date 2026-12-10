import React, { useRef, useState } from 'react';
import {
  Check,
  Copy,
  CopyMinus,
  Download,
  Loader2,
  LogOut,
  Plus,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { formatFirestoreErrorMessage } from '../firebase';
import { parseCampaignBackupJson } from '../services/campaignService';
import type { Campaign, CampaignBackupFile, UserMembership } from '../types';

interface CampaignModalProps {
  isOpen: boolean;
  onClose: () => void;
  memberships: UserMembership[];
  activeCampaign: Campaign | null;
  duplicateCount?: number;
  isDeduplicating?: boolean;
  onSelectCampaign: (campaignId: string) => void;
  onCreateCampaign: (name: string, system: string) => Promise<void>;
  onJoinCampaign: (inviteCode: string) => Promise<void>;
  onDeleteCampaign: (campaignId: string, campaignName: string) => Promise<void>;
  onLeaveCampaign: (campaignId: string, campaignName: string) => Promise<void>;
  onExportBackup: () => Promise<void>;
  onImportBackup: (backup: CampaignBackupFile, mode: 'create' | 'merge') => Promise<void>;
  onDeduplicateAll?: () => Promise<void>;
}

export const CampaignModal: React.FC<CampaignModalProps> = ({
  isOpen,
  onClose,
  memberships,
  activeCampaign,
  duplicateCount = 0,
  isDeduplicating = false,
  onSelectCampaign,
  onCreateCampaign,
  onJoinCampaign,
  onDeleteCampaign,
  onLeaveCampaign,
  onExportBackup,
  onImportBackup,
  onDeduplicateAll,
}) => {
  const [newName, setNewName] = useState('');
  const [newSystem, setNewSystem] = useState('Pathfinder 2E');
  const [joinCode, setJoinCode] = useState('');
  const [copied, setCopied] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [pendingBackup, setPendingBackup] = useState<CampaignBackupFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  if (!isOpen) return null;

  const sharedOrigin = window.location.origin.replace('://ais-dev-', '://ais-pre-');
  const inviteUrl = activeCampaign
    ? `${sharedOrigin}/?join=${encodeURIComponent(activeCampaign.inviteCode)}`
    : '';

  const handleCopyInvite = async () => {
    if (!inviteUrl) return;
    await navigator.clipboard.writeText(inviteUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setIsBusy(true);
    setError(null);
    try {
      await onCreateCampaign(newName.trim(), newSystem.trim() || 'Pathfinder 2E');
      setNewName('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? formatFirestoreErrorMessage(err) : 'Errore creazione campagna.');
    } finally {
      setIsBusy(false);
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!joinCode.trim()) return;
    setIsBusy(true);
    setError(null);
    try {
      const cleaned = joinCode.includes('join=')
        ? joinCode.split('join=').pop()?.split('&')[0] || joinCode
        : joinCode;
      await onJoinCampaign(cleaned.trim());
      setJoinCode('');
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? formatFirestoreErrorMessage(err) : 'Impossibile unirsi alla campagna.'
      );
    } finally {
      setIsBusy(false);
    }
  };

  const handleConfirmRemove = async (m: UserMembership) => {
    setIsBusy(true);
    setError(null);
    try {
      if (m.role === 'gm') {
        await onDeleteCampaign(m.campaignId, m.campaignName);
      } else {
        await onLeaveCampaign(m.campaignId, m.campaignName);
      }
      setConfirmingId(null);
    } catch (err) {
      setError(
        err instanceof Error ? formatFirestoreErrorMessage(err) : 'Impossibile rimuovere la campagna.'
      );
    } finally {
      setIsBusy(false);
    }
  };

  const handleExportClick = async () => {
    setIsBusy(true);
    setError(null);
    try {
      await onExportBackup();
    } catch (err) {
      setError(
        err instanceof Error ? formatFirestoreErrorMessage(err) : 'Impossibile esportare il backup JSON.'
      );
    } finally {
      setIsBusy(false);
    }
  };

  const handleBackupFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(null);
    try {
      const text = await file.text();
      const parsed = parseCampaignBackupJson(text);
      setPendingBackup(parsed);
    } catch (err) {
      setPendingBackup(null);
      setError(err instanceof Error ? err.message : 'File JSON non valido.');
    }
  };

  const handleConfirmImportBackup = async (mode: 'create' | 'merge') => {
    if (!pendingBackup) return;
    setIsBusy(true);
    setError(null);
    try {
      await onImportBackup(pendingBackup, mode);
      setPendingBackup(null);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? formatFirestoreErrorMessage(err) : 'Errore durante l’importazione JSON.'
      );
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-[#1b1815] border border-[#3a332b] rounded-xl max-w-xl w-full p-6 flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between pb-3 border-b border-[#2b251f]">
          <h3 className="font-display text-lg font-bold text-[#d4af37] flex items-center gap-2">
            <Users className="w-5 h-5" />
            <span>Campagne &amp; Inviti del Party</span>
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="text-[#9c9285] hover:text-[#ede8e0] cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="py-4 space-y-6 overflow-y-auto flex-1">
          {/* Join by Code (highlighted at top if current campaign has no diary yet) */}
          {(!activeCampaign || !activeCampaign.diaryText.trim()) && (
            <form
              onSubmit={handleJoin}
              className="bg-[#241f18] border border-[#d4af37]/40 rounded-lg p-4 space-y-2.5"
            >
              <label className="block text-xs font-semibold text-[#d4af37]">
                Sei stato invitato? Unisciti alla campagna del tuo Game Master
              </label>
              <p className="text-[11px] text-[#cfc5b7] leading-relaxed">
                Incolla qui il codice invito (es. <span className="font-mono">OTARI77K</span>) o il
                link ricevuto dal tuo GM per accedere subito a diario, Wiki e Bardo del gruppo.
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  placeholder="Codice invito o link..."
                  className="flex-1 bg-[#12100e] border border-[#3a332b] rounded-lg px-3.5 py-2 text-sm text-[#ede8e0] font-mono placeholder-[#6e6459] focus:outline-none focus:border-[#d4af37]"
                />
                <button
                  type="submit"
                  disabled={isBusy || !joinCode.trim()}
                  className="px-4 py-2 bg-[#d4af37] hover:bg-[#e1be4d] text-xs font-bold text-[#12100e] rounded-lg cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  Entra
                </button>
              </div>
            </form>
          )}

          {/* Active Campaign Invite Link */}
          {activeCampaign && (
            <div className="bg-[#12100e] border border-[#2f2923] rounded-lg p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-[#d4af37]">
                  Invita i tuoi giocatori in «{activeCampaign.name}»
                </p>
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(activeCampaign.inviteCode);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  }}
                  className="text-xs font-mono text-[#ede8e0] hover:text-[#d4af37] cursor-pointer"
                  title="Copia solo il codice invito"
                >
                  Codice: {activeCampaign.inviteCode}
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  readOnly
                  value={inviteUrl}
                  className="flex-1 bg-[#1b1815] border border-[#342e27] rounded-md px-3 py-1.5 text-xs font-mono text-[#b9afa2]"
                />
                <button
                  type="button"
                  onClick={handleCopyInvite}
                  className="px-3 py-1.5 rounded-md bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] text-xs font-semibold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
                >
                  {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copied ? 'Copiato' : 'Copia link'}</span>
                </button>
              </div>
              <p className="text-[11px] text-[#8f8578] leading-relaxed">
                Questo link usa l’URL pubblico condiviso (<span className="font-mono">ais-pre-…</span>):
                se il tuo amico vede comunque una pagina di errore, assicurati di aver prima condiviso
                l’app con il pulsante <strong>Share</strong> di AI Studio oppure inviagli solo il codice{' '}
                <span className="font-mono text-[#d4af37]">{activeCampaign.inviteCode}</span> da
                incollare nella finestra <strong>Party</strong>.
              </p>
            </div>
          )}

          {/* Switch / Manage Campaigns */}
          {memberships.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-medium text-[#b9afa2]">Le tue campagne</p>
              <div className="divide-y divide-[#2b251f] border border-[#2f2923] rounded-lg overflow-hidden bg-[#12100e]">
                {memberships.map((m) => {
                  const isCurrent = activeCampaign?.id === m.campaignId;
                  const isConfirming = confirmingId === m.campaignId;
                  const isGm = m.role === 'gm';

                  if (isConfirming) {
                    return (
                      <div
                        key={m.campaignId}
                        className="px-4 py-2.5 bg-[#241516] flex items-center justify-between gap-3"
                      >
                        <p className="text-xs text-[#f3b6ba] truncate">
                          {isGm
                            ? `Eliminare definitivamente «${m.campaignName}» e tutte le schede?`
                            : `Abbandonare la campagna «${m.campaignName}»?`}
                        </p>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmingId(null)}
                            className="px-2.5 py-1 rounded bg-[#26211c] hover:bg-[#312b25] text-xs text-[#d6cec2] cursor-pointer disabled:opacity-50"
                          >
                            Annulla
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleConfirmRemove(m)}
                            className="px-2.5 py-1 rounded bg-[#74282e] hover:bg-[#8d3138] text-xs font-semibold text-white cursor-pointer disabled:opacity-50"
                          >
                            {isBusy ? 'Attendere...' : isGm ? 'Elimina' : 'Abbandona'}
                          </button>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={m.campaignId}
                      className={`flex items-center justify-between gap-2 transition-colors ${
                        isCurrent ? 'bg-[#241f18]' : 'hover:bg-[#1b1815]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onSelectCampaign(m.campaignId);
                          onClose();
                        }}
                        className="flex-1 min-w-0 px-4 py-2.5 flex items-center justify-between gap-3 text-left cursor-pointer"
                      >
                        <span className="text-sm font-medium text-[#ede8e0] truncate">
                          {m.campaignName}
                        </span>
                        <span className="text-xs text-[#9c9285] shrink-0">
                          {isGm ? 'Game Master' : 'Giocatore'}
                          {isCurrent ? ' · Attiva' : ''}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          setError(null);
                          setConfirmingId(m.campaignId);
                        }}
                        title={isGm ? 'Elimina campagna' : 'Abbandona campagna'}
                        aria-label={isGm ? `Elimina ${m.campaignName}` : `Abbandona ${m.campaignName}`}
                        className="mr-2.5 p-1.5 rounded-md text-[#8f8578] hover:text-rose-300 hover:bg-[#2c1517] transition-colors cursor-pointer shrink-0 disabled:opacity-50"
                      >
                        {isGm ? <Trash2 className="w-4 h-4" /> : <LogOut className="w-4 h-4" />}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Join by Code (shown here when active campaign already has a diary) */}
          {Boolean(activeCampaign?.diaryText.trim()) && (
            <form onSubmit={handleJoin} className="space-y-2 pt-2 border-t border-[#2b251f]">
              <label className="block text-xs font-medium text-[#b9afa2]">
                Unisciti a una campagna esistente (codice invito o link)
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  placeholder="Es. OTARI77K"
                  className="flex-1 bg-[#12100e] border border-[#342e27] rounded-lg px-3.5 py-2 text-sm text-[#ede8e0] font-mono placeholder-[#6e6459] focus:outline-none focus:border-[#d4af37]"
                />
                <button
                  type="submit"
                  disabled={isBusy || !joinCode.trim()}
                  className="px-4 py-2 bg-[#26211c] hover:bg-[#312b25] border border-[#3a332b] text-xs font-semibold text-[#ede8e0] rounded-lg cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  Entra
                </button>
              </div>
            </form>
          )}

          {/* Create New Campaign */}
          <form onSubmit={handleCreate} className="space-y-2.5 pt-2 border-t border-[#2b251f]">
            <label className="block text-xs font-medium text-[#b9afa2]">
              Crea una nuova campagna
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Nome campagna (es. Cripta di Gauntlight)"
                className="sm:col-span-2 bg-[#12100e] border border-[#342e27] rounded-lg px-3.5 py-2 text-sm text-[#ede8e0] placeholder-[#6e6459] focus:outline-none focus:border-[#d4af37]"
              />
              <input
                type="text"
                value={newSystem}
                onChange={(e) => setNewSystem(e.target.value)}
                placeholder="Sistema"
                className="bg-[#12100e] border border-[#342e27] rounded-lg px-3.5 py-2 text-sm text-[#ede8e0] focus:outline-none focus:border-[#d4af37]"
              />
            </div>
            <button
              type="submit"
              disabled={isBusy || !newName.trim()}
              className="px-4 py-2 bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] text-xs font-bold rounded-lg inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Crea campagna</span>
            </button>
          </form>

          {/* Duplicate Entries Cleanup */}
          {activeCampaign && duplicateCount > 0 && onDeduplicateAll && (
            <div className="p-3.5 rounded-lg bg-[#241c13] border border-[#d4af37]/35 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="space-y-0.5">
                <p className="text-xs font-semibold text-[#f3d67d]">
                  Trovati {duplicateCount} {duplicateCount === 1 ? 'doppione' : 'doppioni'} nelle schede Wiki
                </p>
                <p className="text-[11px] text-[#b9afa2] leading-relaxed">
                  Unisce descrizioni, ruoli, immagini e ordine cronologico nelle schede migliori ed elimina i duplicati.
                </p>
              </div>
              <button
                type="button"
                disabled={isBusy || isDeduplicating}
                onClick={async () => {
                  setError(null);
                  try {
                    await onDeduplicateAll();
                  } catch (err) {
                    setError(
                      err instanceof Error
                        ? formatFirestoreErrorMessage(err)
                        : 'Errore durante la pulizia dei doppioni.'
                    );
                  }
                }}
                className="px-3.5 py-2 rounded-lg bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 shrink-0"
              >
                {isDeduplicating ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <CopyMinus className="w-3.5 h-3.5" />
                )}
                <span>Pulisci tutti i doppioni ({duplicateCount})</span>
              </button>
            </div>
          )}

          {/* Backup & Restore JSON */}
          <div className="space-y-3 pt-3 border-t border-[#2b251f]">
            <div className="space-y-0.5">
              <p className="text-xs font-medium text-[#b9afa2]">
                Backup locale &amp; Ripristino (.json)
              </p>
              <p className="text-[11px] text-[#8f8578] leading-relaxed">
                Scarica una copia completa (diario, schede Wiki e galleria) sul tuo dispositivo o
                ripristina un backup salvato in precedenza senza consumare letture superflue.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {activeCampaign && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={handleExportClick}
                  className="px-3.5 py-2 bg-[#26211c] hover:bg-[#312b25] border border-[#3a332b] text-xs font-semibold text-[#ede8e0] rounded-lg inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5 text-[#d4af37]" />
                  <span>Esporta «{activeCampaign.name}» (.json)</span>
                </button>
              )}
              <button
                type="button"
                disabled={isBusy}
                onClick={() => backupInputRef.current?.click()}
                className="px-3.5 py-2 bg-[#191613] hover:bg-[#26211c] border border-[#342e27] text-xs font-medium text-[#ede8e0] rounded-lg inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Upload className="w-3.5 h-3.5 text-[#d4af37]" />
                <span>Importa da file .json</span>
              </button>
              <input
                ref={backupInputRef}
                type="file"
                accept=".json,application/json"
                onChange={handleBackupFileSelected}
                className="hidden"
              />
            </div>

            {pendingBackup && (
              <div className="p-3.5 rounded-lg bg-[#241f18] border border-[#d4af37]/45 space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-0.5">
                    <p className="text-xs font-semibold text-[#d4af37]">
                      Backup pronto: «{pendingBackup.campaign.name}»
                    </p>
                    <p className="text-[11px] text-[#cfc5b7] font-mono tabular-nums">
                      {pendingBackup.campaign.diaryText.length.toLocaleString('it-IT')} caratteri
                      diario · {pendingBackup.entries.length} schede Wiki ·{' '}
                      {pendingBackup.gallery.length} immagini
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPendingBackup(null)}
                    className="text-[#9c9285] hover:text-[#ede8e0] cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => handleConfirmImportBackup('create')}
                    className="px-3 py-1.5 bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] text-xs font-bold rounded-md cursor-pointer disabled:opacity-50"
                  >
                    {isBusy ? 'Importazione...' : 'Importa come nuova campagna'}
                  </button>
                  {activeCampaign && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleConfirmImportBackup('merge')}
                      className="px-3 py-1.5 bg-[#191613] hover:bg-[#2a241e] border border-[#3a332b] text-[#ede8e0] text-xs font-medium rounded-md cursor-pointer disabled:opacity-50"
                    >
                      Aggiorna «{activeCampaign.name}»
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {error && (
            <div className="p-3 rounded-lg bg-[#2c1517] border border-[#74282e] text-xs text-[#f3b6ba]">
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
