import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Maximize2,
  Minimize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

interface AtlasMap {
  id: string;
  title: string;
  region: string;
  scale: string;
  src: string;
  description: string;
}

const CAMPAIGN_MAPS: AtlasMap[] = [
  {
    id: 'varisia',
    title: 'Mappa della Varisia',
    region: 'Mare Interno · Costa Perduta',
    scale: 'Scala 120 Miglia',
    src: '/assets/aistudio/Varisia_b434a722.jpeg',
    description:
      'Carta geografica completa della Varisia con rotte terrestri, distanze in miglia e insediamenti principali da Brinewall e Riddleport fino a Sandpoint, Magnimar, Kaer Maga e Korvosa.',
  },
];

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.4;

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

export const MapsView: React.FC = () => {
  const [fullscreenMap, setFullscreenMap] = useState<AtlasMap | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [isBrowserFullscreen, setIsBrowserFullscreen] = useState(false);

  const viewerContainerRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const resetTransform = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const openFullscreen = useCallback(
    (map: AtlasMap) => {
      resetTransform();
      setFullscreenMap(map);
    },
    [resetTransform]
  );

  const closeFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
    }
    setFullscreenMap(null);
    resetTransform();
  }, [resetTransform]);

  const adjustZoom = useCallback((delta: number) => {
    setZoom((prev) => {
      const next = clamp(Number((prev + delta).toFixed(2)), MIN_ZOOM, MAX_ZOOM);
      if (next <= MIN_ZOOM) {
        setPan({ x: 0, y: 0 });
      }
      return next;
    });
  }, []);

  const toggleBrowserFullscreen = useCallback(async () => {
    const el = viewerContainerRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (typeof el.requestFullscreen === 'function') {
        await el.requestFullscreen();
      }
    } catch {
      // Fullscreen API may be restricted inside some embedded contexts; overlay still covers viewport
    }
  }, []);

  useEffect(() => {
    const handleFsChange = () => {
      setIsBrowserFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    return () => document.removeEventListener('fullscreenchange', handleFsChange);
  }, []);

  useEffect(() => {
    if (!fullscreenMap) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => undefined);
        } else {
          closeFullscreen();
        }
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        adjustZoom(ZOOM_STEP);
      } else if (e.key === '-') {
        e.preventDefault();
        adjustZoom(-ZOOM_STEP);
      } else if (e.key === '0') {
        e.preventDefault();
        resetTransform();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [fullscreenMap, closeFullscreen, adjustZoom, resetTransform]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.25 : -0.25;
    adjustZoom(step);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (zoom <= 1) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStartRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    setIsDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    setPan({
      x: drag.originX + (e.clientX - drag.startX),
      y: drag.originY + (e.clientY - drag.startY),
    });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartRef.current?.pointerId === e.pointerId) {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      dragStartRef.current = null;
      setIsDragging(false);
    }
  };

  const handleDoubleClick = () => {
    if (zoom > 1.05) {
      resetTransform();
    } else {
      setZoom(2.2);
    }
  };

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <h2 className="font-display text-xl font-bold text-[#d4af37]">
          Mappe Geografiche
        </h2>
        <p className="text-xs text-[#a59b8e]">
          Carte ufficiali della regione per seguire viaggi, distanze in miglia e rotte del party.
        </p>
      </div>

      <div className="space-y-6">
        {CAMPAIGN_MAPS.map((map) => (
          <article
            key={map.id}
            className="bg-[#1b1815] border border-[#2f2923] rounded-xl overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-[#2b251f] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <h3 className="font-display text-lg font-bold text-[#ede8e0] truncate">
                  {map.title}
                </h3>
                <div className="flex flex-wrap items-center gap-2 text-xs text-[#9c9285]">
                  <span>{map.region}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">{map.scale}</span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => openFullscreen(map)}
                className="px-4 py-2 bg-[#d4af37] hover:bg-[#e1be4d] text-[#12100e] font-semibold text-xs sm:text-sm rounded-lg transition-colors inline-flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Maximize2 className="w-4 h-4 shrink-0" />
                <span>Schermo intero</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => openFullscreen(map)}
              aria-label={`Apri ${map.title} a schermo intero`}
              className="w-full bg-[#0e0c0a] block cursor-zoom-in group focus-visible:outline-2 focus-visible:outline-[#d4af37]"
            >
              <img
                src={map.src}
                alt={map.title}
                className="w-full max-h-[72vh] object-contain mx-auto transition-transform duration-300 group-hover:scale-[1.01]"
              />
            </button>

            <div className="px-5 py-3.5 border-t border-[#2b251f] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-[#a59b8e]">
              <p className="leading-relaxed">{map.description}</p>
              <span className="text-[#8f8578] shrink-0">
                Clicca sulla mappa per zoomare e esplorare i dettagli
              </span>
            </div>
          </article>
        ))}
      </div>

      {fullscreenMap && (
        <div
          ref={viewerContainerRef}
          role="dialog"
          aria-modal="true"
          aria-label={fullscreenMap.title}
          className="fixed inset-0 z-50 bg-[#0b0a08]/95 backdrop-blur-xs flex flex-col select-none"
        >
          <div className="px-4 sm:px-6 py-3 border-b border-[#2b251f] bg-[#141210]/95 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <h3 className="font-display text-base sm:text-lg font-bold text-[#d4af37] truncate">
                {fullscreenMap.title}
              </h3>
              <span className="text-xs font-mono tabular-nums text-[#9c9285]">
                {Math.round(zoom * 100)}%
              </span>
            </div>

            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              <button
                type="button"
                onClick={() => adjustZoom(-ZOOM_STEP)}
                disabled={zoom <= MIN_ZOOM}
                title="Riduci zoom (-)"
                aria-label="Riduci zoom"
                className="p-2.5 rounded-lg bg-[#1e1a16] hover:bg-[#2a241e] border border-[#342e27] text-[#ede8e0] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ZoomOut className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={resetTransform}
                disabled={zoom === 1 && pan.x === 0 && pan.y === 0}
                title="Reimposta vista (0)"
                aria-label="Reimposta zoom"
                className="px-3 py-2 rounded-lg bg-[#1e1a16] hover:bg-[#2a241e] border border-[#342e27] text-xs font-medium text-[#ede8e0] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Adatta</span>
              </button>

              <button
                type="button"
                onClick={() => adjustZoom(ZOOM_STEP)}
                disabled={zoom >= MAX_ZOOM}
                title="Ingrandisci (+)"
                aria-label="Ingrandisci"
                className="p-2.5 rounded-lg bg-[#1e1a16] hover:bg-[#2a241e] border border-[#342e27] text-[#ede8e0] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ZoomIn className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={() => void toggleBrowserFullscreen()}
                title={isBrowserFullscreen ? 'Esci da schermo intero' : 'Espandi a tutto schermo'}
                aria-label={isBrowserFullscreen ? 'Esci da schermo intero' : 'Espandi a tutto schermo'}
                className="p-2.5 rounded-lg bg-[#1e1a16] hover:bg-[#2a241e] border border-[#342e27] text-[#d4af37] cursor-pointer"
              >
                {isBrowserFullscreen ? (
                  <Minimize2 className="w-4 h-4" />
                ) : (
                  <Maximize2 className="w-4 h-4" />
                )}
              </button>

              <button
                type="button"
                onClick={closeFullscreen}
                title="Chiudi mappa (Esc)"
                aria-label="Chiudi mappa"
                className="px-3 py-2 rounded-lg bg-[#2a1f16] hover:bg-[#3a2a1d] border border-[#d4af37]/40 text-[#f3d67d] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <X className="w-4 h-4" />
                <span className="hidden sm:inline">Chiudi</span>
              </button>
            </div>
          </div>

          <div
            onWheel={handleWheel}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onDoubleClick={handleDoubleClick}
            className={`flex-1 overflow-hidden relative flex items-center justify-center touch-none ${
              zoom > 1 ? (isDragging ? 'cursor-grabbing' : 'cursor-grab') : 'cursor-zoom-in'
            }`}
          >
            <img
              src={fullscreenMap.src}
              alt={fullscreenMap.title}
              draggable={false}
              style={{
                transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                transition: isDragging ? 'none' : 'transform 140ms ease-out',
              }}
              className="max-w-full max-h-full object-contain select-none pointer-events-none"
            />
          </div>

          <div className="px-4 py-2 border-t border-[#2b251f] bg-[#141210]/90 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-[11px] text-[#8f8578]">
            <span>Rotellina o doppio clic per zoomare</span>
            <span aria-hidden="true">·</span>
            <span>Trascina per spostarti quando ingrandita</span>
            <span aria-hidden="true">·</span>
            <span>Premi Esc per chiudere</span>
          </div>
        </div>
      )}
    </div>
  );
};
