import React, { useState } from 'react';
import { Download, Smartphone, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        title="Installa Cronache di Golarion come App"
        className="px-2.5 py-2 bg-[#1e1a16] hover:bg-[#26211c] border border-[#342e27] text-[#ede8e0] font-medium text-xs sm:text-sm rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
      >
        <Download className="w-4 h-4 text-[#d4af37] shrink-0" />
        <span className="hidden md:inline">Installa App</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          title="Aggiungi alla schermata Home su iPhone / iPad"
          className="px-2.5 py-2 bg-[#1e1a16] hover:bg-[#26211c] border border-[#342e27] text-[#ede8e0] font-medium text-xs rounded-lg transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
        >
          <Smartphone className="w-4 h-4 text-[#d4af37] shrink-0" />
          <span className="hidden sm:inline">App iOS</span>
        </button>

        {showIOSGuide && (
          <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-[#1b1815] border border-[#3a332b] rounded-xl max-w-sm w-full p-5 space-y-4">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#2b251f]">
                <h3 className="font-display text-base font-bold text-[#d4af37]">
                  Installa su iPhone / iPad
                </h3>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  className="text-[#9c9285] hover:text-[#ede8e0] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <p className="text-xs text-[#cfc5b7] leading-relaxed">
                1. Tocca il pulsante <strong>Condividi</strong> nella barra di Safari.
                <br />
                2. Scorri verso il basso e tocca <strong>Aggiungi alla schermata Home</strong>.
              </p>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="w-full py-2 rounded-lg bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] text-xs font-bold cursor-pointer"
              >
                Ho capito
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};
