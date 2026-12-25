import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { extractMatchedGlossaryTerms } from '../core/scientificGlossary.ts';
import {
  ArrowRight,
  Plus,
  X,
  Languages,
  Calculator,
  Sparkles,
  Paperclip,
  Mic,
  StickyNote,
  Highlighter,
  Stamp,
  Trash2,
  Pin,
  Undo2,
  Redo2,
  Check,
  Square,
  FileText,
  ZoomIn,
  Image as ImageIcon,
  Video,
  Music,
  Copy,
  GripHorizontal,
  Minimize2,
  Maximize2,
  AlertTriangle,
  ExternalLink,
  Loader2,
  RefreshCw,
  Moon,
  Sun,
  Search,
  ChevronUp,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  Layers,
  MoreVertical,
  RotateCw,
  FileOutput,
  BookOpen,
  SquarePen,
  FileCog,
  Share2,
  LayoutGrid,
  Pause,
  PenTool,
  Eraser,
  Minus,
  ArrowUpRight,
  Volume2,
  Crop,
} from 'lucide-react';
import {
  PdfReaderSheets,
  type PdfPageTone,
  type PdfRotation,
  type PdfScrollMode,
  type PdfScrollSpeed,
} from './PdfReaderSheets.tsx';
import { PdfSignaturePad } from './PdfSignaturePad.tsx';
import {
  exportAnnotatedPdfBytes,
  extractFullDocumentText,
  extractPagesPdfBytes,
  hitTestStroke,
  loadPdfMetadataSummary,
  loadPdfOutlineItems,
  mergePdfBytes,
  parsePageRangeInput,
  type EmbeddedImagePin,
  type PdfMetadataSummary,
  type PdfOutlineItem,
  type StrokeToolKind,
} from '../core/pdfTools.ts';
const LazyCalculatorScreen = React.lazy(() =>
  import('../screens/CalculatorScreen.tsx').then((m) => ({ default: m.CalculatorScreen }))
);
import { useBackHandler } from '../core/androidBack.ts';
import {
  getDocumentIndex,
  indexDocumentInBackground,
  searchIndexedPages,
  type PdfSearchHit,
} from '../core/localPdfIndex.ts';
import { getPdfBytes } from '../core/db.ts';
import { acquireScreenWakeLock, type WakeLockSentinelLike } from '../core/wakeLock.ts';
import {
  compressAndReadImageFile,
  formatDurationSeconds,
  formatMediaBytes,
  probeMediaMetadata,
} from '../core/mediaAssets.ts';
import {
  formatInAppMicError,
  isEmbeddedIframeContext,
  startResilientAudioCapture,
  type ResilientAudioSession,
} from '../core/audioRecorder.ts';
import { unifiedAiService } from '../core/unifiedAiService.ts';
import { saveTranslationMemory, translateOfflineLocal } from '../core/offlineTranslator.ts';
import { PdfTranslateStudio, type TranslateHistoryItem } from './PdfTranslateStudio.tsx';
import { hasCloudUploadConsent } from '../core/cloudAuth.ts';
import { CloudConsentModal } from '../ui/CloudConsentModal.tsx';
import { SelfQuizModal } from '../ui/SelfQuizModal.tsx';
import { ReaderFlashcardsModal } from '../ui/ReaderFlashcardsModal.tsx';
import type { Annotation, Flashcard } from '../contract/types.ts';
import {
  annotationToPdfPin,
  pdfPinToAnnotationInput,
  sortPdfPins,
} from '../core/annotationSync.ts';
import {
  getAnnotationsForDocument,
  migrateLegacyPdfPinsForDoc,
  saveEntity,
  softDeleteEntity,
} from '../core/db.ts';
import { DATA_UPDATED_EVENT } from '../core/aiWorkspaceExecutor.ts';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// --- أنواع البيانات للملصقات والرسومات ---
export interface PdfPinItem {
  id: string;
  pageNumber: number;
  xPct: number; // 0..100
  yPct: number; // 0..100
  kind:
    | 'stamp'
    | 'note'
    | 'voice'
    | 'image'
    | 'video'
    | 'file'
    | 'translation'
    | 'ai'
    | 'calc';
  label: string;
  content?: string;
  mediaId?: string; // مخزّن كـ Blob في IndexedDB
  fileName?: string;
  fileMime?: string;
  sizeBytes?: number;
  durationSec?: number;
  width?: number;
  height?: number;
  fileDataUrl?: string; // توافق رجعي مع الملصقات القديمة إن وجدت
  createdAt: number;
}

type PendingPinDraft = Omit<PdfPinItem, 'id' | 'pageNumber' | 'xPct' | 'yPct' | 'createdAt'> & {
  pendingBlob?: Blob;
};

export interface StrokePath {
  id: string;
  tool?: Exclude<StrokeToolKind, 'eraser'>;
  color: string;
  width: number;
  opacity: number;
  points: { x: number; y: number }[]; // نسب مئوية 0..100
}

interface PinMediaRecord {
  id: string;
  blob: Blob;
  mimeType: string;
  fileName?: string;
  sizeBytes: number;
  durationSec?: number;
  width?: number;
  height?: number;
  createdAt: number;
}

const STAMPS = [
  { id: 'imp', emoji: '⭐', label: 'مهم' },
  { id: 'law', emoji: '📐', label: 'قانون' },
  { id: 'que', emoji: '❓', label: 'سؤال' },
  { id: 'rev', emoji: '🔁', label: 'مراجعة' },
  { id: 'ok', emoji: '✅', label: 'مفهوم' },
];

const PEN_COLORS = [
  { id: 'yellow', hex: '#facc15', opacity: 0.38, width: 14 },
  { id: 'green', hex: '#4ade80', opacity: 0.38, width: 14 },
  { id: 'pink', hex: '#f472b6', opacity: 0.38, width: 14 },
  { id: 'sky', hex: '#38bdf8', opacity: 0.38, width: 14 },
  { id: 'blue', hex: '#2563eb', opacity: 0.92, width: 3 },
  { id: 'red', hex: '#dc2626', opacity: 0.92, width: 3 },
  { id: 'black', hex: '#0f172a', opacity: 0.95, width: 3 },
];

// --- التخزين المحلي الأوفلاين في IndexedDB (الملصقات + الوسائط بصيغة Blob) ---
const PDF_DB_NAME = 'smax_pdf_annotations_db';
const PDF_DB_VERSION = 2;
const PDF_STORE = 'doc_annotations';
const PDF_MEDIA_STORE = 'pin_media_blobs';

let cachedPdfAnnDbPromise: Promise<IDBDatabase> | null = null;
const strokeWriteQueues = new Map<string, Promise<void>>();

function openPdfAnnotationsDb(): Promise<IDBDatabase> {
  if (cachedPdfAnnDbPromise) return cachedPdfAnnDbPromise;
  cachedPdfAnnDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    try {
      const req = indexedDB.open(PDF_DB_NAME, PDF_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PDF_STORE)) {
          db.createObjectStore(PDF_STORE);
        }
        if (!db.objectStoreNames.contains(PDF_MEDIA_STORE)) {
          db.createObjectStore(PDF_MEDIA_STORE);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {}
          cachedPdfAnnDbPromise = null;
        };
        db.onclose = () => {
          cachedPdfAnnDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        cachedPdfAnnDbPromise = null;
        reject(req.error ?? new Error('IndexedDB open failed'));
      };
    } catch (err) {
      cachedPdfAnnDbPromise = null;
      reject(err);
    }
  });
  return cachedPdfAnnDbPromise;
}

function saveDocStrokes(docId: string, strokes: Record<number, StrokePath[]>) {
  const prev = strokeWriteQueues.get(docId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      try {
        const db = await openPdfAnnotationsDb();
        await new Promise<void>((resolve) => {
          const tx = db.transaction(PDF_STORE, 'readwrite');
          const store = tx.objectStore(PDF_STORE);
          const getReq = store.get(docId);
          getReq.onsuccess = () => {
            const existing =
              (getReq.result as { pins?: PdfPinItem[]; strokes?: Record<number, StrokePath[]> } | undefined) || {};
            store.put(
              {
                pins: Array.isArray(existing.pins) ? existing.pins : [],
                strokes,
              },
              docId
            );
          };
          getReq.onerror = () => {
            store.put({ pins: [], strokes }, docId);
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        });
      } catch {}
    });
  strokeWriteQueues.set(docId, next);
}

function loadDocAnnotations(
  docId: string
): Promise<{ pins: PdfPinItem[]; strokes: Record<number, StrokePath[]> }> {
  return openPdfAnnotationsDb()
    .then(
      (db) =>
        new Promise<{ pins: PdfPinItem[]; strokes: Record<number, StrokePath[]> }>((resolve) => {
          try {
            const tx = db.transaction(PDF_STORE, 'readonly');
            const getReq = tx.objectStore(PDF_STORE).get(docId);
            getReq.onsuccess = () => {
              resolve(getReq.result || { pins: [], strokes: {} });
            };
            getReq.onerror = () => resolve({ pins: [], strokes: {} });
          } catch {
            resolve({ pins: [], strokes: {} });
          }
        })
    )
    .catch(() => ({ pins: [], strokes: {} }));
}

async function savePinMediaBlob(record: PinMediaRecord): Promise<void> {
  const db = await openPdfAnnotationsDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(PDF_MEDIA_STORE, 'readwrite');
    tx.objectStore(PDF_MEDIA_STORE).put(record, record.id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to save media blob'));
  });
}

async function getPinMediaBlob(mediaId: string): Promise<PinMediaRecord | null> {
  if (!mediaId) return null;
  try {
    const db = await openPdfAnnotationsDb();
    return await new Promise<PinMediaRecord | null>((resolve) => {
      const tx = db.transaction(PDF_MEDIA_STORE, 'readonly');
      const req = tx.objectStore(PDF_MEDIA_STORE).get(mediaId);
      req.onsuccess = () => resolve((req.result as PinMediaRecord) || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function deletePinMediaBlob(mediaId: string): Promise<void> {
  if (!mediaId) return;
  try {
    const db = await openPdfAnnotationsDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(PDF_MEDIA_STORE, 'readwrite');
      tx.objectStore(PDF_MEDIA_STORE).delete(mediaId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
}

function getSupportedVideoMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

// --- تحميل مكتبة pdf.js بأمان (مضبوطة على الحزمة المحلية العاملة أوفلاين) ---
async function getPdfJsLib(): Promise<any> {
  if (pdfjsLib?.GlobalWorkerOptions && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  }
  return pdfjsLib;
}

// --- نافذة عائمة قابلة للسحب دون حجب تمرير الكتاب خلفها ---
const FloatingDraggableCard: React.FC<{
  title: string;
  icon?: React.ReactNode;
  initialPos?: { x: number; y: number };
  widthClass?: string;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  extraActions?: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
}> = ({
  title,
  icon,
  initialPos,
  widthClass = 'w-[min(92vw,360px)]',
  collapsed = false,
  onToggleCollapse,
  extraActions,
  onClose,
  children,
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [offset, setOffset] = useState<{ x: number; y: number }>(() => {
    if (initialPos) return initialPos;
    if (typeof window === 'undefined') return { x: 12, y: 64 };
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const estW = Math.min(vw * 0.94, 356);
    const estH = Math.min(vh - 140, 500);
    return {
      x: Math.max(8, Math.round((vw - estW) / 2)),
      y: Math.max(56, Math.round((vh - estH) / 2)),
    };
  });
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const clampPos = useCallback((nx: number, ny: number) => {
    if (typeof window === 'undefined') return { x: nx, y: ny };
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cardW = cardRef.current?.offsetWidth || Math.min(vw * 0.94, 356);
    const cardH = cardRef.current?.offsetHeight || 220;
    const maxX = Math.max(8, vw - cardW - 8);
    const maxY = Math.max(56, vh - cardH - 72);
    return {
      x: Math.max(8, Math.min(maxX, Math.round(nx))),
      y: Math.max(56, Math.min(maxY, Math.round(ny))),
    };
  }, []);

  useLayoutEffect(() => {
    setOffset((prev) => clampPos(prev.x, prev.y));
  }, [clampPos, collapsed]);

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a, input')) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
    };
  };

  const handleHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragStateRef.current;
    if (!st || st.pointerId !== e.pointerId) return;
    const next = clampPos(st.origX + (e.clientX - st.startX), st.origY + (e.clientY - st.startY));
    setOffset(next);
  };

  const handleHeaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current?.pointerId === e.pointerId) {
      dragStateRef.current = null;
    }
  };

  useEffect(() => {
    const onResize = () => {
      setOffset((prev) => clampPos(prev.x, prev.y));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [clampPos]);

  return (
    <div
      ref={cardRef}
      data-floating-card="true"
      dir="rtl"
      style={{ left: `${offset.x}px`, top: `${offset.y}px` }}
      onClick={(e) => e.stopPropagation()}
      className={`fixed z-[52] ${widthClass} max-h-[calc(100dvh-136px)] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden`}
    >
      <div
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={handleHeaderPointerUp}
        onPointerCancel={handleHeaderPointerUp}
        className="px-3 py-2 bg-slate-50/95 dark:bg-slate-950/95 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing touch-none select-none shrink-0"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <GripHorizontal className="w-4 h-4 text-slate-400 shrink-0" />
          {icon}
          <span className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
            {title}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {extraActions}
          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              className="w-8 h-8 rounded-lg hover:bg-slate-200/70 dark:hover:bg-slate-800 flex items-center justify-center text-slate-600 dark:text-slate-300"
              aria-label={collapsed ? 'توسيع' : 'تصغير'}
            >
              {collapsed ? <Maximize2 className="w-3.5 h-3.5" /> : <Minimize2 className="w-3.5 h-3.5" />}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-lg hover:bg-slate-200/70 dark:hover:bg-slate-800 flex items-center justify-center text-slate-600 dark:text-slate-300"
            aria-label="إغلاق"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {!collapsed && <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">{children}</div>}
    </div>
  );
};

// --- مكون صفحة PDF واحدة عالية الدقة (Crisp High-DPI + Virtualized Lazy Render) ---
const PdfHighDpiPage: React.FC<{
  pdfDoc: any;
  pageNumber: number;
  isActiveWindow: boolean;
  containerWidth: number;
  zoom: number;
  nightPageMode?: boolean;
  pageTone?: PdfPageTone;
  rotation?: PdfRotation;
  scrollRootRef: React.RefObject<HTMLDivElement | null>;
  pins: PdfPinItem[];
  strokes: StrokePath[];
  drawMode: boolean;
  activeTool: StrokeToolKind;
  strokeWidthScale: number;
  activePen: (typeof PEN_COLORS)[0];
  pendingPinDraft: PendingPinDraft | null;
  translateSelectMode?: boolean;
  onRegionSelected?: (
    pageNumber: number,
    rectPct: { x1: number; y1: number; x2: number; y2: number },
    croppedDataUrl: string,
    mimeType: string
  ) => void;
  onPlacePin: (pageNumber: number, xPct: number, yPct: number) => void;
  onSelectPin: (pin: PdfPinItem) => void;
  onAddStroke: (pageNumber: number, stroke: StrokePath) => void;
  onEraseStroke: (pageNumber: number, strokeId: string) => void;
  onPageVisible: (pageNumber: number) => void;
}> = ({
  pdfDoc,
  pageNumber,
  isActiveWindow,
  containerWidth,
  zoom,
  nightPageMode = false,
  pageTone,
  rotation = 0,
  scrollRootRef,
  pins,
  strokes,
  drawMode,
  activeTool,
  strokeWidthScale,
  activePen,
  pendingPinDraft,
  translateSelectMode = false,
  onRegionSelected,
  onPlacePin,
  onSelectPin,
  onAddStroke,
  onEraseStroke,
  onPageVisible,
}) => {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderTaskRef = useRef<any>(null);
  const [aspectRatio, setAspectRatio] = useState<number>(1.414);
  const [isInViewport, setIsInViewport] = useState<boolean>(isActiveWindow);
  const [rendered, setRendered] = useState<boolean>(false);
  const [pageError, setPageError] = useState<boolean>(false);
  const [retryTick, setRetryTick] = useState<number>(0);
  const [currentStroke, setCurrentStroke] = useState<StrokePath | null>(null);
  const [regionDrag, setRegionDrag] = useState<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);

  const shouldRender = isActiveWindow || isInViewport;

  useEffect(() => {
    const el = wrapperRef.current;
    if (!el) return;
    const rootEl = scrollRootRef.current;
    const nearObs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.rootBounds && entry.rootBounds.height === 0) continue;
          setIsInViewport(entry.isIntersecting);
        }
      },
      { root: rootEl, rootMargin: '40px 0px', threshold: 0.01 }
    );
    nearObs.observe(el);

    const visibleObs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (
            entry.isIntersecting &&
            (entry.intersectionRatio >= 0.45 ||
              entry.boundingClientRect.height > (rootEl?.clientHeight || window.innerHeight) * 0.8)
          ) {
            onPageVisible(pageNumber);
          }
        }
      },
      { root: rootEl, threshold: [0.15, 0.45, 0.75] }
    );
    visibleObs.observe(el);

    return () => {
      nearObs.disconnect();
      visibleObs.disconnect();
    };
  }, [pageNumber, onPageVisible, scrollRootRef]);

  useEffect(() => {
    const canvasEl = canvasRef.current;
    return () => {
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {}
        renderTaskRef.current = null;
      }
      if (canvasEl) {
        canvasEl.width = 0;
        canvasEl.height = 0;
      }
    };
  }, []);

  useEffect(() => {
    if (!shouldRender) {
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {}
        renderTaskRef.current = null;
      }
      if (canvasRef.current) {
        const ctx = canvasRef.current.getContext('2d');
        ctx?.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
        canvasRef.current.width = 0;
        canvasRef.current.height = 0;
      }
      setRendered(false);
      return;
    }

    let cancelled = false;
    if (!pdfDoc || !canvasRef.current || containerWidth <= 0) return;

    const timer = setTimeout(async () => {
      try {
        setPageError(false);
        if (renderTaskRef.current) {
          try {
            renderTaskRef.current.cancel();
          } catch {}
          renderTaskRef.current = null;
        }

        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1, rotation });
        setAspectRatio(baseViewport.height / baseViewport.width);

        const fitScale = containerWidth / baseViewport.width;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        let targetScale = fitScale * zoom * dpr;
        const maxDim = 3072;
        const maxPixels = 8000000;
        const rawW = baseViewport.width * targetScale;
        const rawH = baseViewport.height * targetScale;
        if (rawW > maxDim || rawH > maxDim) {
          targetScale *= Math.min(maxDim / rawW, maxDim / rawH);
        }
        const cappedW = baseViewport.width * targetScale;
        const cappedH = baseViewport.height * targetScale;
        if (cappedW * cappedH > maxPixels) {
          targetScale *= Math.sqrt(maxPixels / (cappedW * cappedH));
        }
        const renderViewport = page.getViewport({ scale: targetScale, rotation });

        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        canvas.width = Math.max(1, Math.floor(renderViewport.width));
        canvas.height = Math.max(1, Math.floor(renderViewport.height));
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const task = page.render({
          canvas,
          canvasContext: ctx,
          viewport: renderViewport,
        });
        renderTaskRef.current = task;
        await task.promise;

        if (renderTaskRef.current === task) {
          renderTaskRef.current = null;
        }
        if (cancelled) return;
        setRendered(true);
      } catch (err: any) {
        if (err?.name !== 'RenderingCancelledException') {
          console.error(`PDF page ${pageNumber} render failed:`, err);
          if (!cancelled) setPageError(true);
        }
      }
    }, 50);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {}
        renderTaskRef.current = null;
      }
    };
  }, [pdfDoc, pageNumber, containerWidth, zoom, rotation, shouldRender, retryTick]);

  const getRelativePct = (clientX: number, clientY: number) => {
    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!rect) return { x: 50, y: 50 };
    const x = Math.max(2, Math.min(98, ((clientX - rect.left) / rect.width) * 100));
    const y = Math.max(2, Math.min(98, ((clientY - rect.top) / rect.height) * 100));
    return { x, y };
  };

  const handleSurfaceClick = (e: React.MouseEvent) => {
    if (!pendingPinDraft) return;
    const { x, y } = getRelativePct(e.clientX, e.clientY);
    onPlacePin(pageNumber, x, y);
  };

  const tryEraseAt = (pt: { x: number; y: number }) => {
    for (let i = strokes.length - 1; i >= 0; i -= 1) {
      if (hitTestStroke(strokes[i], pt.x, pt.y, 3.6)) {
        onEraseStroke(pageNumber, strokes[i].id);
        return;
      }
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (translateSelectMode) {
      e.stopPropagation();
      e.preventDefault();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const pt = getRelativePct(e.clientX, e.clientY);
      setRegionDrag({ x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y });
      return;
    }
    if (!drawMode) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const pt = getRelativePct(e.clientX, e.clientY);
    if (activeTool === 'eraser') {
      tryEraseAt(pt);
      return;
    }
    const isHighlighter = activeTool === 'highlighter';
    const baseW = isHighlighter ? 14 : 3.2;
    setCurrentStroke({
      id: `st-${Date.now()}`,
      tool: activeTool,
      color: activePen.hex,
      width: Math.max(1.5, baseW * strokeWidthScale),
      opacity: isHighlighter ? 0.36 : Math.max(0.88, activePen.opacity),
      points: [pt],
    });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (translateSelectMode && regionDrag) {
      e.stopPropagation();
      const pt = getRelativePct(e.clientX, e.clientY);
      setRegionDrag((prev) => (prev ? { ...prev, x2: pt.x, y2: pt.y } : null));
      return;
    }
    if (!drawMode) return;
    if (activeTool === 'eraser') {
      if (e.buttons > 0 || e.pointerType === 'touch') {
        tryEraseAt(getRelativePct(e.clientX, e.clientY));
      }
      return;
    }
    if (!currentStroke) return;
    e.stopPropagation();
    const pt = getRelativePct(e.clientX, e.clientY);
    if (activeTool === 'line' || activeTool === 'rect' || activeTool === 'arrow') {
      setCurrentStroke((prev) => (prev ? { ...prev, points: [prev.points[0], pt] } : null));
    } else {
      setCurrentStroke((prev) => (prev ? { ...prev, points: [...prev.points, pt] } : null));
    }
  };

  const handlePointerUp = () => {
    if (translateSelectMode && regionDrag) {
      const rectPct = {
        x1: Math.min(regionDrag.x1, regionDrag.x2),
        y1: Math.min(regionDrag.y1, regionDrag.y2),
        x2: Math.max(regionDrag.x1, regionDrag.x2),
        y2: Math.max(regionDrag.y1, regionDrag.y2),
      };
      setRegionDrag(null);
      if (rectPct.x2 - rectPct.x1 >= 2.5 && rectPct.y2 - rectPct.y1 >= 2.0 && onRegionSelected) {
        const srcCanvas = canvasRef.current;
        if (srcCanvas && srcCanvas.width > 0 && srcCanvas.height > 0) {
          const pad = 0.6;
          const sx = Math.max(0, Math.floor(((rectPct.x1 - pad) / 100) * srcCanvas.width));
          const sy = Math.max(0, Math.floor(((rectPct.y1 - pad) / 100) * srcCanvas.height));
          const sw = Math.min(
            srcCanvas.width - sx,
            Math.max(1, Math.ceil(((rectPct.x2 - rectPct.x1 + pad * 2) / 100) * srcCanvas.width))
          );
          const sh = Math.min(
            srcCanvas.height - sy,
            Math.max(1, Math.ceil(((rectPct.y2 - rectPct.y1 + pad * 2) / 100) * srcCanvas.height))
          );
          const maxDim = 1400;
          const scale = sw > maxDim || sh > maxDim ? Math.min(maxDim / sw, maxDim / sh) : 1;
          const outCanvas = document.createElement('canvas');
          outCanvas.width = Math.max(1, Math.round(sw * scale));
          outCanvas.height = Math.max(1, Math.round(sh * scale));
          const octx = outCanvas.getContext('2d');
          if (octx) {
            octx.fillStyle = '#ffffff';
            octx.fillRect(0, 0, outCanvas.width, outCanvas.height);
            octx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, outCanvas.width, outCanvas.height);
            const dataUrl = outCanvas.toDataURL('image/jpeg', 0.86);
            onRegionSelected(pageNumber, rectPct, dataUrl, 'image/jpeg');
          }
        }
      }
      return;
    }
    if (!drawMode || !currentStroke) return;
    if (currentStroke.points.length > 1) {
      onAddStroke(pageNumber, currentStroke);
    }
    setCurrentStroke(null);
  };

  const displayWidth = containerWidth * zoom;
  const displayHeight = displayWidth * aspectRatio;

  const pinBadgeIcon = (pin: PdfPinItem) => {
    switch (pin.kind) {
      case 'stamp':
        return <span className="text-sm leading-none">{pin.content || '⭐'}</span>;
      case 'image':
        return <ImageIcon className="w-3.5 h-3.5 text-emerald-600" />;
      case 'video':
        return <Video className="w-3.5 h-3.5 text-purple-600" />;
      case 'file':
        return <Paperclip className="w-3.5 h-3.5 text-teal-600" />;
      case 'voice':
        return <Mic className="w-3.5 h-3.5 text-sky-600" />;
      case 'translation':
        return <Languages className="w-3.5 h-3.5 text-indigo-600" />;
      case 'ai':
        return <Sparkles className="w-3.5 h-3.5 text-violet-600" />;
      case 'calc':
        return <Calculator className="w-3.5 h-3.5 text-blue-600" />;
      default:
        return <StickyNote className="w-3.5 h-3.5 text-amber-600" />;
    }
  };

  return (
    <div
      ref={wrapperRef}
      id={`pdf-page-${pageNumber}`}
      dir="ltr"
      onClick={handleSurfaceClick}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
      className={`relative mx-auto ${
        (pageTone ?? (nightPageMode ? 'night' : 'normal')) === 'night'
          ? 'bg-[#12161f]'
          : (pageTone ?? 'normal') === 'sepia'
            ? 'bg-[#f4ebd3]'
            : 'bg-white'
      } shadow-md rounded-sm overflow-hidden select-none shrink-0 ${
        pendingPinDraft ? 'ring-2 ring-blue-500 cursor-crosshair' : ''
      } ${translateSelectMode ? 'ring-2 ring-indigo-500 touch-none cursor-crosshair' : ''} ${
        drawMode ? 'touch-none cursor-crosshair' : ''
      }`}
    >
      <canvas
        ref={canvasRef}
        className={`w-full h-full block transition-[filter] duration-200 ${
          (pageTone ?? (nightPageMode ? 'night' : 'normal')) === 'night'
            ? 'pdf-canvas-night'
            : (pageTone ?? 'normal') === 'sepia'
              ? 'pdf-canvas-sepia'
              : ''
        }`}
      />

      {!rendered && !pageError && (
        <div
          aria-hidden="true"
          className={`absolute inset-0 ${
            nightPageMode ? 'bg-slate-900' : 'bg-white'
          } p-6 space-y-3 pointer-events-none`}
        >
          <div className="h-4 w-1/2 rounded bg-slate-200/80 dark:bg-slate-800 animate-pulse" />
          <div className="h-3 w-full rounded bg-slate-100 dark:bg-slate-800/70 animate-pulse" />
          <div className="h-3 w-11/12 rounded bg-slate-100 dark:bg-slate-800/70 animate-pulse" />
          <div className="h-3 w-4/5 rounded bg-slate-100 dark:bg-slate-800/70 animate-pulse" />
        </div>
      )}

      {pageError && (
        <div
          dir="rtl"
          className="absolute inset-0 bg-slate-50 flex flex-col items-center justify-center gap-2 p-4 text-center"
        >
          <p className="text-xs text-rose-600 font-medium">تعذّر عرض الصفحة {pageNumber}</p>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setRetryTick((n) => n + 1);
            }}
            className="px-3 py-1.5 rounded-lg bg-blue-600 text-white text-xs font-bold"
          >
            إعادة المحاولة
          </button>
        </div>
      )}

      {/* طبقة التظليل والرسم الحر والأشكال SVG */}
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className="absolute inset-0 w-full h-full pointer-events-none"
      >
        {[...strokes, ...(currentStroke ? [currentStroke] : [])].map((st) => {
          const tool = st.tool ?? (st.opacity < 0.7 ? 'highlighter' : 'pen');
          const sw = st.width / 4;
          if (tool === 'rect' && st.points.length >= 2) {
            const p1 = st.points[0];
            const p2 = st.points[st.points.length - 1];
            return (
              <rect
                key={st.id}
                x={Math.min(p1.x, p2.x)}
                y={Math.min(p1.y, p2.y)}
                width={Math.abs(p2.x - p1.x)}
                height={Math.abs(p2.y - p1.y)}
                fill="none"
                stroke={st.color}
                strokeWidth={sw}
                strokeOpacity={st.opacity}
                rx="0.4"
              />
            );
          }
          if ((tool === 'line' || tool === 'arrow') && st.points.length >= 2) {
            const p1 = st.points[0];
            const p2 = st.points[st.points.length - 1];
            const ang = Math.atan2(p2.y - p1.y, p2.x - p1.x);
            const hl = Math.max(2.6, sw * 2.5);
            const a1x = p2.x - hl * Math.cos(ang - Math.PI / 6);
            const a1y = p2.y - hl * Math.sin(ang - Math.PI / 6);
            const a2x = p2.x - hl * Math.cos(ang + Math.PI / 6);
            const a2y = p2.y - hl * Math.sin(ang + Math.PI / 6);
            return (
              <g key={st.id} stroke={st.color} strokeWidth={sw} strokeOpacity={st.opacity} strokeLinecap="round">
                <line x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} />
                {tool === 'arrow' && (
                  <polyline
                    fill="none"
                    strokeLinejoin="round"
                    points={`${a1x},${a1y} ${p2.x},${p2.y} ${a2x},${a2y}`}
                  />
                )}
              </g>
            );
          }
          return (
            <polyline
              key={st.id}
              fill="none"
              stroke={st.color}
              strokeWidth={sw}
              strokeOpacity={st.opacity}
              strokeLinecap="round"
              strokeLinejoin="round"
              points={st.points.map((p) => `${p.x},${p.y}`).join(' ')}
            />
          );
        })}
      </svg>

      {/* أيقونات الملصقات والوسائط المثبتة على الصفحة */}
      {pins.map((pin) => (
        <button
          key={pin.id}
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onSelectPin(pin);
          }}
          style={{ left: `${pin.xPct}%`, top: `${pin.yPct}%` }}
          className={`absolute -translate-x-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-white/95 dark:bg-slate-900/95 border border-slate-200 dark:border-slate-700 shadow-md flex items-center justify-center active:scale-110 transition z-20 cursor-pointer ${
            translateSelectMode ? 'pointer-events-none opacity-45' : ''
          }`}
          title={pin.label}
        >
          {pinBadgeIcon(pin)}
        </button>
      ))}

      {/* طبقة التحديد البصري لجزء من الصفحة للترجمة */}
      {translateSelectMode && (
        <div
          aria-hidden="true"
          className={`absolute inset-0 z-30 pointer-events-none transition-colors ${
            regionDrag ? 'bg-transparent' : 'bg-indigo-950/12'
          }`}
        >
          {regionDrag && (() => {
            const left = Math.min(regionDrag.x1, regionDrag.x2);
            const top = Math.min(regionDrag.y1, regionDrag.y2);
            const width = Math.abs(regionDrag.x2 - regionDrag.x1);
            const height = Math.abs(regionDrag.y2 - regionDrag.y1);
            return (
              <div
                style={{
                  left: `${left}%`,
                  top: `${top}%`,
                  width: `${width}%`,
                  height: `${height}%`,
                  boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.42)',
                }}
                className="absolute border-2 border-indigo-400 rounded-md"
              >
                <span className="absolute -top-1.5 -left-1.5 w-3 h-3 rounded-full bg-indigo-500 border-2 border-white shadow" />
                <span className="absolute -top-1.5 -right-1.5 w-3 h-3 rounded-full bg-indigo-500 border-2 border-white shadow" />
                <span className="absolute -bottom-1.5 -left-1.5 w-3 h-3 rounded-full bg-indigo-500 border-2 border-white shadow" />
                <span className="absolute -bottom-1.5 -right-1.5 w-3 h-3 rounded-full bg-indigo-500 border-2 border-white shadow" />
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );
};

// --- نفس الحاسبة العلمية المتكاملة الموجودة في الشاشة الرئيسية (عائمة وقابلة للسحب داخل القارئ) ---
const FloatingScientificCalculator: React.FC<{
  onClose: () => void;
  onPinResult: (expr: string, result: string) => void;
}> = ({ onClose, onPinResult }) => {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <FloatingDraggableCard
      title="الحاسبة العلمية"
      icon={<Calculator className="w-3.5 h-3.5 text-emerald-500 shrink-0" />}
      widthClass="w-[min(96vw,420px)]"
      collapsed={collapsed}
      onToggleCollapse={() => setCollapsed((v) => !v)}
      onClose={onClose}
    >
      <div className="h-[min(72dvh,600px)] min-h-[400px] w-full bg-slate-950/95">
        <React.Suspense
          fallback={
            <div className="h-full w-full flex items-center justify-center gap-2 text-xs text-slate-300">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>جارٍ تحميل الحاسبة...</span>
            </div>
          }
        >
          <LazyCalculatorScreen
            language="ar"
            documents={[]}
            onPinToDocument={async () => {}}
            onPinResult={onPinResult}
          />
        </React.Suspense>
      </div>
    </FloatingDraggableCard>
  );
};

export interface PdfReaderFileLike {
  id?: string;
  name?: string;
  title?: string;
  data?: ArrayBuffer | Uint8Array | Blob | string | null;
  arrayBuffer?: ArrayBuffer | null;
  url?: string | null;
  src?: string | null;
  contentHash?: string | null;
  subjectId?: string | null;
  sizeBytes?: number;
}

export interface PdfReaderFlashcardDraft {
  front: string;
  back: string;
  cardType?: Flashcard['cardType'];
  options?: string[];
  correctOptionIndex?: number;
  documentId?: string | null;
  page?: number | null;
  subjectId?: string | null;
  topic?: string | null;
}

export interface PdfReaderProps {
  file?: PdfReaderFileLike | null;
  document?: PdfReaderFileLike | null;
  item?: PdfReaderFileLike | null;
  id?: string;
  docId?: string;
  docHash?: string;
  title?: string;
  fileName?: string;
  pdfData?: ArrayBuffer | Uint8Array | Blob | null;
  arrayBuffer?: ArrayBuffer | null;
  pdfUrl?: string | null;
  url?: string | null;
  src?: string | null;
  initialPage?: number;
  subjectName?: string;
  flashcards?: Flashcard[];
  onPageChange?: (page: number) => void;
  onBack?: () => void;
  onClose?: () => void;
  onAskAi?: (params: { pageNumber: number; docTitle: string; prompt?: string }) => void;
  onCreateFlashcards?: (drafts: PdfReaderFlashcardDraft[]) => Promise<void> | void;
  onAddRevisionTask?: (params: {
    subjectId: string | null;
    subjectName: string;
    weakTopics: string[];
  }) => Promise<void> | void;
}

// --- المكون الرئيسي لقارئ الـ PDF ---
export const PdfReader: React.FC<PdfReaderProps> = (props) => {
  const fileObj: PdfReaderFileLike = props.file || props.document || props.item || {};
  const docId = String(
    props.docId || fileObj.id || props.id || fileObj.name || props.title || props.fileName || 'smax_pdf_doc'
  );
  const docTitle = String(
    fileObj.name || fileObj.title || props.title || props.fileName || 'مستند PDF'
  );
  const docSource =
    fileObj.data ||
    fileObj.arrayBuffer ||
    fileObj.url ||
    fileObj.src ||
    props.pdfData ||
    props.arrayBuffer ||
    props.pdfUrl ||
    props.url ||
    props.src;

  const [pdfDoc, setPdfDoc] = useState<any>(null);
  const [numPages, setNumPages] = useState<number>(0);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  // التكبير والتصغير عالي الدقة
  const viewportBoxRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(340);
  const [zoom, setZoom] = useState<number>(1);
  const [livePinchRatio, setLivePinchRatio] = useState<number>(1);
  const livePinchRatioRef = useRef<number>(1);
  const pinchStartDist = useRef<number | null>(null);
  const lastTapTime = useRef<number>(0);
  const isMountedRef = useRef<boolean>(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // الملصقات والتظليل المحفوظة في IndexedDB
  const [pins, setPins] = useState<PdfPinItem[]>([]);
  const [strokesByPage, setStrokesByPage] = useState<Record<number, StrokePath[]>>({});
  const [redoByPage, setRedoByPage] = useState<Record<number, StrokePath[]>>({});
  const strokesByPageRef = useRef<Record<number, StrokePath[]>>({});
  const redoByPageRef = useRef<Record<number, StrokePath[]>>({});
  strokesByPageRef.current = strokesByPage;
  redoByPageRef.current = redoByPage;
  const [annotationsLoaded, setAnnotationsLoaded] = useState<boolean>(false);
  const [loadedAnnotationsDocId, setLoadedAnnotationsDocId] = useState<string | null>(null);

  // القائمة الدائرية المروحيّة والأدوات
  const [radialOpen, setRadialOpen] = useState<boolean>(false);
  const [activeSubPanel, setActiveSubPanel] = useState<
    | null
    | 'stamps'
    | 'note'
    | 'media'
    | 'translate'
    | 'ai'
    | 'jump_page'
    | 'search'
    | 'cards'
    | 'view_mode'
    | 'edit_menu'
    | 'manage'
    | 'share'
    | 'tools'
    | 'reflow'
    | 'more_menu'
    | 'doc_info'
  >(null);
  const [initialManageTab, setInitialManageTab] = useState<'pages' | 'outline' | 'organize'>('pages');
  const [docSearchQuery, setDocSearchQuery] = useState('');
  const [docSearchHits, setDocSearchHits] = useState<PdfSearchHit[]>([]);
  const [docSearchIdx, setDocSearchIdx] = useState(0);
  const [docSearchBusy, setDocSearchBusy] = useState(false);
  const [docSearchTruncated, setDocSearchTruncated] = useState(false);
  const [selfQuizOpen, setSelfQuizOpen] = useState(false);
  const [selfQuizPages, setSelfQuizPages] = useState<Array<{ page: number; text: string }>>([]);
  const [calcOpen, setCalcOpen] = useState<boolean>(false);
  const [signatureOpen, setSignatureOpen] = useState<boolean>(false);
  const [drawMode, setDrawMode] = useState<boolean>(false);
  const [activeTool, setActiveTool] = useState<StrokeToolKind>('highlighter');
  const [strokeSize, setStrokeSize] = useState<'sm' | 'md' | 'lg'>('md');
  const [activePen, setActivePen] = useState(PEN_COLORS[0]);
  const [outlineItems, setOutlineItems] = useState<PdfOutlineItem[]>([]);
  const [docMetadata, setDocMetadata] = useState<PdfMetadataSummary | null>(null);

  // وضع تثبيت ملصق باللمس على الصفحة
  const [pendingPinDraft, setPendingPinDraft] = useState<PendingPinDraft | null>(null);

  // الملصق المفتوح في العارض العائم غير الحاجب للتمرير
  const [openedPin, setOpenedPin] = useState<PdfPinItem | null>(null);
  const [openedMediaUrl, setOpenedMediaUrl] = useState<string | null>(null);
  const [openedMediaLoading, setOpenedMediaLoading] = useState<boolean>(false);
  const [openedCollapsed, setOpenedCollapsed] = useState<boolean>(false);
  const [openedExpanded, setOpenedExpanded] = useState<boolean>(false);

  // حقول الملاحظة والترجمة و AI والانتقال لصفحة
  const [noteText, setNoteText] = useState('');
  const [translateSourceText, setTranslateSourceText] = useState('');
  const [translateTargetLang, setTranslateTargetLang] = useState<'ar' | 'en'>('ar');
  const [translateEngine, setTranslateEngine] = useState<'ai' | 'offline'>('ai');
  const [offlineMatchRatio, setOfflineMatchRatio] = useState<number | null>(null);
  const [translatedText, setTranslatedText] = useState('');
  const [translateProvider, setTranslateProvider] = useState('');
  const [translateError, setTranslateError] = useState<string | null>(null);
  const [externalTranslateConfirmOpen, setExternalTranslateConfirmOpen] = useState(false);
  const [aiUploadConsentOpen, setAiUploadConsentOpen] = useState(false);
  const [translateSelectMode, setTranslateSelectMode] = useState(false);
  const [selectedRegion, setSelectedRegion] = useState<{
    pageNumber: number;
    dataUrl: string;
    mimeType: string;
    extractedHint: string;
  } | null>(null);
  const [pendingRegionConsent, setPendingRegionConsent] = useState<{
    pageNumber: number;
    dataUrl: string;
    mimeType: string;
    extractedHint: string;
  } | null>(null);
  const [pendingTextConsent, setPendingTextConsent] = useState<{
    rawInput: string;
    targetLang: 'ar' | 'en';
  } | null>(null);
  const [regionCropBusy, setRegionCropBusy] = useState(false);
  const [translating, setTranslating] = useState(false);
  const [translateHistory, setTranslateHistory] = useState<TranslateHistoryItem[]>(() => {
    try {
      if (typeof localStorage === 'undefined') return [];
      const raw = localStorage.getItem('smax_pdf_translate_history_v1');
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.slice(0, 30) : [];
    } catch {
      return [];
    }
  });

  const pushTranslateHistory = useCallback(
    (item: Omit<TranslateHistoryItem, 'id' | 'ts'>) => {
      if (!item.translated.trim()) return;
      const entry: TranslateHistoryItem = {
        ...item,
        id: `tr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        ts: Date.now(),
      };
      setTranslateHistory((prev) => {
        const next = [entry, ...prev.filter((h) => !(h.source === entry.source && h.targetLang === entry.targetLang))].slice(0, 30);
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem('smax_pdf_translate_history_v1', JSON.stringify(next));
          }
        } catch {}
        return next;
      });
    },
    []
  );

  const [aiResponseText, setAiResponseText] = useState('');
  const [aiPromptInput, setAiPromptInput] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [jumpInput, setJumpInput] = useState('');

  // التسجيل الصوتي والفيديو المباشر غير الحاجب لتمرير الكتاب
  const [recordingMode, setRecordingMode] = useState<'none' | 'audio' | 'video'>('none');
  const [startingAudio, setStartingAudio] = useState<boolean>(false);
  const [recordingSeconds, setRecordingSeconds] = useState<number>(0);
  const [mediaNotice, setMediaNotice] = useState<string | null>(null);
  const [mediaBlockedKind, setMediaBlockedKind] = useState<'audio' | 'video' | null>(null);
  const startingAudioRef = useRef<boolean>(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioSessionRef = useRef<ResilientAudioSession | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaChunksRef = useRef<BlobPart[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const recordStartMsRef = useRef<number>(0);
  const liveVideoPreviewRef = useRef<HTMLVideoElement | null>(null);
  const [nightPageMode, setNightPageMode] = useState<boolean>(() => {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem('smax_pdf_night_mode') === '1';
    } catch {
      return false;
    }
  });
  const [pageTone, setPageToneState] = useState<PdfPageTone>(() => {
    try {
      if (typeof localStorage === 'undefined') return 'normal';
      const saved = localStorage.getItem('smax_pdf_page_tone');
      if (saved === 'night' || saved === 'sepia' || saved === 'normal') return saved;
      return localStorage.getItem('smax_pdf_night_mode') === '1' ? 'night' : 'normal';
    } catch {
      return 'normal';
    }
  });
  const [pageRotation, setPageRotation] = useState<PdfRotation>(0);
  const [perPageRotations, setPerPageRotations] = useState<Record<number, PdfRotation>>({});
  const [scrollMode, setScrollModeState] = useState<PdfScrollMode>(() => {
    try {
      return typeof localStorage !== 'undefined' &&
        localStorage.getItem('smax_pdf_scroll_mode') === 'single'
        ? 'single'
        : 'continuous';
    } catch {
      return 'continuous';
    }
  });
  const [brightness, setBrightnessState] = useState<number>(() => {
    try {
      if (typeof localStorage === 'undefined') return 1;
      const v = Number(localStorage.getItem('smax_pdf_brightness') || '1');
      return Number.isFinite(v) ? Math.max(0.5, Math.min(1, v)) : 1;
    } catch {
      return 1;
    }
  });
  const [autoScroll, setAutoScroll] = useState<boolean>(false);
  const [scrollSpeed, setScrollSpeed] = useState<PdfScrollSpeed>('slow');
  const [reflowText, setReflowText] = useState<string>('');
  const [reflowLoading, setReflowLoading] = useState<boolean>(false);
  const [reflowFontSize, setReflowFontSize] = useState<number>(16);
  const [reflowLineHeight, setReflowLineHeight] = useState<number>(1.75);
  const [ttsPlaying, setTtsPlaying] = useState<boolean>(false);
  const [ttsRate, setTtsRate] = useState<number>(1);
  const [shareBusy, setShareBusy] = useState<boolean>(false);
  const [shareStatus, setShareStatus] = useState<string | null>(null);
  const readBookmarksForDoc = (targetDocId: string): number[] => {
    try {
      if (typeof localStorage === 'undefined') return [];
      const raw = localStorage.getItem(`smax_pdf_bookmarks_${targetDocId}`);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((n) => typeof n === 'number' && n > 0) : [];
    } catch {
      return [];
    }
  };
  const [bookmarkedPages, setBookmarkedPages] = useState<number[]>(() => readBookmarksForDoc(docId));
  const [bookmarksDocId, setBookmarksDocId] = useState<string>(docId);

  const handleSetPageTone = useCallback((tone: PdfPageTone) => {
    setPageToneState(tone);
    setNightPageMode(tone === 'night');
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('smax_pdf_page_tone', tone);
        localStorage.setItem('smax_pdf_night_mode', tone === 'night' ? '1' : '0');
      }
    } catch {
      // ignore storage write error
    }
  }, []);

  const handleSetScrollMode = useCallback((mode: PdfScrollMode) => {
    setScrollModeState(mode);
    setAutoScroll(false);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('smax_pdf_scroll_mode', mode);
      }
    } catch {
      // ignore
    }
  }, []);

  const handleSetBrightness = useCallback((val: number) => {
    const clamped = Math.max(0.5, Math.min(1, Number(val.toFixed(2))));
    setBrightnessState(clamped);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('smax_pdf_brightness', String(clamped));
      }
    } catch {
      // ignore
    }
  }, []);

  const handleCloseReaderRef = useRef<() => void>(() => {});
  useBackHandler(true, () => handleCloseReaderRef.current());
  useBackHandler(radialOpen, () => setRadialOpen(false));
  useBackHandler(Boolean(activeSubPanel), () => setActiveSubPanel(null));
  useBackHandler(calcOpen, () => setCalcOpen(false));
  useBackHandler(signatureOpen, () => setSignatureOpen(false));
  useBackHandler(Boolean(openedPin), () => setOpenedPin(null));
  useBackHandler(Boolean(pendingPinDraft), () => setPendingPinDraft(null));
  useBackHandler(translateSelectMode, () => setTranslateSelectMode(false));
  useBackHandler(drawMode, () => setDrawMode(false));

  // إعادة تحميل الإشارات المرجعية عند تبديل المستند لمنع الكتابة فوق المستند الجديد
  useEffect(() => {
    setBookmarkedPages(readBookmarksForDoc(docId));
    setBookmarksDocId(docId);
  }, [docId]);

  useEffect(() => {
    if (bookmarksDocId !== docId) return;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(`smax_pdf_bookmarks_${docId}`, JSON.stringify(bookmarkedPages));
      }
    } catch {
      // ignore
    }
  }, [bookmarkedPages, docId, bookmarksDocId]);

  useEffect(() => {
    if (!autoScroll) return;
    let rafId = 0;
    let lastTs = 0;
    const pxPerSec = scrollSpeed === 'fast' ? 115 : scrollSpeed === 'medium' ? 62 : 28;
    const tick = (ts: number) => {
      if (!lastTs) lastTs = ts;
      const dt = Math.min(0.1, (ts - lastTs) / 1000);
      lastTs = ts;
      const el = viewportBoxRef.current;
      if (el) {
        const next = el.scrollTop + pxPerSec * dt;
        if (next + el.clientHeight >= el.scrollHeight - 2) {
          setAutoScroll(false);
          return;
        }
        el.scrollTop = next;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [autoScroll, scrollSpeed]);

  // إبقاء الشاشة مضاءة تلقائياً أثناء المذاكرة داخل قارئ الـ PDF
  useEffect(() => {
    let active = true;
    let sentinel: WakeLockSentinelLike | null = null;

    const requestLock = async () => {
      if (!active) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (sentinel && !sentinel.released) return;
      const lock = await acquireScreenWakeLock();
      if (!active) {
        await lock?.release?.().catch(() => {});
        return;
      }
      sentinel = lock;
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void requestLock();
      }
    };

    void requestLock();
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (sentinel) {
        const current = sentinel;
        sentinel = null;
        void current.release().catch(() => {});
      }
    };
  }, []);

  // قياس عرض حاوية القارئ لملاءمة الشاشة (Fit-to-Width)
  useEffect(() => {
    const updateWidth = () => {
      if (viewportBoxRef.current) {
        const w = viewportBoxRef.current.clientWidth - 16;
        if (w > 100) setContainerWidth(w);
      }
    };
    updateWidth();
    window.addEventListener('resize', updateWidth);
    const el = viewportBoxRef.current;
    const ro = typeof ResizeObserver !== 'undefined' && el ? new ResizeObserver(updateWidth) : null;
    if (ro && el) ro.observe(el);
    return () => {
      window.removeEventListener('resize', updateWidth);
      ro?.disconnect();
    };
  }, []);

  // تحميل ملف الـ PDF وتصفير حالة القارئ عند تبديل المستند
  useEffect(() => {
    let active = true;
    let loadingTask: any = null;
    let scrollRafId = 0;
    setLoading(true);
    setLoadError(null);
    setPdfDoc(null);
    setNumPages(0);
    setPerPageRotations({});
    setOutlineItems([]);
    setDocMetadata(null);
    setSelectedRegion(null);
    setPendingRegionConsent(null);
    setPendingTextConsent(null);
    setPendingPinDraft(null);
    setOpenedPin(null);
    setActiveSubPanel(null);
    setTranslateSourceText('');
    setTranslatedText('');
    setTranslateError(null);
    setTranslateProvider('');
    setRedoByPage({});
    setDocSearchHits([]);
    setDocSearchIdx(0);
    setDocSearchTruncated(false);
    setAiResponseText('');
    setTranslateSelectMode(false);

    const slicePdfHeaderBytes = (buf: ArrayBuffer): Uint8Array => {
      const raw = new Uint8Array(buf.slice(0));
      const limit = Math.min(raw.length - 5, 2048);
      for (let i = 0; i <= limit; i++) {
        if (
          raw[i] === 0x25 &&
          raw[i + 1] === 0x50 &&
          raw[i + 2] === 0x44 &&
          raw[i + 3] === 0x46 &&
          raw[i + 4] === 0x2d
        ) {
          return i > 0 ? raw.slice(i) : raw;
        }
      }
      return raw;
    };

    (async () => {
      try {
        if (!docSource) {
          setLoadError('لا يوجد ملف PDF محدد');
          setLoading(false);
          return;
        }
        const pdfLib = await getPdfJsLib();
        const pdfOpts = {
          cMapUrl: '/pdfjs/cmaps/',
          cMapPacked: true,
          standardFontDataUrl: '/pdfjs/standard_fonts/',
          wasmUrl: '/pdfjs/wasm/',
          useSystemFonts: true,
        };

        if (docSource instanceof ArrayBuffer) {
          loadingTask = pdfLib.getDocument({ ...pdfOpts, data: slicePdfHeaderBytes(docSource) });
        } else if (docSource instanceof Uint8Array) {
          const copied = docSource.slice().buffer;
          loadingTask = pdfLib.getDocument({ ...pdfOpts, data: slicePdfHeaderBytes(copied) });
        } else if (docSource instanceof Blob) {
          const buf = await docSource.arrayBuffer();
          loadingTask = pdfLib.getDocument({ ...pdfOpts, data: slicePdfHeaderBytes(buf) });
        } else if (typeof docSource === 'string') {
          loadingTask = pdfLib.getDocument({ ...pdfOpts, url: docSource });
        } else if (docSource && typeof docSource === 'object') {
          loadingTask = pdfLib.getDocument({ ...pdfOpts, ...(docSource as Record<string, unknown>) });
        } else {
          setLoadError('مصدر ملف الـ PDF غير صالح.');
          setLoading(false);
          return;
        }

        const loadedPdf = await loadingTask.promise;
        if (!active) {
          void loadingTask.destroy?.().catch(() => {});
          return;
        }
        const total = loadedPdf.numPages || 1;
        const startPage =
          typeof props.initialPage === 'number' && props.initialPage >= 1
            ? Math.min(total, Math.floor(props.initialPage))
            : 1;
        setPdfDoc(loadedPdf);
        setNumPages(total);
        setCurrentPage(startPage);
        setLoading(false);
        void loadPdfOutlineItems(loadedPdf).then((items) => {
          if (active) setOutlineItems(items);
        });
        void loadPdfMetadataSummary(
          loadedPdf,
          total,
          typeof props.document?.sizeBytes === 'number' ? props.document.sizeBytes : undefined
        ).then((meta) => {
          if (active) setDocMetadata(meta);
        });
        if (startPage > 1) {
          let attempts = 0;
          const tryScroll = () => {
            if (!active) return;
            const targetEl = document.getElementById(`pdf-page-${startPage}`);
            if (targetEl) {
              targetEl.scrollIntoView({ behavior: 'auto', block: 'start' });
              return;
            }
            if (attempts < 24) {
              attempts += 1;
              scrollRafId = requestAnimationFrame(tryScroll);
            }
          };
          scrollRafId = requestAnimationFrame(tryScroll);
        }
      } catch (err: unknown) {
        console.error('PdfReader load error:', err);
        if (!active) return;
        const errName =
          err && typeof err === 'object' && 'name' in err
            ? String((err as { name?: unknown }).name || '')
            : '';
        if (errName === 'PasswordException') {
          setLoadError('هذا الملف محمي بكلمة مرور ولا يمكن فتحه حالياً.');
        } else if (errName === 'InvalidPDFException') {
          setLoadError('بنية ملف الـ PDF غير صالحة أو تالفة.');
        } else if (errName === 'MissingPDFException') {
          setLoadError('ملف الـ PDF مفقود أو تعذّر الوصول إليه.');
        } else {
          setLoadError('تعذّر فتح ملف الـ PDF');
        }
        setLoading(false);
      }
    })();

    return () => {
      active = false;
      if (scrollRafId) cancelAnimationFrame(scrollRafId);
      if (loadingTask?.destroy) {
        void loadingTask.destroy().catch(() => {});
      }
    };
  }, [docSource, reloadNonce, docId]);

  // تحميل الملصقات من المخزن الموحد (smax_local_db.annotations) مع ترحيل آمن للملصقات القديمة، والتظليل من IndexedDB
  useEffect(() => {
    let cancelled = false;
    setAnnotationsLoaded(false);
    setLoadedAnnotationsDocId(null);
    setStrokesByPage({});
    setRedoByPage({});

    const loadPinsFromUnifiedStore = async () => {
      const anns = await getAnnotationsForDocument(docId, false);
      if (cancelled) return;
      const unifiedPins = sortPdfPins(anns.map(annotationToPdfPin)) as PdfPinItem[];
      setPins(unifiedPins);
    };

    const loadAll = async () => {
      try {
        await migrateLegacyPdfPinsForDoc(docId);
      } catch {
        // never block reader loading if migration fails
      }
      const [, legacy] = await Promise.all([
        loadPinsFromUnifiedStore().catch(() => {}),
        loadDocAnnotations(docId),
      ]);
      if (cancelled) return;
      setStrokesByPage(legacy.strokes || {});
      setLoadedAnnotationsDocId(docId);
      setAnnotationsLoaded(true);
    };

    void loadAll();

    const handleDataUpdated = () => {
      void loadPinsFromUnifiedStore().catch(() => {});
    };
    window.addEventListener(DATA_UPDATED_EVENT, handleDataUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener(DATA_UPDATED_EVENT, handleDataUpdated);
    };
  }, [docId]);

  // حفظ تلقائي للرسومات/التظليل في IndexedDB فقط بعد اكتمال تحميل نفس المستند
  useEffect(() => {
    if (!annotationsLoaded || loadedAnnotationsDocId !== docId) return;
    saveDocStrokes(docId, strokesByPage);
  }, [docId, strokesByPage, annotationsLoaded, loadedAnnotationsDocId]);

  // تحميل Blob الخاص بالملصق المفتوح وإنشاء ObjectURL آمن يُحرر عند الإغلاق
  useEffect(() => {
    let cancelled = false;
    let createdObjectUrl: string | null = null;
    setOpenedCollapsed(false);
    setOpenedExpanded(false);

    if (!openedPin) {
      setOpenedMediaUrl(null);
      setOpenedMediaLoading(false);
      return;
    }

    if (openedPin.mediaId) {
      setOpenedMediaLoading(true);
      setOpenedMediaUrl(null);
      getPinMediaBlob(openedPin.mediaId).then((record) => {
        if (cancelled) return;
        if (record?.blob) {
          createdObjectUrl = URL.createObjectURL(record.blob);
          setOpenedMediaUrl(createdObjectUrl);
        } else {
          setOpenedMediaUrl(openedPin.fileDataUrl || null);
        }
        setOpenedMediaLoading(false);
      });
    } else {
      setOpenedMediaUrl(openedPin.fileDataUrl || null);
      setOpenedMediaLoading(false);
    }

    return () => {
      cancelled = true;
      if (createdObjectUrl && createdObjectUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(createdObjectUrl);
        } catch {}
      }
    };
  }, [openedPin]);

  // ربط معاينة الكاميرا الحية عند تسجيل الفيديو
  useEffect(() => {
    if (recordingMode === 'video' && liveVideoPreviewRef.current && mediaStreamRef.current) {
      liveVideoPreviewRef.current.srcObject = mediaStreamRef.current;
    }
  }, [recordingMode]);

  const stopStreamAndTimer = useCallback(() => {
    if (recordTimerRef.current !== null) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (audioSessionRef.current) {
      audioSessionRef.current.cancel();
      audioSessionRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
      mediaStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      stopStreamAndTimer();
    };
  }, [stopStreamAndTimer]);

  // Pinch-to-Zoom باللمس + النقر المزدوج للتكبير (مع تجاهل النقر داخل البطاقات العائمة والأزرار)
  const handleTouchStart = (e: React.TouchEvent) => {
    const targetEl = e.target as HTMLElement | null;
    if (
      targetEl?.closest('button, input, textarea, label, video, audio, a, [data-floating-card]')
    ) {
      return;
    }
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      pinchStartDist.current = Math.hypot(dx, dy);
    } else if (e.touches.length === 1 && !drawMode && !pendingPinDraft && !translateSelectMode) {
      const now = Date.now();
      if (now - lastTapTime.current < 280) {
        setZoom((prev) => (prev > 1.2 ? 1 : 2.1));
      }
      lastTapTime.current = now;
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && pinchStartDist.current) {
      e.preventDefault();
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      const ratio = Math.max(0.5, Math.min(2.5, dist / pinchStartDist.current));
      livePinchRatioRef.current = ratio;
      setLivePinchRatio(ratio);
    }
  };

  const handleTouchEnd = () => {
    if (pinchStartDist.current !== null) {
      const ratio = livePinchRatioRef.current;
      setZoom((prev) => Math.max(0.75, Math.min(3.5, Number((prev * ratio).toFixed(2)))));
      livePinchRatioRef.current = 1;
      setLivePinchRatio(1);
      pinchStartDist.current = null;
    }
  };

  // تثبيت ملصق في الإحداثيات التي لمسها الطالب مع حفظ متسلسل للـ Blob والسجل
  const handlePlacePin = async (pageNumber: number, xPct: number, yPct: number) => {
    if (!pendingPinDraft) return;
    const { pendingBlob, ...meta } = pendingPinDraft;
    let mediaId = meta.mediaId;

    if (pendingBlob) {
      mediaId = `media-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      try {
        await savePinMediaBlob({
          id: mediaId,
          blob: pendingBlob,
          mimeType: meta.fileMime || pendingBlob.type || 'application/octet-stream',
          fileName: meta.fileName,
          sizeBytes: pendingBlob.size,
          durationSec: meta.durationSec,
          width: meta.width,
          height: meta.height,
          createdAt: Date.now(),
        });
      } catch {
        setMediaNotice('تعذّر حفظ الوسائط في التخزين المحلي.');
        return;
      }
    }

    const newPin: PdfPinItem = {
      ...meta,
      mediaId,
      id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      pageNumber,
      xPct,
      yPct,
      createdAt: Date.now(),
    };
    setPendingPinDraft(null);
    try {
      await saveEntity<Annotation>('annotations', {
        ...pdfPinToAnnotationInput(newPin, docId),
        createdAt: new Date(newPin.createdAt).toISOString(),
      });
      setPins((prev) => sortPdfPins([...prev, newPin]) as PdfPinItem[]);
      window.dispatchEvent(new Event(DATA_UPDATED_EVENT));
    } catch {
      if (pendingBlob && mediaId) {
        void deletePinMediaBlob(mediaId);
      }
      setMediaNotice('تعذّر حفظ الملصق؛ تحقق من مساحة التخزين.');
    }
  };

  const handleDeletePin = (pin: PdfPinItem) => {
    setPins((prev) => prev.filter((p) => p.id !== pin.id));
    setOpenedPin(null);
    void softDeleteEntity<Annotation>('annotations', pin.id)
      .then(() => {
        if (pin.mediaId) {
          void deletePinMediaBlob(pin.mediaId);
        }
        window.dispatchEvent(new Event(DATA_UPDATED_EVENT));
      })
      .catch(() => {
        setPins((prev) => (prev.some((p) => p.id === pin.id) ? prev : sortPdfPins([...prev, pin]) as PdfPinItem[]));
      });
  };

  const handleAddStroke = (pageNumber: number, stroke: StrokePath) => {
    setStrokesByPage((prev) => ({
      ...prev,
      [pageNumber]: [...(prev[pageNumber] || []), stroke],
    }));
    setRedoByPage((prev) => (prev[pageNumber]?.length ? { ...prev, [pageNumber]: [] } : prev));
  };

  const handleUndoStroke = () => {
    const list = strokesByPageRef.current[currentPage] || [];
    if (!list.length) return;
    const popped = list[list.length - 1];
    setStrokesByPage((prev) => {
      const curr = prev[currentPage] || [];
      if (!curr.length) return prev;
      return { ...prev, [currentPage]: curr.slice(0, -1) };
    });
    setRedoByPage((rPrev) => ({
      ...rPrev,
      [currentPage]: [...(rPrev[currentPage] || []), popped],
    }));
  };

  const handleRedoStroke = () => {
    const list = redoByPageRef.current[currentPage] || [];
    if (!list.length) return;
    const restored = list[list.length - 1];
    setRedoByPage((rPrev) => {
      const curr = rPrev[currentPage] || [];
      if (!curr.length) return rPrev;
      return { ...rPrev, [currentPage]: curr.slice(0, -1) };
    });
    setStrokesByPage((prev) => ({
      ...prev,
      [currentPage]: [...(prev[currentPage] || []), restored],
    }));
  };

  const handleEraseStroke = (pageNumber: number, strokeId: string) => {
    const list = strokesByPageRef.current[pageNumber] || [];
    const removed = list.find((s) => s.id === strokeId);
    if (!removed) return;
    setStrokesByPage((prev) => ({
      ...prev,
      [pageNumber]: (prev[pageNumber] || []).filter((s) => s.id !== strokeId),
    }));
    setRedoByPage((rPrev) => ({
      ...rPrev,
      [pageNumber]: [...(rPrev[pageNumber] || []), removed],
    }));
  };

  const handleClearPageStrokes = () => {
    setStrokesByPage((prev) => ({ ...prev, [currentPage]: [] }));
    setRedoByPage((prev) => ({ ...prev, [currentPage]: [] }));
  };

  // معالجة اختيار صورة / فيديو / صوت / ملف PDF من الجهاز عبر <label><input /></label>
  const handleMediaFilePicked = async (
    file: File,
    kind: 'image' | 'video' | 'voice' | 'file'
  ) => {
    setMediaNotice(null);
    try {
      if (kind === 'image') {
        const processed = await compressAndReadImageFile(file, {
          maxWidth: 1280,
          quality: 0.8,
          alwaysCompress: true,
        });
        setPendingPinDraft({
          kind: 'image',
          label: file.name.replace(/\.[^.]+$/, '') || 'صورة مرفقة',
          fileName: file.name,
          fileMime: processed.mimeType,
          sizeBytes: processed.blob.size,
          width: processed.width,
          height: processed.height,
          pendingBlob: processed.blob,
        });
        setActiveSubPanel(null);
        return;
      }

      if (kind === 'video') {
        const meta = await probeMediaMetadata(file, 'video');
        const mime = file.type && file.type.startsWith('video/') ? file.type : 'video/mp4';
        setPendingPinDraft({
          kind: 'video',
          label: file.name.replace(/\.[^.]+$/, '') || 'ملصق فيديو',
          fileName: file.name,
          fileMime: mime,
          sizeBytes: file.size,
          durationSec: meta.durationSec,
          width: meta.width,
          height: meta.height,
          pendingBlob: file,
        });
        setActiveSubPanel(null);
        return;
      }

      if (kind === 'voice') {
        const meta = await probeMediaMetadata(file, 'audio');
        const mime = file.type && file.type.startsWith('audio/') ? file.type : 'audio/mpeg';
        const durLabel =
          meta.durationSec > 0 ? ` (${formatDurationSeconds(meta.durationSec)})` : '';
        setPendingPinDraft({
          kind: 'voice',
          label: `${file.name.replace(/\.[^.]+$/, '') || 'ملف صوتي'}${durLabel}`,
          fileName: file.name,
          fileMime: mime,
          sizeBytes: file.size,
          durationSec: meta.durationSec,
          pendingBlob: file,
        });
        setActiveSubPanel(null);
        return;
      }

      // ملف PDF مع تحقق من الحجم وتوقيع %PDF- لمنع إرفاق ملفات HTML/SVG ضارة
      const maxPdfBytes = 50 * 1024 * 1024;
      if (file.size > maxPdfBytes) {
        setMediaNotice('حجم الملف المرفق يتجاوز الحد المسموح (50 ميجابايت).');
        return;
      }
      const headerBuf = await file.slice(0, 2048).arrayBuffer();
      const headerBytes = new Uint8Array(headerBuf);
      let isPdfMagic = false;
      for (let i = 0; i <= headerBytes.length - 5; i += 1) {
        if (
          headerBytes[i] === 0x25 &&
          headerBytes[i + 1] === 0x50 &&
          headerBytes[i + 2] === 0x44 &&
          headerBytes[i + 3] === 0x46 &&
          headerBytes[i + 4] === 0x2d
        ) {
          isPdfMagic = true;
          break;
        }
      }
      if (!isPdfMagic) {
        setMediaNotice('يُسمح بإرفاق ملفات PDF صالحة فقط حفاظاً على الأمان.');
        return;
      }
      const safePdfBlob = new Blob([await file.arrayBuffer()], { type: 'application/pdf' });
      setPendingPinDraft({
        kind: 'file',
        label: file.name || 'ملف PDF مرفق',
        fileName: file.name || 'attachment.pdf',
        fileMime: 'application/pdf',
        sizeBytes: safePdfBlob.size,
        pendingBlob: safePdfBlob,
      });
      setActiveSubPanel(null);
    } catch {
      setMediaNotice('تعذّر قراءة الملف المختار. جرّب ملفاً آخر.');
    }
  };

  // بدء تسجيل صوتي مباشر غير حاجب لتمرير الكتاب
  const startAudioRecording = async () => {
    if (recordingMode !== 'none' || startingAudioRef.current) return;
    startingAudioRef.current = true;
    setStartingAudio(true);
    setMediaNotice(null);
    setMediaBlockedKind(null);

    try {
      const session = await startResilientAudioCapture();
      audioSessionRef.current = session;
      recordStartMsRef.current = Date.now();
      setRecordingSeconds(0);
      setRecordingMode('audio');
      setActiveSubPanel(null);

      recordTimerRef.current = window.setInterval(() => {
        setRecordingSeconds(Math.max(0, Math.round((Date.now() - recordStartMsRef.current) / 1000)));
      }, 400);
    } catch (err) {
      stopStreamAndTimer();
      setRecordingMode('none');
      setRecordingSeconds(0);
      const diag = formatInAppMicError(err, { isAr: true });
      setMediaBlockedKind('audio');
      setMediaNotice(diag.message);
    } finally {
      startingAudioRef.current = false;
      setStartingAudio(false);
    }
  };

  // بدء تسجيل فيديو مباشر غير حاجب لتمرير الكتاب
  const startVideoRecording = async () => {
    if (recordingMode !== 'none') return;
    setMediaNotice(null);
    setMediaBlockedKind(null);

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setMediaBlockedKind('video');
      setMediaNotice(
        'الكاميرا المباشرة غير مدعومة في هذا المتصفح؛ يمكنك اختيار فيديو من جهازك.'
      );
      return;
    }

    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
          audio: true,
        });
      } catch {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({ video: true });
        }
      }
      mediaStreamRef.current = stream;

      let mimeType = getSupportedVideoMimeType();
      let recorder: MediaRecorder;
      try {
        recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);
      } catch {
        mimeType = '';
        recorder = new MediaRecorder(stream);
      }
      mediaChunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          mediaChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const elapsed = Math.max(1, Math.round((Date.now() - recordStartMsRef.current) / 1000));
        const finalMime = recorder.mimeType || mimeType || 'video/webm';
        const chunks = mediaChunksRef.current.slice();
        stopStreamAndTimer();
        if (!isMountedRef.current) return;
        setRecordingMode('none');
        setRecordingSeconds(0);

        if (!chunks.length) {
          setMediaNotice('لم يتم تسجيل فيديو. يمكنك اختيار فيديو من جهازك.');
          setActiveSubPanel('media');
          return;
        }
        const blob = new Blob(chunks, { type: finalMime });
        if (!blob.size) return;
        setPendingPinDraft({
          kind: 'video',
          label: `فيديو مسجل (${formatDurationSeconds(elapsed)})`,
          fileMime: finalMime,
          sizeBytes: blob.size,
          durationSec: elapsed,
          pendingBlob: blob,
        });
      };

      mediaRecorderRef.current = recorder;
      recordStartMsRef.current = Date.now();
      setRecordingSeconds(0);
      setRecordingMode('video');
      setActiveSubPanel(null);
      try {
        recorder.start(250);
      } catch {
        recorder.start();
      }

      recordTimerRef.current = window.setInterval(() => {
        setRecordingSeconds(Math.max(0, Math.round((Date.now() - recordStartMsRef.current) / 1000)));
      }, 400);
    } catch (err: unknown) {
      stopStreamAndTimer();
      setRecordingMode('none');
      const name =
        err && typeof err === 'object' && 'name' in err
          ? String((err as { name?: unknown }).name || '')
          : '';
      setMediaBlockedKind('video');
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        setMediaNotice(
          'تم حظر إذن الكاميرا؛ اسمح بإذن الكاميرا من إعدادات الموقع/التطبيق ثم أعد المحاولة، أو اختر فيديو من جهازك.'
        );
      } else {
        setMediaNotice('تعذّر تشغيل الكاميرا مباشرة؛ تأكد من عدم استخدامها في تطبيق آخر أو اختر فيديو من جهازك.');
      }
    }
  };

  const stopRecordingAndPin = async () => {
    const audioSession = audioSessionRef.current;
    if (audioSession) {
      audioSessionRef.current = null;
      if (recordTimerRef.current !== null) {
        window.clearInterval(recordTimerRef.current);
        recordTimerRef.current = null;
      }
      setRecordingMode('none');
      setRecordingSeconds(0);
      const captured = await audioSession.stop().catch(() => null);
      if (!isMountedRef.current) return;
      if (!captured || !captured.blob.size) {
        setMediaNotice('لم يتم التقاط صوت. تأكد من الميكروفون أو ارفع ملفاً صوتياً.');
        setActiveSubPanel('media');
        return;
      }
      setPendingPinDraft({
        kind: 'voice',
        label: `ملصق صوتي (${formatDurationSeconds(captured.durationSec)})`,
        fileMime: captured.mimeType,
        sizeBytes: captured.blob.size,
        durationSec: captured.durationSec,
        pendingBlob: captured.blob,
      });
      return;
    }

    const rec = mediaRecorderRef.current;
    if (rec && rec.state !== 'inactive') {
      try {
        if (typeof rec.requestData === 'function') {
          rec.requestData();
        }
      } catch {}
      rec.stop();
    } else {
      stopStreamAndTimer();
      setRecordingMode('none');
    }
  };

  const cancelLiveRecording = () => {
    if (audioSessionRef.current) {
      audioSessionRef.current.cancel();
      audioSessionRef.current = null;
    }
    const rec = mediaRecorderRef.current;
    if (rec) {
      rec.onstop = null;
      if (rec.state !== 'inactive') {
        try {
          rec.stop();
        } catch {}
      }
    }
    stopStreamAndTimer();
    setRecordingMode('none');
    setRecordingSeconds(0);
  };

  // استخراج نص الصفحة الحالية للترجمة
  const extractPageTextForTranslate = async (pageNum: number): Promise<string> => {
    if (!pdfDoc) return '';
    const page = await pdfDoc.getPage(pageNum);
    const textContent = await page.getTextContent();
    let out = '';
    for (const item of textContent.items as any[]) {
      if (!item?.str) continue;
      out += item.str;
      out += item.hasEOL ? '\n' : ' ';
    }
    return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 12000);
  };

  const runTranslation = async (
    rawInput: string,
    targetLang: 'ar' | 'en',
    engineOverride?: 'ai' | 'offline',
    skipConsentCheck = false
  ) => {
    const text = rawInput.trim();
    const activeEngine = engineOverride ?? translateEngine;
    if (!text) {
      setTranslateError('لا يوجد نص للترجمة؛ اكتب نصاً أو اختر فقرة أو استخدم "اسأل AI" للصفحات المصورة.');
      return;
    }
    if (activeEngine !== 'offline' && !skipConsentCheck && !hasCloudUploadConsent()) {
      setPendingTextConsent({ rawInput: text, targetLang });
      setAiUploadConsentOpen(true);
      return;
    }
    setTranslating(true);
    setTranslateError(null);
    setExternalTranslateConfirmOpen(false);
    setTranslatedText('');
    setTranslateProvider('');
    setOfflineMatchRatio(null);

    if (activeEngine === 'offline') {
      const localRes = translateOfflineLocal(text.slice(0, 6000), targetLang);
      if (localRes.translatedText.trim()) {
        setTranslatedText(localRes.translatedText.trim());
        setTranslateProvider(localRes.provider);
        setOfflineMatchRatio(localRes.matchedRatio);
        pushTranslateHistory({
          page: currentPage,
          targetLang,
          source: text.slice(0, 1200),
          translated: localRes.translatedText.trim(),
          provider: localRes.provider,
        });
      } else {
        setTranslateError('تعذّر إيجاد ترجمة محلية لهذا النص. جرّب محرك "ذكي".');
      }
      setTranslating(false);
      return;
    }

    // الترجمة عبر خدمة Gemini داخل التطبيق فقط — لا يوجد تحويل تلقائي صامت لأي خدمة خارجية
    const aiRes = await unifiedAiService.translateExcerpt(text.slice(0, 4500), targetLang);
    if (aiRes.ok && aiRes.data.translatedText.trim()) {
      const finalOut = aiRes.data.translatedText.trim();
      const prov = aiRes.data.provider || 'Gemini';
      setTranslatedText(finalOut);
      setTranslateProvider(prov);
      saveTranslationMemory(text, targetLang, finalOut);
      pushTranslateHistory({
        page: currentPage,
        targetLang,
        source: text.slice(0, 1200),
        translated: finalOut,
        provider: prov,
      });
      setTranslating(false);
      return;
    }

    setTranslateError(
      !aiRes.ok
        ? aiRes.message
        : 'تعذر إتمام الترجمة عبر Gemini حالياً. تأكد من الاتصال بالإنترنت ثم اضغط «إعادة المحاولة».'
    );
    setTranslating(false);
  };

  // خيار بديل يُنفّذ مرة واحدة فقط بعد ضغط المستخدم الصريح وموافقته على نافذة التنبيه
  const runExplicitExternalTranslation = async (rawInput: string, targetLang: 'ar' | 'en') => {
    const text = rawInput.trim();
    setExternalTranslateConfirmOpen(false);
    if (!text) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setTranslateError('لا يوجد اتصال بالإنترنت لإتمام الترجمة الخارجية.');
      return;
    }
    setTranslating(true);
    setTranslateError(null);
    setTranslatedText('');
    setTranslateProvider('');
    setOfflineMatchRatio(null);
    try {
      const chunkSize = 450;
      const chunks: string[] = [];
      for (let i = 0; i < text.length; i += chunkSize) {
        chunks.push(text.slice(i, i + chunkSize));
      }
      const results: string[] = [];
      for (const chunk of chunks.slice(0, 6)) {
        const looksArabic = /[\u0600-\u06FF]/.test(chunk);
        const sourceLang = looksArabic ? 'ar' : 'en';
        if (sourceLang === targetLang) {
          results.push(chunk);
          continue;
        }
        const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
          chunk
        )}&langpair=${sourceLang}|${targetLang}`;
        const res = await fetch(url);
        if (!res.ok) throw new Error('HTTP error');
        const data = (await res.json()) as {
          responseStatus?: number;
          quotaFinished?: boolean;
          responseData?: { translatedText?: string };
        };
        if (data?.quotaFinished || (data?.responseStatus && Number(data.responseStatus) !== 200)) {
          throw new Error('Provider rejected translation');
        }
        const part = typeof data?.responseData?.translatedText === 'string'
          ? data.responseData.translatedText.trim()
          : '';
        if (part) results.push(part);
      }
      const joined = results.join(' ').trim();
      if (!joined) {
        throw new Error('empty');
      }
      saveTranslationMemory(text, targetLang, joined);
      setTranslatedText(joined);
      setTranslateProvider('MyMemory');
      pushTranslateHistory({
        page: currentPage,
        targetLang,
        source: text.slice(0, 1200),
        translated: joined,
        provider: 'MyMemory',
      });
    } catch {
      setTranslateError('تعذر إتمام الترجمة عبر الخدمة الخارجية حالياً.');
    } finally {
      setTranslating(false);
    }
  };

  const extractRegionTextHint = async (
    pageNumber: number,
    rectPct: { x1: number; y1: number; x2: number; y2: number }
  ): Promise<string> => {
    if (!pdfDoc) return '';
    try {
      const page = await pdfDoc.getPage(pageNumber);
      const rotation = (((pageRotation + (perPageRotations[pageNumber] ?? 0)) % 360) as PdfRotation);
      const viewport = page.getViewport({ scale: 1, rotation });
      const textContent = await page.getTextContent();
      const pad = 2.0;
      const picked: Array<{ text: string; y: number; x: number; hasEOL: boolean }> = [];
      for (const item of textContent.items as any[]) {
        if (!item?.str || !String(item.str).trim() || !Array.isArray(item.transform)) continue;
        const pt = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
        const xPct = (pt[0] / viewport.width) * 100;
        const yPct = (pt[1] / viewport.height) * 100;
        if (
          xPct >= rectPct.x1 - pad &&
          xPct <= rectPct.x2 + pad &&
          yPct >= rectPct.y1 - pad &&
          yPct <= rectPct.y2 + pad
        ) {
          picked.push({ text: String(item.str), y: yPct, x: xPct, hasEOL: Boolean(item.hasEOL) });
        }
      }
      if (picked.length === 0) return '';
      picked.sort((a, b) => (Math.abs(a.y - b.y) > 1.8 ? a.y - b.y : a.x - b.x));
      let out = '';
      for (let i = 0; i < picked.length; i++) {
        out += picked[i].text;
        if (i + 1 < picked.length) {
          out += picked[i].hasEOL || Math.abs(picked[i + 1].y - picked[i].y) > 1.8 ? '\n' : ' ';
        }
      }
      return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000);
    } catch {
      return '';
    }
  };

  const runRegionTranslation = async (
    region: { pageNumber: number; dataUrl: string; mimeType: string; extractedHint: string },
    targetLang: 'ar' | 'en',
    skipConsentCheck = false
  ) => {
    if (!skipConsentCheck && !hasCloudUploadConsent()) {
      setPendingRegionConsent(region);
      setAiUploadConsentOpen(true);
      return;
    }
    setTranslating(true);
    setTranslateError(null);
    setExternalTranslateConfirmOpen(false);
    setTranslatedText('');
    setTranslateProvider('');
    setOfflineMatchRatio(null);

    const aiRes = await unifiedAiService.translateRegionImage({
      imageBase64: region.dataUrl,
      mimeType: region.mimeType,
      extractedHint: region.extractedHint,
      to: targetLang,
    });

    if (aiRes.ok && aiRes.data.translatedText.trim()) {
      const extracted = (aiRes.data.extractedText || region.extractedHint || '').trim();
      const finalOut = aiRes.data.translatedText.trim();
      const prov = aiRes.data.provider || 'Google Gemini Vision';
      if (extracted) setTranslateSourceText(extracted);
      setTranslatedText(finalOut);
      setTranslateProvider(prov);
      if (extracted) saveTranslationMemory(extracted, targetLang, finalOut);
      pushTranslateHistory({
        page: region.pageNumber,
        targetLang,
        source: (extracted || `جزء محدد من ص ${region.pageNumber}`).slice(0, 1200),
        translated: finalOut,
        provider: prov,
      });
      setTranslating(false);
      return;
    }

    if (region.extractedHint) {
      setTranslateSourceText(region.extractedHint);
    }
    setTranslateError(
      !aiRes.ok
        ? aiRes.message
        : 'تعذر قراءة وترجمة الجزء المحدد حالياً. تأكد من الاتصال بالإنترنت ثم اضغط «إعادة المحاولة».'
    );
    setTranslating(false);
  };

  const handleRegionSelected = async (
    pageNumber: number,
    rectPct: { x1: number; y1: number; x2: number; y2: number },
    croppedDataUrl: string,
    mimeType: string
  ) => {
    setTranslateSelectMode(false);
    setRegionCropBusy(true);
    setActiveSubPanel('translate');
    setTranslateError(null);
    setTranslatedText('');
    setOfflineMatchRatio(null);
    try {
      const hint = await extractRegionTextHint(pageNumber, rectPct);
      const region = { pageNumber, dataUrl: croppedDataUrl, mimeType, extractedHint: hint };
      setSelectedRegion(region);
      if (hint) {
        setTranslateSourceText(hint);
      } else {
        setTranslateSourceText('');
      }
      setRegionCropBusy(false);

      if (translateEngine === 'offline') {
        if (hint) {
          await runTranslation(hint, translateTargetLang, 'offline');
        } else {
          setTranslateError('لا توجد طبقة نصية في هذا الجزء للعمل بدون نت. حوّل إلى محرك "ذكي" لقراءة الصورة.');
        }
        return;
      }
      await runRegionTranslation(region, translateTargetLang);
    } catch {
      setRegionCropBusy(false);
      setTranslateError('تعذر قص الجزء المحدد من الصفحة.');
    }
  };

  const openTranslationPanel = async () => {
    setRadialOpen(false);
    setDrawMode(false);
    setPendingPinDraft(null);
    setCalcOpen(false);
    setTranslateSelectMode(false);
    setActiveSubPanel('translate');
    setTranslateError(null);
    setOfflineMatchRatio(null);

    const selected = window.getSelection()?.toString().trim() || '';
    if (selected) {
      setSelectedRegion(null);
      setTranslateSourceText(selected);
      await runTranslation(selected, translateTargetLang);
    }
  };

  // سؤال AI عن الصفحة الحالية
  const handleAskAiPage = async (skipConsentCheck = false) => {
    if (props.onAskAi) {
      props.onAskAi({ pageNumber: currentPage, docTitle, prompt: aiPromptInput });
      setActiveSubPanel(null);
      return;
    }
    if (!skipConsentCheck && !hasCloudUploadConsent()) {
      setAiUploadConsentOpen(true);
      return;
    }
    setAiLoading(true);
    try {
      const pageText = await extractPageTextForTranslate(currentPage).catch(() => '');
      const res = await unifiedAiService.assistOpenPage({
        mode: 'ask',
        question:
          aiPromptInput.trim() ||
          'اشرح وحل محتوى هذه الصفحة الدراسية باللغة العربية بشكل واضح ومنظم.',
        pageNumber: currentPage,
        pageText,
        docName: docTitle,
        language: 'ar',
      });
      setAiResponseText(res.ok ? res.data.answer || 'لم يتم استلام رد.' : res.message);
    } catch {
      setAiResponseText('تعذر الاتصال بالمساعد الذكي حالياً.');
    }
    setAiLoading(false);
  };

  const stopTts = useCallback(() => {
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // ignore
    }
    setTtsPlaying(false);
  }, []);

  const toggleTtsForCurrentPage = useCallback(async () => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      setShareStatus('القراءة الصوتية غير مدعومة في هذا المتصفح.');
      return;
    }
    if (ttsPlaying) {
      stopTts();
      return;
    }
    const text = (await extractPageTextForTranslate(currentPage).catch(() => '')).trim();
    if (!text) {
      setShareStatus('لا يوجد نص قابل للقراءة الصوتية في هذه الصفحة.');
      return;
    }
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text.slice(0, 6000));
      const isArabic = /[\u0600-\u06FF]/.test(text);
      utter.lang = isArabic ? 'ar-SA' : 'en-US';
      utter.rate = ttsRate;
      utter.onend = () => setTtsPlaying(false);
      utter.onerror = () => setTtsPlaying(false);
      setTtsPlaying(true);
      window.speechSynthesis.speak(utter);
    } catch {
      setTtsPlaying(false);
    }
  }, [currentPage, stopTts, ttsPlaying, ttsRate]);

  useEffect(() => {
    return () => {
      stopTts();
    };
  }, [stopTts]);

  const jumpToPage = (target: number) => {
    const clamped = Math.max(1, Math.min(numPages || 1, target));
    setCurrentPage(clamped);
    onPageChangeRef.current?.(clamped);
    if (scrollMode === 'continuous') {
      const el = document.getElementById(`pdf-page-${clamped}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } else if (viewportBoxRef.current) {
      viewportBoxRef.current.scrollTop = 0;
    }
  };

  useEffect(() => {
    if (scrollMode !== 'single' || numPages <= 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.key === 'ArrowLeft' || e.key === 'PageDown') {
        if (currentPage < numPages) jumpToPage(currentPage + 1);
      } else if (e.key === 'ArrowRight' || e.key === 'PageUp') {
        if (currentPage > 1) jumpToPage(currentPage - 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const handleCloseReader = () => {
    stopTts();
    cancelLiveRecording();
    if (props.onBack) props.onBack();
    else if (props.onClose) props.onClose();
  };
  handleCloseReaderRef.current = handleCloseReader;

  const onPageChangeRef = useRef(props.onPageChange);
  onPageChangeRef.current = props.onPageChange;

  const handlePageVisible = useCallback((p: number) => {
    setCurrentPage(p);
    onPageChangeRef.current?.(p);
  }, []);

  const handleRotateCycle = () => {
    setPageRotation((prev) => (((prev + 90) % 360) as PdfRotation));
  };

  const handleRotateCurrentPage = () => {
    setPerPageRotations((prev) => {
      const cur = prev[currentPage] ?? 0;
      return { ...prev, [currentPage]: (((cur + 90) % 360) as PdfRotation) };
    });
  };

  const handleToggleBookmark = (page: number) => {
    setBookmarkedPages((prev) =>
      prev.includes(page) ? prev.filter((p) => p !== page) : [...prev, page]
    );
  };

  const showShareFeedback = (msg: string) => {
    setShareStatus(msg);
    setTimeout(() => {
      setShareStatus((cur) => (cur === msg ? null : cur));
    }, 3200);
  };

  const triggerDownloadBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const safeBaseName = () =>
    docTitle
      .replace(/\.pdf$/i, '')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .trim() || 'document';

  const getRawPdfBytes = async (): Promise<Uint8Array | null> => {
    try {
      if (pdfDoc && typeof pdfDoc.getData === 'function') {
        const data = await pdfDoc.getData();
        if (data && data.byteLength > 0) return new Uint8Array(data);
      }
    } catch {
      // fallback below
    }
    try {
      const contentHash = String(props.document?.contentHash || props.docHash || '');
      if (contentHash) {
        const bytes = await getPdfBytes(contentHash);
        if (bytes && bytes.byteLength > 0) return new Uint8Array(bytes);
      }
    } catch {
      // ignore
    }
    return null;
  };

  const handleOpenReflow = async (pageOverride?: number) => {
    const targetPage = pageOverride ?? currentPage;
    setActiveSubPanel('reflow');
    setReflowLoading(true);
    setReflowText('');
    try {
      const txt = await extractPageTextForTranslate(targetPage);
      setReflowText((txt || '').trim());
    } catch {
      setReflowText('');
    } finally {
      setReflowLoading(false);
    }
  };

  const handleDownloadPdf = async () => {
    setShareBusy(true);
    try {
      const bytes = await getRawPdfBytes();
      if (!bytes) {
        showShareFeedback('تعذّر تجهيز نسخة PDF للتنزيل.');
        return;
      }
      const blob = new Blob([bytes.slice().buffer], { type: 'application/pdf' });
      triggerDownloadBlob(blob, `${safeBaseName()}.pdf`);
      showShareFeedback('تم بدء تنزيل ملف PDF.');
    } finally {
      setShareBusy(false);
    }
  };

  const handleShareDocument = async () => {
    setShareBusy(true);
    try {
      const bytes = await getRawPdfBytes();
      if (!bytes) {
        showShareFeedback('تعذّر تجهيز الملف للمشاركة.');
        return;
      }
      const filename = `${safeBaseName()}.pdf`;
      const file = new File([bytes.slice().buffer], filename, { type: 'application/pdf' });
      if (
        typeof navigator !== 'undefined' &&
        typeof navigator.share === 'function' &&
        (!navigator.canShare || navigator.canShare({ files: [file] }))
      ) {
        await navigator.share({ title: docTitle, files: [file] });
        showShareFeedback('تمت مشاركة الملف بنجاح.');
      } else {
        const blob = new Blob([bytes.slice().buffer], { type: 'application/pdf' });
        triggerDownloadBlob(blob, filename);
        showShareFeedback('تم حفظ نسخة من الملف لأن المشاركة المباشرة غير مدعومة هنا.');
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        showShareFeedback('تم إلغاء أو تعذّر مشاركة الملف.');
      }
    } finally {
      setShareBusy(false);
    }
  };

  const escapeHtml = (input: string) =>
    input
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const handleExportWordDoc = async () => {
    setShareBusy(true);
    try {
      const rawText =
        activeSubPanel === 'reflow' && reflowText.trim()
          ? reflowText.trim()
          : (await extractPageTextForTranslate(currentPage).catch(() => '')).trim();
      if (!rawText) {
        showShareFeedback('لا يوجد نص قابل للتصدير في هذه الصفحة.');
        return;
      }
      const isRtl = /[\u0600-\u06FF]/.test(rawText);
      const htmlBody = rawText
        .split(/\n{2,}/)
        .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br/>')}</p>`)
        .join('\n');
      const docHtml = `\uFEFF<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><title>${escapeHtml(docTitle)}</title><style>body{font-family:Calibri,Arial,sans-serif;line-height:1.65;font-size:12pt;direction:${isRtl ? 'rtl' : 'ltr'};text-align:${isRtl ? 'right' : 'left'};}h1{font-size:15pt;color:#0f172a;border-bottom:1px solid #cbd5e1;padding-bottom:6px;}p{margin:0 0 10pt;}</style></head><body><h1>${escapeHtml(docTitle)} — ${isRtl ? 'صفحة' : 'Page'} ${currentPage}</h1>${htmlBody}</body></html>`;
      const blob = new Blob([docHtml], { type: 'application/msword;charset=utf-8' });
      triggerDownloadBlob(blob, `${safeBaseName()}_p${currentPage}.doc`);
      showShareFeedback(`تم تصدير الصفحة ${currentPage} كملف Word (.doc).`);
    } finally {
      setShareBusy(false);
    }
  };

  const handleExportText = async () => {
    setShareBusy(true);
    try {
      const rawText =
        activeSubPanel === 'reflow' && reflowText.trim()
          ? reflowText.trim()
          : (await extractPageTextForTranslate(currentPage).catch(() => '')).trim();
      if (!rawText) {
        showShareFeedback('لا يوجد نص قابل للتصدير في هذه الصفحة.');
        return;
      }
      const blob = new Blob([`\uFEFF${rawText}`], { type: 'text/plain;charset=utf-8' });
      triggerDownloadBlob(blob, `${safeBaseName()}_p${currentPage}.txt`);
      showShareFeedback(`تم تصدير نص الصفحة ${currentPage} (.txt).`);
    } finally {
      setShareBusy(false);
    }
  };

  const handleExportAnnotationsSummary = () => {
    const lines: string[] = [
      `ملخص ملاحظات وملصقات: ${docTitle}`,
      `عدد الصفحات: ${numPages} | الإشارات المرجعية: ${[...bookmarkedPages].sort((a, b) => a - b).join(', ') || 'لا يوجد'}`,
      '====================================',
      '',
    ];
    if (pins.length === 0) {
      lines.push('لا توجد ملصقات أو ملاحظات محفوظة على هذا الملف بعد.');
    } else {
      for (const pin of pins) {
        lines.push(`[ص ${pin.pageNumber}] ${pin.label} (${pin.kind})`);
        if (pin.content) lines.push(pin.content);
        lines.push('');
      }
    }
    const blob = new Blob([`\uFEFF${lines.join('\n')}`], { type: 'text/plain;charset=utf-8' });
    triggerDownloadBlob(blob, `${safeBaseName()}_notes.txt`);
    showShareFeedback('تم تصدير ملخص الملاحظات والملصقات.');
  };

  const handleExportAnnotatedPdf = async () => {
    setShareBusy(true);
    try {
      const bytes = await getRawPdfBytes();
      if (!bytes) {
        showShareFeedback('تعذّر تجهيز ملف PDF للتعديل.');
        return;
      }
      const embeddedImages: EmbeddedImagePin[] = [];
      let skippedCount = 0;
      const convertBlobToPngBytes = async (blob: Blob): Promise<Uint8Array | null> => {
        try {
          const url = URL.createObjectURL(blob);
          try {
            const img = await new Promise<HTMLImageElement>((resolve, reject) => {
              const el = new Image();
              el.onload = () => resolve(el);
              el.onerror = () => reject(new Error('image decode failed'));
              el.src = url;
            });
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, img.naturalWidth || img.width);
            canvas.height = Math.max(1, img.naturalHeight || img.height);
            const ctx = canvas.getContext('2d');
            if (!ctx) return null;
            ctx.drawImage(img, 0, 0);
            const pngBlob = await new Promise<Blob | null>((resolve) =>
              canvas.toBlob((b) => resolve(b), 'image/png')
            );
            if (!pngBlob) return null;
            return new Uint8Array(await pngBlob.arrayBuffer());
          } finally {
            URL.revokeObjectURL(url);
          }
        } catch {
          return null;
        }
      };

      for (const pin of pins) {
        if (pin.kind === 'image' && pin.mediaId) {
          const rec = await getPinMediaBlob(pin.mediaId);
          if (!rec?.blob) continue;
          const mime = (rec.mimeType || rec.blob.type || '').toLowerCase();
          if (mime.includes('png') || mime.includes('jpeg') || mime.includes('jpg')) {
            const buf = await rec.blob.arrayBuffer();
            embeddedImages.push({
              pageNumber: pin.pageNumber,
              xPct: pin.xPct,
              yPct: pin.yPct,
              widthPct: pin.label.includes('توقيع') ? 28 : 22,
              bytes: new Uint8Array(buf),
              mimeType: mime,
            });
          } else if (mime.startsWith('image/') && !mime.includes('svg')) {
            const pngBytes = await convertBlobToPngBytes(rec.blob);
            if (pngBytes) {
              embeddedImages.push({
                pageNumber: pin.pageNumber,
                xPct: pin.xPct,
                yPct: pin.yPct,
                widthPct: pin.label.includes('توقيع') ? 28 : 22,
                bytes: pngBytes,
                mimeType: 'image/png',
              });
            } else {
              skippedCount += 1;
            }
          }
        }
      }
      const outBytes = await exportAnnotatedPdfBytes({
        rawBytes: bytes,
        strokesByPage,
        globalRotation: pageRotation,
        perPageRotations,
        embeddedImages,
        onSkippedImage: () => {
          skippedCount += 1;
        },
      });
      const blob = new Blob([outBytes.slice().buffer], { type: 'application/pdf' });
      triggerDownloadBlob(blob, `${safeBaseName()}_annotated.pdf`);
      showShareFeedback(
        skippedCount > 0
          ? `تم تصدير النسخة بنجاح (تعذّر تضمين ${skippedCount} صورة غير مدعومة).`
          : 'تم تصدير نسخة PDF بالتعديلات والتوقيعات بنجاح.'
      );
    } catch (err: unknown) {
      const msg = err instanceof Error && err.message.trim() ? err.message : '';
      showShareFeedback(msg || 'تعذّر دمج التعديلات داخل ملف الـ PDF.');
    } finally {
      setShareBusy(false);
    }
  };

  const handleExportPageAsPng = async () => {
    setShareBusy(true);
    try {
      const liveCanvas = document.querySelector(`#pdf-page-${currentPage} canvas`) as HTMLCanvasElement | null;
      let baseCanvas: HTMLCanvasElement | null = null;
      if (liveCanvas && liveCanvas.width > 100 && liveCanvas.height > 100) {
        baseCanvas = document.createElement('canvas');
        baseCanvas.width = liveCanvas.width;
        baseCanvas.height = liveCanvas.height;
        const bctx = baseCanvas.getContext('2d');
        if (bctx) {
          bctx.fillStyle = '#ffffff';
          bctx.fillRect(0, 0, baseCanvas.width, baseCanvas.height);
          bctx.drawImage(liveCanvas, 0, 0);
        }
      } else if (pdfDoc) {
        const page = await pdfDoc.getPage(currentPage);
        const vp = page.getViewport({ scale: 2, rotation: (pageRotation + (perPageRotations[currentPage] ?? 0)) % 360 });
        baseCanvas = document.createElement('canvas');
        baseCanvas.width = Math.max(1, Math.floor(vp.width));
        baseCanvas.height = Math.max(1, Math.floor(vp.height));
        const ctx = baseCanvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, baseCanvas.width, baseCanvas.height);
          await page.render({ canvas: baseCanvas, canvasContext: ctx, viewport: vp }).promise;
        }
      }
      if (!baseCanvas) {
        showShareFeedback('تعذّر تصدير الصفحة كصورة.');
        return;
      }
      // دمج الرسومات والتظليل فوق صورة الصفحة المصدّرة
      const pageStrokes = strokesByPage[currentPage] || [];
      const octx = baseCanvas.getContext('2d');
      if (octx && pageStrokes.length > 0) {
        const w = baseCanvas.width;
        const h = baseCanvas.height;
        octx.save();
        octx.lineCap = 'round';
        octx.lineJoin = 'round';
        for (const st of pageStrokes) {
          if (!st.points || st.points.length < 2) continue;
          const tool = st.tool ?? (st.opacity < 0.7 ? 'highlighter' : 'pen');
          octx.globalAlpha = Math.max(0.1, Math.min(1, st.opacity ?? 1));
          octx.strokeStyle = st.color || '#2563eb';
          octx.lineWidth = Math.max(2, (st.width / 100) * Math.min(w, h) * 0.45);
          if (tool === 'rect') {
            const p1 = st.points[0];
            const p2 = st.points[st.points.length - 1];
            octx.strokeRect(
              (Math.min(p1.x, p2.x) / 100) * w,
              (Math.min(p1.y, p2.y) / 100) * h,
              (Math.abs(p2.x - p1.x) / 100) * w,
              (Math.abs(p2.y - p1.y) / 100) * h
            );
          } else if (tool === 'line' || tool === 'arrow') {
            const p1 = st.points[0];
            const p2 = st.points[st.points.length - 1];
            const x1 = (p1.x / 100) * w;
            const y1 = (p1.y / 100) * h;
            const x2 = (p2.x / 100) * w;
            const y2 = (p2.y / 100) * h;
            octx.beginPath();
            octx.moveTo(x1, y1);
            octx.lineTo(x2, y2);
            octx.stroke();
            if (tool === 'arrow') {
              const angle = Math.atan2(y2 - y1, x2 - x1);
              const headLen = Math.max(12, octx.lineWidth * 3.5);
              octx.beginPath();
              octx.moveTo(x2, y2);
              octx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
              octx.moveTo(x2, y2);
              octx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
              octx.stroke();
            }
          } else {
            octx.beginPath();
            octx.moveTo((st.points[0].x / 100) * w, (st.points[0].y / 100) * h);
            for (let i = 1; i < st.points.length; i += 1) {
              octx.lineTo((st.points[i].x / 100) * w, (st.points[i].y / 100) * h);
            }
            octx.stroke();
          }
        }
        octx.restore();
      }
      const dataUrl = baseCanvas.toDataURL('image/png');
      const res = await fetch(dataUrl);
      const blob = await res.blob();
      triggerDownloadBlob(blob, `${safeBaseName()}_p${currentPage}.png`);
      showShareFeedback(`تم حفظ الصفحة ${currentPage} كصورة PNG مع التعديلات.`);
    } catch {
      showShareFeedback('تعذّر حفظ الصفحة كصورة PNG.');
    } finally {
      setShareBusy(false);
    }
  };

  const handleExportFullWordDoc = async () => {
    if (!pdfDoc) return;
    setShareBusy(true);
    try {
      const pages = await extractFullDocumentText(pdfDoc, numPages, 120);
      const nonEmpty = pages.filter((p) => p.text.trim().length > 0);
      if (nonEmpty.length === 0) {
        showShareFeedback('لا يوجد نص قابل للتصدير في هذا المستند.');
        return;
      }
      const sample = nonEmpty.slice(0, 3).map((p) => p.text).join(' ');
      const isRtl = /[\u0600-\u06FF]/.test(sample);
      const sections = nonEmpty
        .map(
          (p) =>
            `<h2>${isRtl ? 'صفحة' : 'Page'} ${p.page}</h2>` +
            p.text
              .split(/\n{2,}/)
              .map((para) => `<p>${escapeHtml(para).replace(/\n/g, '<br/>')}</p>`)
              .join('\n')
        )
        .join('\n<hr/>\n');
      const docHtml = `\uFEFF<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta charset="utf-8"><title>${escapeHtml(docTitle)}</title><style>body{font-family:Calibri,Arial,sans-serif;line-height:1.6;font-size:12pt;direction:${isRtl ? 'rtl' : 'ltr'};text-align:${isRtl ? 'right' : 'left'};}h1{font-size:16pt;color:#0f172a;}h2{font-size:13pt;color:#0369a1;margin-top:16pt;}p{margin:0 0 8pt;}hr{border:none;border-top:1px solid #e2e8f0;margin:14pt 0;}</style></head><body><h1>${escapeHtml(docTitle)}</h1>${sections}</body></html>`;
      const blob = new Blob([docHtml], { type: 'application/msword;charset=utf-8' });
      triggerDownloadBlob(blob, `${safeBaseName()}_full.doc`);
      showShareFeedback(
        numPages > 120
          ? `تم تصدير ${nonEmpty.length} صفحة (من أول 120 صفحة من أصل ${numPages}) إلى ملف Word (.doc).`
          : `تم تصدير ${nonEmpty.length} صفحة إلى ملف Word (.doc).`
      );
    } catch {
      showShareFeedback('تعذّر تصدير المستند كاملاً إلى Word.');
    } finally {
      setShareBusy(false);
    }
  };

  const handleExtractPages = async (rangeStr: string) => {
    setShareBusy(true);
    try {
      const selected = parsePageRangeInput(rangeStr, numPages);
      if (selected.length === 0) {
        showShareFeedback(`أدخل نطاقاً صحيحاً مثل 1-3 أو ${currentPage}.`);
        return;
      }
      const raw = await getRawPdfBytes();
      if (!raw) {
        showShareFeedback('تعذّر قراءة ملف PDF الأصلي.');
        return;
      }
      const out = await extractPagesPdfBytes(raw, selected);
      const blob = new Blob([out.slice().buffer], { type: 'application/pdf' });
      triggerDownloadBlob(blob, `${safeBaseName()}_pages_${selected[0]}-${selected[selected.length - 1]}.pdf`);
      showShareFeedback(`تم استخراج ${selected.length} صفحة في ملف PDF جديد.`);
    } catch {
      showShareFeedback('تعذّر استخراج الصفحات المحددة.');
    } finally {
      setShareBusy(false);
    }
  };

  const handleMergePdfFile = async (file: File) => {
    setShareBusy(true);
    try {
      const raw = await getRawPdfBytes();
      if (!raw) {
        showShareFeedback('تعذّر قراءة الملف الحالي.');
        return;
      }
      const secondBuf = await file.arrayBuffer();
      const { bytes: merged, totalPages } = await mergePdfBytes(raw, new Uint8Array(secondBuf));
      const blob = new Blob([merged.slice().buffer], { type: 'application/pdf' });
      triggerDownloadBlob(blob, `${safeBaseName()}_merged.pdf`);
      showShareFeedback(`تم الدمج بنجاح (${totalPages} صفحة).`);
    } catch {
      showShareFeedback('تعذّر دمج الملف؛ تأكد أنه ملف PDF صالح غير محمي بكلمة مرور.');
    } finally {
      setShareBusy(false);
    }
  };

  const handlePrint = () => {
    try {
      window.print();
    } catch {
      showShareFeedback('الطباعة غير متاحة في هذه النافذة.');
    }
  };

  const totalStrokesCount = Object.values(strokesByPage).reduce((sum, arr) => sum + arr.length, 0);
  const strokeWidthScale = strokeSize === 'sm' ? 0.65 : strokeSize === 'lg' ? 1.55 : 1;

  const resetTransientModes = (opts?: { keepCalc?: boolean }) => {
    setRadialOpen(false);
    setDrawMode(false);
    setTranslateSelectMode(false);
    setPendingPinDraft(null);
    if (!opts?.keepCalc) setCalcOpen(false);
  };

  // --- الأدوات السبعة مرتبة على قوس دائري مروحي حقيقي (Dual Concentric Radial Arc) ---
  const radialItems = [
    {
      id: 'stamps',
      label: 'ملصقات',
      angleDeg: 4,
      radius: 104,
      bg: 'bg-amber-500 text-white',
      icon: <Stamp className="w-5 h-5" />,
      action: () => {
        resetTransientModes();
        setActiveSubPanel('stamps');
      },
    },
    {
      id: 'note',
      label: 'ملاحظة',
      angleDeg: 45,
      radius: 104,
      bg: 'bg-sky-600 text-white',
      icon: <StickyNote className="w-5 h-5" />,
      action: () => {
        resetTransientModes();
        setActiveSubPanel('note');
      },
    },
    {
      id: 'media',
      label: 'وسائط',
      angleDeg: 86,
      radius: 104,
      bg: 'bg-emerald-600 text-white',
      icon: <Paperclip className="w-5 h-5" />,
      action: () => {
        resetTransientModes();
        setMediaNotice(null);
        setActiveSubPanel('media');
      },
    },
    {
      id: 'calc',
      label: 'حاسبة',
      angleDeg: 2,
      radius: 188,
      bg: 'bg-slate-800 text-white',
      icon: <Calculator className="w-5 h-5" />,
      action: () => {
        const nextOpen = !calcOpen;
        resetTransientModes({ keepCalc: true });
        setActiveSubPanel(null);
        setCalcOpen(nextOpen);
      },
    },
    {
      id: 'translate',
      label: 'ترجمة',
      angleDeg: 30,
      radius: 188,
      bg: 'bg-indigo-600 text-white',
      icon: <Languages className="w-5 h-5" />,
      action: () => {
        void openTranslationPanel();
      },
    },
    {
      id: 'ai',
      label: 'اسأل AI',
      angleDeg: 58,
      radius: 188,
      bg: 'bg-purple-600 text-white',
      icon: <Sparkles className="w-5 h-5" />,
      action: () => {
        resetTransientModes();
        setActiveSubPanel('ai');
      },
    },
    {
      id: 'draw',
      label: 'تظليل',
      angleDeg: 86,
      radius: 188,
      bg: 'bg-rose-600 text-white',
      icon: <Highlighter className="w-5 h-5" />,
      action: () => {
        resetTransientModes();
        setActiveSubPanel(null);
        setDrawMode(true);
      },
    },
  ];

  const pinKindIcon = (pin: PdfPinItem) => {
    switch (pin.kind) {
      case 'image':
        return <ImageIcon className="w-4 h-4 text-emerald-600 shrink-0" />;
      case 'video':
        return <Video className="w-4 h-4 text-purple-600 shrink-0" />;
      case 'voice':
        return <Mic className="w-4 h-4 text-sky-600 shrink-0" />;
      case 'calc':
        return <Calculator className="w-4 h-4 text-blue-600 shrink-0" />;
      case 'translation':
        return <Languages className="w-4 h-4 text-indigo-600 shrink-0" />;
      case 'ai':
        return <Sparkles className="w-4 h-4 text-violet-600 shrink-0" />;
      case 'stamp':
        return <span className="text-sm shrink-0">{pin.content || '⭐'}</span>;
      default:
        return <FileText className="w-4 h-4 text-amber-600 shrink-0" />;
    }
  };

  return (
    <div
      dir="rtl"
      className={`fixed inset-0 z-40 flex flex-col ${
        nightPageMode ? 'bg-slate-950' : 'bg-slate-100 dark:bg-slate-950'
      }`}
    >
      {/* 1. الشريط العلوي بأسلوب WPS: الرجوع + عنوان الملف + تبديل ليلي + نص مرن/Word + تدوير + بحث + المزيد */}
      <header data-reader-header="true" className="pt-safe px-2 bg-[#16191f] text-slate-100 border-b border-slate-800/90 shrink-0 shadow-sm">
        <div className="h-12 flex items-center justify-between gap-1.5 min-w-0">
          <div className="flex items-center gap-1 min-w-0 flex-1">
            <button
              type="button"
              onClick={handleCloseReader}
              className="w-9 h-9 rounded-full hover:bg-white/10 flex items-center justify-center text-slate-100 active:scale-90 transition shrink-0 cursor-pointer"
              aria-label="رجوع"
            >
              <ArrowRight className="w-5 h-5" />
            </button>
            <h1 className="text-[13px] font-bold text-white truncate">{docTitle}</h1>
          </div>

          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={() => handleSetPageTone(pageTone === 'night' ? 'normal' : 'night')}
              aria-pressed={pageTone === 'night'}
              aria-label={pageTone === 'night' ? 'وضع نهاري للصفحات' : 'وضع ليلي للصفحات'}
              title={pageTone === 'night' ? 'وضع نهاري' : 'وضع ليلي'}
              data-testid="pdf-night-mode-toggle"
              className={`w-9 h-9 rounded-full flex items-center justify-center transition active:scale-90 cursor-pointer ${
                pageTone === 'night'
                  ? 'text-amber-300 bg-white/10'
                  : 'text-slate-300 hover:bg-white/10'
              }`}
            >
              {pageTone === 'night' ? (
                <Sun className="w-[18px] h-[18px]" />
              ) : (
                <Moon className="w-[18px] h-[18px]" />
              )}
            </button>

            <button
              type="button"
              onClick={() => void handleOpenReflow()}
              aria-label="وضع القراءة المرن وتصدير Word"
              title="قراءة النص المرن / Word"
              className={`w-9 h-9 rounded-full flex items-center justify-center transition active:scale-90 cursor-pointer ${
                activeSubPanel === 'reflow'
                  ? 'text-sky-400 bg-white/10'
                  : 'text-slate-200 hover:bg-white/10'
              }`}
            >
              <FileOutput className="w-[18px] h-[18px]" />
            </button>

            <button
              type="button"
              onClick={handleRotateCycle}
              aria-label={`تدوير الصفحات (الحالي ${pageRotation} درجة)`}
              title={`تدوير الصفحات (${pageRotation}°)`}
              className={`w-9 h-9 rounded-full flex items-center justify-center transition active:scale-90 cursor-pointer ${
                pageRotation !== 0
                  ? 'text-sky-400 bg-white/10'
                  : 'text-slate-200 hover:bg-white/10'
              }`}
            >
              <RotateCw className="w-[18px] h-[18px]" />
            </button>

            <button
              type="button"
              onClick={() => setActiveSubPanel((prev) => (prev === 'search' ? null : 'search'))}
              aria-label="بحث داخل الملف"
              title="بحث داخل الملف"
              className={`w-8 h-8 rounded-full flex items-center justify-center transition active:scale-90 cursor-pointer ${
                activeSubPanel === 'search'
                  ? 'text-sky-400 bg-white/10'
                  : 'text-slate-200 hover:bg-white/10'
              }`}
            >
              <Search className="w-[17px] h-[17px]" />
            </button>

            <button
              type="button"
              onClick={() => setActiveSubPanel((prev) => (prev === 'more_menu' ? null : 'more_menu'))}
              aria-label="خيارات إضافية"
              title="خيارات إضافية"
              className={`w-9 h-9 rounded-full flex items-center justify-center transition active:scale-90 cursor-pointer ${
                activeSubPanel === 'more_menu'
                  ? 'text-sky-400 bg-white/10'
                  : 'text-slate-200 hover:bg-white/10'
              }`}
            >
              <MoreVertical className="w-[18px] h-[18px]" />
            </button>
          </div>
        </div>
      </header>

      {/* شريط وضع التثبيت التفاعلي باللمس */}
      {pendingPinDraft && (
        <div className="bg-blue-600 text-white px-3 py-1.5 text-xs font-medium flex items-center justify-between shrink-0">
          <span className="truncate">
            المس أي نقطة على صفحة الـ PDF لتثبيت: {pendingPinDraft.label}
          </span>
          <button
            type="button"
            onClick={() => setPendingPinDraft(null)}
            className="p-1 rounded-full bg-white/20 shrink-0 cursor-pointer"
            aria-label="إلغاء التثبيت"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* شريط وضع تحديد جزء من الصفحة للترجمة */}
      {translateSelectMode && (
        <div
          data-floating-card="true"
          className="bg-indigo-600 text-white px-3 py-2 text-xs font-bold flex items-center justify-between gap-2 shrink-0 shadow-md"
        >
          <span className="truncate inline-flex items-center gap-1.5">
            <Crop className="w-4 h-4 shrink-0" />
            <span>اسحب بالإصبع أو الماوس لتحديد الجزء المطلوب ترجمته</span>
          </span>
          <button
            type="button"
            onClick={() => {
              setTranslateSelectMode(false);
              setActiveSubPanel('translate');
            }}
            className="px-2.5 py-1 rounded-lg bg-white/20 hover:bg-white/30 text-[11px] font-bold shrink-0 cursor-pointer"
          >
            إلغاء
          </button>
        </div>
      )}

      {/* شريط التظليل والرسم والأشكال والممحاة */}
      {drawMode && (
        <div className="bg-slate-900 text-white px-2.5 py-1.5 flex flex-col gap-1.5 shrink-0 border-b border-slate-800">
          <div className="flex items-center justify-between gap-2 overflow-x-auto">
            <div className="flex items-center gap-1">
              {(
                [
                  { id: 'highlighter', label: 'تظليل', icon: Highlighter },
                  { id: 'pen', label: 'قلم', icon: PenTool },
                  { id: 'line', label: 'خط', icon: Minus },
                  { id: 'rect', label: 'مستطيل', icon: Square },
                  { id: 'arrow', label: 'سهم', icon: ArrowUpRight },
                  { id: 'eraser', label: 'ممحاة', icon: Eraser },
                ] as const
              ).map((tool) => {
                const Icon = tool.icon;
                const active = activeTool === tool.id;
                return (
                  <button
                    key={tool.id}
                    type="button"
                    onClick={() => setActiveTool(tool.id)}
                    title={tool.label}
                    className={`h-8 px-2 rounded-lg text-[11px] font-bold flex items-center gap-1 shrink-0 cursor-pointer transition ${
                      active ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:text-white'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">{tool.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                disabled={(strokesByPage[currentPage]?.length ?? 0) === 0}
                onClick={handleUndoStroke}
                className="w-8 h-8 rounded-lg bg-slate-800 disabled:opacity-40 flex items-center justify-center cursor-pointer"
                aria-label="تراجع"
                title="تراجع"
              >
                <Undo2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={(redoByPage[currentPage]?.length ?? 0) === 0}
                onClick={handleRedoStroke}
                className="w-8 h-8 rounded-lg bg-slate-800 disabled:opacity-40 flex items-center justify-center cursor-pointer"
                aria-label="إعادة"
                title="إعادة"
              >
                <Redo2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setDrawMode(false)}
                className="px-2.5 h-8 rounded-lg bg-emerald-600 text-xs font-bold flex items-center gap-1 cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                <span>تم</span>
              </button>
            </div>
          </div>

          {activeTool !== 'eraser' && (
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {PEN_COLORS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setActivePen(c)}
                    style={{ backgroundColor: c.hex }}
                    className={`w-6 h-6 rounded-full border border-white/30 transition cursor-pointer ${
                      activePen.id === c.id ? 'ring-2 ring-white scale-110' : 'opacity-80'
                    }`}
                    aria-label={`لون ${c.id}`}
                  />
                ))}
              </div>
              <div className="flex items-center gap-1">
                {(['sm', 'md', 'lg'] as const).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => setStrokeSize(sz)}
                    className={`px-2 h-6 rounded-md text-[10px] font-bold cursor-pointer ${
                      strokeSize === sz ? 'bg-white text-slate-900' : 'bg-slate-800 text-slate-300'
                    }`}
                  >
                    {sz === 'sm' ? 'رفيع' : sz === 'md' ? 'وسط' : 'عريض'}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 2. منطقة عرض صفحات الـ PDF — تظل قابلة للتمرير والتكبير دائماً حتى أثناء التسجيل أو مشاهدة الفيديو */}
      <div
        ref={viewportBoxRef}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        className="flex-1 min-h-0 overflow-auto p-2 space-y-3"
      >
        {loading && (
          <div className="h-full flex items-center justify-center">
            <div className="w-8 h-8 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
          </div>
        )}

        {loadError && (
          <div className="h-full flex flex-col items-center justify-center gap-3 text-center p-4">
            <p className="text-sm text-rose-600 font-semibold">{loadError}</p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="px-4 py-2 rounded-xl bg-blue-600 text-white text-xs font-bold cursor-pointer"
              >
                إعادة المحاولة
              </button>
              <button
                type="button"
                onClick={handleCloseReader}
                className="px-4 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-semibold cursor-pointer"
              >
                رجوع
              </button>
            </div>
          </div>
        )}

        {!loading && !loadError && pdfDoc && (
          <div
            style={{
              transform: livePinchRatio !== 1 ? `scale(${livePinchRatio})` : undefined,
              transformOrigin: 'top center',
            }}
            className="w-fit min-w-full flex flex-col items-center gap-3 pb-24"
          >
            {(scrollMode === 'single'
              ? [currentPage]
              : Array.from({ length: numPages }, (_, idx) => idx + 1)
            ).map((pageNum) => (
              <PdfHighDpiPage
                key={pageNum}
                pdfDoc={pdfDoc}
                pageNumber={pageNum}
                isActiveWindow={scrollMode === 'single' || Math.abs(pageNum - currentPage) <= 1}
                containerWidth={containerWidth}
                zoom={zoom}
                nightPageMode={nightPageMode}
                pageTone={pageTone}
                rotation={(((pageRotation + (perPageRotations[pageNum] ?? 0)) % 360) as PdfRotation)}
                scrollRootRef={viewportBoxRef}
                pins={pins.filter((p) => p.pageNumber === pageNum)}
                strokes={strokesByPage[pageNum] || []}
                drawMode={drawMode}
                activeTool={activeTool}
                strokeWidthScale={strokeWidthScale}
                activePen={activePen}
                pendingPinDraft={pendingPinDraft}
                translateSelectMode={translateSelectMode}
                onRegionSelected={(pNum, rectPct, dataUrl, mimeType) => {
                  void handleRegionSelected(pNum, rectPct, dataUrl, mimeType);
                }}
                onPlacePin={(pNum, x, y) => {
                  void handlePlacePin(pNum, x, y);
                }}
                onSelectPin={(pin) => {
                  setOpenedPin(pin);
                }}
                onAddStroke={handleAddStroke}
                onEraseStroke={handleEraseStroke}
                onPageVisible={handlePageVisible}
              />
            ))}
          </div>
        )}
      </div>

      {/* طبقة تخفيف السطوع لقراءة مريحة ليلاً */}
      {brightness < 0.99 && (
        <div
          aria-hidden="true"
          style={{ opacity: Math.max(0, Math.min(0.65, 1 - brightness)) }}
          className="fixed inset-0 z-30 bg-black pointer-events-none transition-opacity duration-150"
        />
      )}

      {/* شريط عائم للقراءة الصوتية النشطة */}
      {ttsPlaying && (
        <div
          data-floating-card="true"
          className={`fixed ${
            recordingMode === 'audio'
              ? 'top-[calc(7.75rem+env(safe-area-inset-top,0px))]'
              : 'top-[calc(3.5rem+env(safe-area-inset-top,0px))]'
          } left-1/2 -translate-x-1/2 z-40 rounded-full bg-emerald-700/95 text-white backdrop-blur-md shadow-xl px-3 py-1.5 flex items-center gap-2 text-xs font-bold`}
        >
          <Volume2 className="w-4 h-4 shrink-0" />
          <span className="tabular-nums">جاري قراءة ص {currentPage}</span>
          <button
            type="button"
            onClick={stopTts}
            className="px-2 py-0.5 rounded-full bg-white/20 hover:bg-white/30 text-[11px] cursor-pointer"
          >
            إيقاف
          </button>
        </div>
      )}

      {/* أسهم تقليب سريعة في وضع الصفحة الواحدة */}
      {scrollMode === 'single' && numPages > 1 && (
        <>
          <button
            type="button"
            disabled={currentPage <= 1}
            onClick={() => jumpToPage(currentPage - 1)}
            aria-label="الصفحة السابقة"
            className="fixed right-2 top-1/2 -translate-y-1/2 z-30 w-10 h-10 rounded-full bg-slate-900/65 text-white backdrop-blur-sm disabled:opacity-25 flex items-center justify-center shadow-lg cursor-pointer"
          >
            <ChevronRight className="w-5 h-5" />
          </button>
          <button
            type="button"
            disabled={currentPage >= numPages}
            onClick={() => jumpToPage(currentPage + 1)}
            aria-label="الصفحة التالية"
            className="fixed left-2 top-1/2 -translate-y-1/2 z-30 w-10 h-10 rounded-full bg-slate-900/65 text-white backdrop-blur-sm disabled:opacity-25 flex items-center justify-center shadow-lg cursor-pointer"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
        </>
      )}

      {/* 3. شارة رقم الصفحة المصغرة + إيقاف التمرير التلقائي + إعادة ضبط التكبير (يمين أسفل فوق الشريط) */}
      {numPages > 0 && (
        <div className="fixed bottom-[calc(4.1rem+env(safe-area-inset-bottom,0px))] right-3 z-30 flex items-center gap-1.5 pointer-events-none">
          <button
            type="button"
            onClick={() => {
              setJumpInput(String(currentPage));
              setInitialManageTab('pages');
              setActiveSubPanel((prev) => (prev === 'manage' ? null : 'manage'));
            }}
            dir="ltr"
            className="pointer-events-auto h-8 px-2.5 rounded-full bg-slate-900/80 text-white backdrop-blur-md border border-white/10 shadow-md text-[11px] font-bold tabular-nums cursor-pointer"
          >
            {currentPage} / {numPages}
          </button>

          {autoScroll && (
            <button
              type="button"
              onClick={() => setAutoScroll(false)}
              className="pointer-events-auto h-8 px-2.5 rounded-full bg-sky-600/95 text-white shadow-md text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
            >
              <Pause className="w-3 h-3" />
              <span>إيقاف</span>
            </button>
          )}

          {zoom > 1.05 && (
            <button
              type="button"
              onClick={() => setZoom(1)}
              dir="ltr"
              className="pointer-events-auto h-8 px-2.5 rounded-full bg-blue-600/95 text-white shadow-md text-[11px] font-bold flex items-center gap-1 cursor-pointer"
              title="إعادة ضبط التكبير"
            >
              <ZoomIn className="w-3 h-3" />
              <span>{zoom.toFixed(1)}x</span>
            </button>
          )}
        </div>
      )}

      {/* 3.5 زر الإضافات الدائري السابق (+) والقوس الدائري المروحي (ملصقات، ملاحظة، وسائط، حاسبة، ترجمة، اسأل AI، تظليل) */}
      {radialOpen && (
        <>
          <div
            onClick={() => setRadialOpen(false)}
            className="fixed inset-0 z-[55] bg-slate-950/40"
            aria-hidden="true"
          />
          <div
            dir="ltr"
            data-floating-card="true"
            className="fixed inset-0 z-[60] pointer-events-none"
          >
            {radialItems.map((item) => {
              const rad = (item.angleDeg * Math.PI) / 180;
              const tx = Math.round(item.radius * Math.cos(rad));
              const ty = Math.round(item.radius * Math.sin(rad));
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`pdf-radial-item-${item.id}`}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    item.action();
                  }}
                  style={{
                    left: `${12 + tx}px`,
                    bottom: `calc(4.1rem + env(safe-area-inset-bottom, 0px) + ${ty}px)`,
                  }}
                  className="fixed pointer-events-auto flex flex-col items-center gap-1 select-none touch-manipulation active:opacity-80 cursor-pointer"
                  aria-label={item.label}
                >
                  <span
                    className={`w-11 h-11 rounded-full ${item.bg} shadow-xl flex items-center justify-center ring-2 ring-white dark:ring-slate-900`}
                  >
                    {item.icon}
                  </span>
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-md border border-slate-200/80 dark:border-slate-700/80 whitespace-nowrap leading-none">
                    {item.label}
                  </span>
                </button>
              );
            })}
          </div>
        </>
      )}

      <button
        type="button"
        data-floating-card="true"
        onClick={(e) => {
          e.stopPropagation();
          const next = !radialOpen;
          if (next) {
            setActiveSubPanel(null);
            setTranslateSelectMode(false);
            setPendingPinDraft(null);
            setDrawMode(false);
          }
          setRadialOpen(next);
        }}
        className={`fixed bottom-[calc(4.1rem+env(safe-area-inset-bottom,0px))] left-3 ${
          radialOpen ? 'z-[62] bg-slate-900 text-white rotate-45' : 'z-[42] bg-blue-600 hover:bg-blue-700 text-white'
        } w-12 h-12 rounded-full shadow-xl flex items-center justify-center transition-transform duration-200 touch-manipulation cursor-pointer ring-2 ring-white/80 dark:ring-slate-900/80`}
        aria-label="إضافة ملصقات وأدوات القارئ"
        title="إضافة ملصقات وترجمة وذكاء اصطناعي"
        data-testid="pdf-radial-fab"
      >
        <Plus className="w-6 h-6" />
      </button>

      {/* 4. الشريط السفلي ذو الـ 5 تبويبات بأسلوب WPS (وضع العرض - تعديل - إدارة - مشاركة - الأدوات) */}
      <nav
        dir="rtl"
        aria-label="أدوات قارئ PDF"
        className="shrink-0 bg-[#16191f] text-slate-200 border-t border-slate-800/90 px-1 pt-1 pb-[max(0.25rem,env(safe-area-inset-bottom,0px))] z-40"
      >
        <div className="grid grid-cols-5 items-center max-w-2xl mx-auto">
          {(
            [
              {
                id: 'view_mode',
                label: 'وضع العرض',
                icon: BookOpen,
                active: activeSubPanel === 'view_mode' || activeSubPanel === 'reflow',
              },
              {
                id: 'edit_menu',
                label: 'تعديل',
                icon: SquarePen,
                active:
                  activeSubPanel === 'edit_menu' ||
                  drawMode ||
                  activeSubPanel === 'note' ||
                  activeSubPanel === 'stamps' ||
                  activeSubPanel === 'media',
              },
              {
                id: 'manage',
                label: 'إدارة',
                icon: FileCog,
                active: activeSubPanel === 'manage' || activeSubPanel === 'jump_page',
              },
              {
                id: 'share',
                label: 'مشاركة',
                icon: Share2,
                active: activeSubPanel === 'share',
              },
              {
                id: 'tools',
                label: 'الأدوات',
                icon: LayoutGrid,
                active:
                  activeSubPanel === 'tools' ||
                  activeSubPanel === 'translate' ||
                  activeSubPanel === 'ai' ||
                  activeSubPanel === 'cards' ||
                  calcOpen,
              },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  resetTransientModes();
                  setActiveSubPanel((prev) => (prev === tab.id ? null : tab.id));
                }}
                aria-pressed={tab.active}
                className={`flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-xl transition active:scale-95 cursor-pointer ${
                  tab.active
                    ? 'text-sky-400'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                <Icon className="w-[19px] h-[19px]" strokeWidth={tab.active ? 2.25 : 1.8} />
                <span className="text-[10px] font-semibold leading-tight whitespace-nowrap">
                  {tab.label}
                </span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* لوحات التبويبات السفلية (وضع العرض / تعديل / إدارة / مشاركة / الأدوات / قراءة مرنة / المزيد / معلومات) */}
      <PdfReaderSheets
        activeSheet={
          activeSubPanel === 'view_mode' ||
          activeSubPanel === 'edit_menu' ||
          activeSubPanel === 'manage' ||
          activeSubPanel === 'share' ||
          activeSubPanel === 'tools' ||
          activeSubPanel === 'reflow' ||
          activeSubPanel === 'more_menu' ||
          activeSubPanel === 'doc_info'
            ? activeSubPanel
            : null
        }
        onClose={() => setActiveSubPanel(null)}
        pdfDoc={pdfDoc}
        docTitle={docTitle}
        currentPage={currentPage}
        numPages={numPages}
        pinsCount={pins.length}
        strokesCount={totalStrokesCount}
        currentPageStrokesCount={strokesByPage[currentPage]?.length ?? 0}
        pageTone={pageTone}
        onSetPageTone={handleSetPageTone}
        brightness={brightness}
        onSetBrightness={handleSetBrightness}
        scrollMode={scrollMode}
        onSetScrollMode={handleSetScrollMode}
        pageRotation={pageRotation}
        currentPageRotation={perPageRotations[currentPage] ?? 0}
        perPageRotations={perPageRotations}
        onSetPageRotation={setPageRotation}
        onRotateCurrentPage={handleRotateCurrentPage}
        autoScroll={autoScroll}
        scrollSpeed={scrollSpeed}
        onToggleAutoScroll={() => setAutoScroll((v) => !v)}
        onSetScrollSpeed={setScrollSpeed}
        zoom={zoom}
        onSetZoom={setZoom}
        bookmarkedPages={bookmarkedPages}
        onToggleBookmark={handleToggleBookmark}
        onJumpToPage={jumpToPage}
        outlineItems={outlineItems}
        docMetadata={docMetadata}
        onOpenDocInfo={() => setActiveSubPanel('doc_info')}
        ttsPlaying={ttsPlaying}
        ttsRate={ttsRate}
        onToggleTts={() => void toggleTtsForCurrentPage()}
        onStopTts={stopTts}
        onSetTtsRate={setTtsRate}
        reflowText={reflowText}
        reflowLoading={reflowLoading}
        reflowFontSize={reflowFontSize}
        reflowLineHeight={reflowLineHeight}
        onSetReflowFontSize={setReflowFontSize}
        onSetReflowLineHeight={setReflowLineHeight}
        onOpenReflow={(p) => void handleOpenReflow(p)}
        drawMode={drawMode}
        activeTool={activeTool}
        onStartDrawTool={(tool) => {
          setActiveSubPanel(null);
          setActiveTool(tool);
          setDrawMode(true);
        }}
        onUndoStroke={handleUndoStroke}
        onClearPageStrokes={handleClearPageStrokes}
        onOpenNote={() => setActiveSubPanel('note')}
        onOpenStamps={() => setActiveSubPanel('stamps')}
        onOpenMedia={() => {
          setMediaNotice(null);
          setActiveSubPanel('media');
        }}
        onOpenSignature={() => {
          setActiveSubPanel(null);
          setSignatureOpen(true);
        }}
        onExtractPages={(range) => void handleExtractPages(range)}
        onMergePdfFile={(f) => void handleMergePdfFile(f)}
        shareBusy={shareBusy}
        shareStatus={shareStatus}
        onShareDocument={() => void handleShareDocument()}
        onDownloadPdf={() => void handleDownloadPdf()}
        onExportAnnotatedPdf={() => void handleExportAnnotatedPdf()}
        onExportPageAsPng={() => void handleExportPageAsPng()}
        onExportWordDoc={() => void handleExportWordDoc()}
        onExportFullWordDoc={() => void handleExportFullWordDoc()}
        onExportText={() => void handleExportText()}
        onExportAnnotationsSummary={handleExportAnnotationsSummary}
        onOpenSearch={() => setActiveSubPanel('search')}
        onOpenTranslate={() => void openTranslationPanel()}
        onOpenAi={() => setActiveSubPanel('ai')}
        onOpenCalc={() => setCalcOpen((v) => !v)}
        onOpenCards={() => setActiveSubPanel('cards')}
        onOpenSelfQuiz={() => {
          void (async () => {
            const pageText = await extractPageTextForTranslate(currentPage).catch(() => '');
            setSelfQuizPages(
              pageText.trim() ? [{ page: currentPage, text: pageText.trim() }] : []
            );
            setSelfQuizOpen(true);
          })();
        }}
        onOpenManageOrganizer={() => {
          setInitialManageTab('organize');
          setActiveSubPanel('manage');
        }}
        initialManageTab={initialManageTab}
        onPrint={handlePrint}
      />

      {/* شريط تسجيل الصوت المباشر غير الحاجب — يسمح بتحريك وتصفح الكتاب أثناء التسجيل */}
      {recordingMode === 'audio' && (
        <div
          data-floating-card="true"
          className="fixed top-[calc(3.5rem+env(safe-area-inset-top,0px))] left-3 right-3 sm:left-auto sm:right-4 sm:w-80 z-50 rounded-2xl border border-rose-200 dark:border-rose-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md shadow-xl p-2.5 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-2.5 h-2.5 rounded-full bg-rose-600 animate-pulse shrink-0" />
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-900 dark:text-slate-100 truncate">
                جاري تسجيل الصوت
              </div>
              <div className="text-[11px] font-mono tabular-nums text-rose-600">
                {formatDurationSeconds(recordingSeconds)}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void stopRecordingAndPin()}
              className="px-2.5 py-1.5 rounded-xl bg-rose-600 text-white text-[11px] font-bold flex items-center gap-1 cursor-pointer"
            >
              <Square className="w-3 h-3" />
              <span>إيقاف وتثبيت</span>
            </button>
            <button
              type="button"
              onClick={cancelLiveRecording}
              className="p-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 cursor-pointer"
              aria-label="إلغاء التسجيل"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* نافذة تسجيل الفيديو المباشر القابلة للسحب — تتيح تحريك وتقليب صفحات الكتاب أثناء التسجيل */}
      {recordingMode === 'video' && (
        <FloatingDraggableCard
          title={`تسجيل فيديو · ${formatDurationSeconds(recordingSeconds)}`}
          icon={<span className="w-2.5 h-2.5 rounded-full bg-rose-600 animate-pulse shrink-0" />}
          widthClass="w-64 sm:w-72"
          onClose={cancelLiveRecording}
        >
          <div className="p-2.5 space-y-2">
            <video
              ref={liveVideoPreviewRef}
              autoPlay
              muted
              playsInline
              className="w-full h-36 rounded-xl bg-black object-cover"
            />
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void stopRecordingAndPin()}
                className="flex-1 h-9 rounded-xl bg-rose-600 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Square className="w-3.5 h-3.5" />
                <span>إيقاف وتثبيت</span>
              </button>
              <button
                type="button"
                onClick={cancelLiveRecording}
                className="px-3 h-9 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-medium cursor-pointer"
              >
                إلغاء
              </button>
            </div>
          </div>
        </FloatingDraggableCard>
      )}

      {/* الحاسبة العلمية المتطورة العائمة (غير حاجبة لتمرير الكتاب وقابلة للسحب) */}
      {calcOpen && (
        <FloatingScientificCalculator
          onClose={() => setCalcOpen(false)}
          onPinResult={(usedExpr, res) => {
            setCalcOpen(false);
            setPendingPinDraft({
              kind: 'calc',
              label: `حاسبة: ${res}`,
              content: `${usedExpr} = ${res}`,
            });
          }}
        />
      )}

      {/* --- اللوحات السفلية النظيفة للأدوات --- */}

      {/* أ) نافذة إنشاء البطاقات الذكية واليدوية داخل القارئ */}
      <ReaderFlashcardsModal
        open={activeSubPanel === 'cards'}
        onClose={() => setActiveSubPanel(null)}
        documentId={String(docId || props.document?.id || '')}
        documentName={docTitle}
        subjectId={props.document?.subjectId ?? null}
        subjectName={typeof props.subjectName === 'string' ? props.subjectName : ''}
        currentPage={currentPage}
        numPages={numPages}
        existingFlashcards={Array.isArray(props.flashcards) ? props.flashcards : []}
        loadPagesText={async (start, end) => {
          const safeStart = Math.max(1, Math.min(numPages || start, start));
          const safeEnd = Math.max(safeStart, Math.min(numPages || end, end));
          if (pdfDoc) {
            const extracted: Array<{ page: number; text: string }> = [];
            for (let p = safeStart; p <= safeEnd; p += 1) {
              const txt = await extractPageTextForTranslate(p).catch(() => '');
              if (txt.trim()) extracted.push({ page: p, text: txt.trim() });
            }
            if (extracted.length > 0) return extracted;
          }
          const targetDocId = String(docId || props.document?.id || '');
          const contentHash = String(props.document?.contentHash || props.docHash || '');
          let idxRec = targetDocId ? await getDocumentIndex(targetDocId) : null;
          if (!idxRec && targetDocId && contentHash) {
            const bytes = await getPdfBytes(contentHash).catch(() => null);
            if (bytes) {
              idxRec = await indexDocumentInBackground({
                doc: {
                  id: targetDocId,
                  name: docTitle,
                  contentHash,
                  pageCount: numPages || 1,
                },
                buffer: bytes,
              });
            }
          }
          return idxRec
            ? idxRec.pages
                .filter((p) => p.page >= safeStart && p.page <= safeEnd)
                .map((p) => ({ page: p.page, text: p.text }))
            : [];
        }}
        renderPageImages={async (pageNumbers) => {
          const out: Array<{ page: number; dataBase64: string; mimeType: string }> = [];
          const targets = pageNumbers
            .map((p) => Math.max(1, Math.min(numPages || p, p)))
            .slice(0, 4);

          const captureCanvasAsJpeg = (sourceCanvas: HTMLCanvasElement, maxWidth = 1080, quality = 0.78): string => {
            if (!sourceCanvas.width || !sourceCanvas.height) return '';
            const scale = sourceCanvas.width > maxWidth ? maxWidth / sourceCanvas.width : 1;
            const outCanvas = document.createElement('canvas');
            outCanvas.width = Math.max(1, Math.round(sourceCanvas.width * scale));
            outCanvas.height = Math.max(1, Math.round(sourceCanvas.height * scale));
            const outCtx = outCanvas.getContext('2d');
            if (!outCtx) return '';
            outCtx.fillStyle = '#ffffff';
            outCtx.fillRect(0, 0, outCanvas.width, outCanvas.height);
            outCtx.drawImage(sourceCanvas, 0, 0, outCanvas.width, outCanvas.height);
            const dataUrl = outCanvas.toDataURL('image/jpeg', quality);
            return dataUrl.replace(/^data:[^;]+;base64,/, '');
          };

          for (const pNum of targets) {
            let base64 = '';
            // 1) Try direct offscreen PDF.js render (PDF.js v5 requires `canvas`)
            if (pdfDoc) {
              try {
                const page = await pdfDoc.getPage(pNum);
                const baseViewport = page.getViewport({ scale: 1 });
                const targetWidth = 1080;
                const scale = Math.min(2, Math.max(0.9, targetWidth / Math.max(1, baseViewport.width)));
                const viewport = page.getViewport({ scale });
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.floor(viewport.width));
                canvas.height = Math.max(1, Math.floor(viewport.height));
                const ctx = canvas.getContext('2d');
                if (ctx) {
                  ctx.fillStyle = '#ffffff';
                  ctx.fillRect(0, 0, canvas.width, canvas.height);
                  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
                  const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
                  base64 = dataUrl.replace(/^data:[^;]+;base64,/, '');
                }
              } catch (err) {
                console.warn(`Offscreen PDF render failed for page ${pNum}, falling back to live canvas:`, err);
              }
            }
            // 2) Fallback: capture the already-rendered page canvas directly from the PDF viewer DOM
            if (base64.length < 100 && typeof document !== 'undefined') {
              try {
                const liveCanvas = document.querySelector(`#pdf-page-${pNum} canvas`) as HTMLCanvasElement | null;
                if (liveCanvas && liveCanvas.width > 0 && liveCanvas.height > 0) {
                  base64 = captureCanvasAsJpeg(liveCanvas, 1080, 0.78);
                }
              } catch {
                // skip
              }
            }
            if (base64.length > 100) {
              out.push({ page: pNum, dataBase64: base64, mimeType: 'image/jpeg' });
            }
          }
          return out;
        }}
        renderPageThumbnail={async (pageNumber) => {
          const pNum = Math.max(1, Math.min(numPages || pageNumber, pageNumber));
          // Fast path: reuse already-rendered live canvas if available
          if (typeof document !== 'undefined') {
            try {
              const liveCanvas = document.querySelector(`#pdf-page-${pNum} canvas`) as HTMLCanvasElement | null;
              if (liveCanvas && liveCanvas.width > 20 && liveCanvas.height > 20) {
                const maxW = 180;
                const s = liveCanvas.width > maxW ? maxW / liveCanvas.width : 1;
                const tc = document.createElement('canvas');
                tc.width = Math.max(1, Math.round(liveCanvas.width * s));
                tc.height = Math.max(1, Math.round(liveCanvas.height * s));
                const tctx = tc.getContext('2d');
                if (tctx) {
                  tctx.fillStyle = '#ffffff';
                  tctx.fillRect(0, 0, tc.width, tc.height);
                  tctx.drawImage(liveCanvas, 0, 0, tc.width, tc.height);
                  const url = tc.toDataURL('image/jpeg', 0.62);
                  if (url.length > 120) return url;
                }
              }
            } catch {
              // continue to offscreen render
            }
          }
          if (!pdfDoc) return '';
          try {
            const page = await pdfDoc.getPage(pNum);
            const baseVp = page.getViewport({ scale: 1 });
            const scale = Math.min(0.45, Math.max(0.15, 180 / Math.max(1, baseVp.width)));
            const vp = page.getViewport({ scale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.floor(vp.width));
            canvas.height = Math.max(1, Math.floor(vp.height));
            const ctx = canvas.getContext('2d');
            if (!ctx) return '';
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            await page.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
            return canvas.toDataURL('image/jpeg', 0.62);
          } catch {
            return '';
          }
        }}
        onSaveFlashcards={async (drafts) => {
          if (props.onCreateFlashcards) {
            await props.onCreateFlashcards(drafts);
          }
        }}
        onOpenSelfQuiz={(pages) => {
          setActiveSubPanel(null);
          setSelfQuizPages(pages);
          setSelfQuizOpen(true);
        }}
      />

      {activeSubPanel === 'search' && (
        <div
          dir="rtl"
          data-floating-card="true"
          className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom,0px))] right-4 left-4 sm:left-auto sm:w-96 z-[52] rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-3 space-y-2.5 max-h-[calc(100dvh-9rem)] overflow-y-auto overscroll-contain"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <Search className="w-3.5 h-3.5 text-sky-600" />
              بحث داخل الملف (بدون إنترنت)
            </span>
            <button
              type="button"
              aria-label="إغلاق البحث"
              onClick={() => setActiveSubPanel(null)}
              className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="search"
              value={docSearchQuery}
              onChange={(e) => setDocSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && docSearchHits.length > 0) {
                  const next = (docSearchIdx + 1) % docSearchHits.length;
                  setDocSearchIdx(next);
                  jumpToPage(docSearchHits[next].page);
                }
              }}
              placeholder="اكتب كلمة أو عبارة للبحث…"
              aria-label="بحث داخل نص الملف المفتوح"
              className="flex-1 min-h-10 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-sky-600"
            />
            <button
              type="button"
              disabled={docSearchBusy || docSearchQuery.trim().length < 2}
              onClick={() => {
                const q = docSearchQuery.trim();
                if (q.length < 2) return;
                setDocSearchBusy(true);
                void (async () => {
                  try {
                    const targetDocId = String(docId || props.document?.id || '');
                    const contentHash = String(props.document?.contentHash || props.docHash || '');
                    let idxRec = targetDocId ? await getDocumentIndex(targetDocId) : null;
                    if (!idxRec && targetDocId && contentHash) {
                      const bytes = await getPdfBytes(contentHash).catch(() => null);
                      if (bytes) {
                        idxRec = await indexDocumentInBackground({
                          doc: {
                            id: targetDocId,
                            name: docTitle,
                            contentHash,
                            pageCount: numPages || 1,
                          },
                          buffer: bytes,
                        });
                      }
                    }
                    let hits = idxRec
                      ? searchIndexedPages(idxRec.pages, q, {
                          docId: idxRec.docId,
                          docName: idxRec.docName,
                          limit: 40,
                        })
                      : [];
                    let truncated = false;
                    // Live fallback directly against loaded PDF.js document when no local index exists yet
                    if (hits.length === 0 && pdfDoc && numPages > 0) {
                      const lowerQ = q.toLowerCase();
                      const liveHits: PdfSearchHit[] = [];
                      const scanLimit = Math.min(numPages, 250);
                      truncated = numPages > scanLimit;
                      for (let p = 1; p <= scanLimit; p += 1) {
                        const txt = await extractPageTextForTranslate(p).catch(() => '');
                        const pos = txt.toLowerCase().indexOf(lowerQ);
                        if (pos >= 0) {
                          const start = Math.max(0, pos - 40);
                          const end = Math.min(txt.length, pos + q.length + 80);
                          liveHits.push({
                            docId: targetDocId,
                            docName: docTitle,
                            page: p,
                            score: 1,
                            snippet: txt.slice(start, end).replace(/\s+/g, ' ').trim(),
                          });
                          if (liveHits.length >= 40) break;
                        }
                      }
                      hits = liveHits;
                    }
                    setDocSearchTruncated(truncated);
                    setDocSearchHits(hits);
                    setDocSearchIdx(0);
                    if (hits[0]) jumpToPage(hits[0].page);
                  } finally {
                    setDocSearchBusy(false);
                  }
                })();
              }}
              className="min-h-10 px-3 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer shrink-0"
            >
              {docSearchBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : 'بحث'}
            </button>
          </div>

          {docSearchHits.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-300">
                <span className="tabular-nums">
                  نتيجة {docSearchIdx + 1} من {docSearchHits.length} (ص {docSearchHits[docSearchIdx]?.page})
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="النتيجة السابقة"
                    onClick={() => {
                      const prev = (docSearchIdx - 1 + docSearchHits.length) % docSearchHits.length;
                      setDocSearchIdx(prev);
                      jumpToPage(docSearchHits[prev].page);
                    }}
                    className="w-8 h-8 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <ChevronUp className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    aria-label="النتيجة التالية"
                    onClick={() => {
                      const next = (docSearchIdx + 1) % docSearchHits.length;
                      setDocSearchIdx(next);
                      jumpToPage(docSearchHits[next].page);
                    }}
                    className="w-8 h-8 rounded-lg border border-slate-200 dark:border-slate-700 flex items-center justify-center hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <ChevronDown className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="max-h-40 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 rounded-xl border border-slate-100 dark:border-slate-800">
                {docSearchHits.map((hit, i) => (
                  <button
                    key={`${hit.page}_${i}`}
                    type="button"
                    onClick={() => {
                      setDocSearchIdx(i);
                      jumpToPage(hit.page);
                    }}
                    className={`w-full px-2.5 py-2 text-start text-[11px] hover:bg-sky-50 dark:hover:bg-sky-950/30 cursor-pointer ${
                      i === docSearchIdx ? 'bg-sky-50/80 dark:bg-sky-950/40' : ''
                    }`}
                  >
                    <div className="font-semibold text-sky-700 dark:text-sky-400 tabular-nums">
                      صفحة {hit.page}
                    </div>
                    <div className="text-slate-600 dark:text-slate-300 line-clamp-2">{hit.snippet}</div>
                  </button>
                ))}
              </div>
            </div>
          )}
          {docSearchTruncated && !docSearchBusy && (
            <p className="text-[11px] text-amber-700 dark:text-amber-300">
              شمل البحث المباشر أول 250 صفحة من أصل {numPages} لعدم توفر فهرس محلي للملف بعد.
            </p>
          )}
          {!docSearchBusy && docSearchQuery.trim().length >= 2 && docSearchHits.length === 0 && (
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              اضغط «بحث» أو جرّب كلمة أخرى.
            </p>
          )}
        </div>
      )}

      {activeSubPanel === 'stamps' && (
        <div
          data-floating-card="true"
          className="fixed bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] left-4 right-4 max-w-sm mx-auto z-[52] rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-3 max-h-[calc(100dvh-9rem)] overflow-y-auto overscroll-contain"
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-bold">اختر ملصقاً لتثبيته على الصفحة</span>
            <button
              type="button"
              onClick={() => setActiveSubPanel(null)}
              className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4 text-slate-400" />
            </button>
          </div>
          <div className="grid grid-cols-5 gap-1.5">
            {STAMPS.map((st) => (
              <button
                key={st.id}
                type="button"
                onClick={() => {
                  setActiveSubPanel(null);
                  setPendingPinDraft({
                    kind: 'stamp',
                    label: st.label,
                    content: st.emoji,
                  });
                }}
                className="p-2 rounded-xl bg-slate-50 dark:bg-slate-800 flex flex-col items-center gap-1 active:scale-95 cursor-pointer"
              >
                <span className="text-lg">{st.emoji}</span>
                <span className="text-[10px] font-medium">{st.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ب) إضافة ملاحظة مكتوبة */}
      {activeSubPanel === 'note' && (
        <div
          data-floating-card="true"
          className="fixed bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] left-4 right-4 max-w-sm mx-auto z-[52] rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-3.5 space-y-2.5 max-h-[calc(100dvh-9rem)] overflow-y-auto overscroll-contain"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold">ملصق ملاحظة مكتوبة</span>
            <button
              type="button"
              onClick={() => setActiveSubPanel(null)}
              className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4 text-slate-400" />
            </button>
          </div>

          <textarea
            rows={3}
            value={noteText}
            onChange={(e) => setNoteText(e.target.value)}
            placeholder="اكتب ملخصاً أو ملاحظة لتثبيتها على الصفحة..."
            className="w-full p-2.5 text-xs rounded-xl bg-slate-100 dark:bg-slate-800 outline-none resize-none"
          />

          <button
            type="button"
            onClick={() => {
              if (!noteText.trim()) return;
              setPendingPinDraft({
                kind: 'note',
                label: 'ملخص',
                content: noteText.trim(),
              });
              setNoteText('');
              setActiveSubPanel(null);
            }}
            className="w-full h-10 rounded-xl bg-blue-600 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Pin className="w-3.5 h-3.5" />
            <span>تثبيت الملاحظة على الصفحة</span>
          </button>
        </div>
      )}

      {/* ج) لوحة "تثبيت وسائط" المتوافقة مع الجوال (<label> يحيط بـ <input type="file">) + التسجيل المباشر */}
      {activeSubPanel === 'media' && (
        <div
          data-floating-card="true"
          className="fixed bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] left-4 right-4 max-w-md mx-auto z-[52] rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-3.5 space-y-3 max-h-[calc(100dvh-9rem)] overflow-y-auto overscroll-contain"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
              تثبيت وسائط على الصفحة
            </span>
            <button
              type="button"
              onClick={() => setActiveSubPanel(null)}
              className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4 text-slate-400" />
            </button>
          </div>

          {mediaNotice && (
            <div
              role="alert"
              className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-2.5 text-[11px] text-amber-900 dark:text-amber-200 space-y-2"
            >
              <div className="flex items-start gap-1.5">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <span>{mediaNotice}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    void (mediaBlockedKind === 'video'
                      ? startVideoRecording()
                      : startAudioRecording())
                  }
                  className="inline-flex min-h-9 items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white font-bold cursor-pointer active:scale-[0.98] transition"
                >
                  {mediaBlockedKind === 'video' ? (
                    <Video className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <Mic className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>إعادة محاولة التسجيل</span>
                </button>
                {isEmbeddedIframeContext() && typeof window !== 'undefined' && (
                  <a
                    href={window.location.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-9 items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900 text-amber-900 dark:text-amber-100 font-bold"
                  >
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                    <span>فتح في نافذة مستقلة</span>
                  </a>
                )}
              </div>
            </div>
          )}

          {/* أزرار اللمس المباشرة باستخدام <label> يحيط بـ <input type="file"> لضمان عملها على iOS و Android */}
          <div className="grid grid-cols-2 gap-2">
            <label className="min-h-12 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-emerald-50/70 dark:bg-emerald-950/30 hover:bg-emerald-100/70 flex items-center gap-2.5 text-xs font-bold text-slate-800 dark:text-slate-100 cursor-pointer active:scale-[0.98] transition">
              <input
                type="file"
                accept="image/*"
                className="sr-only"
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  e.currentTarget.value = '';
                  if (file) void handleMediaFilePicked(file, 'image');
                }}
              />
              <span className="w-8 h-8 rounded-lg bg-emerald-600 text-white flex items-center justify-center shrink-0">
                <ImageIcon className="w-4 h-4" />
              </span>
              <span>صورة</span>
            </label>

            <label className="min-h-12 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-purple-50/70 dark:bg-purple-950/30 hover:bg-purple-100/70 flex items-center gap-2.5 text-xs font-bold text-slate-800 dark:text-slate-100 cursor-pointer active:scale-[0.98] transition">
              <input
                type="file"
                accept="video/*"
                className="sr-only"
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  e.currentTarget.value = '';
                  if (file) void handleMediaFilePicked(file, 'video');
                }}
              />
              <span className="w-8 h-8 rounded-lg bg-purple-600 text-white flex items-center justify-center shrink-0">
                <Video className="w-4 h-4" />
              </span>
              <span>فيديو</span>
            </label>

            <label className="min-h-12 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-sky-50/70 dark:bg-sky-950/30 hover:bg-sky-100/70 flex items-center gap-2.5 text-xs font-bold text-slate-800 dark:text-slate-100 cursor-pointer active:scale-[0.98] transition">
              <input
                type="file"
                accept="audio/*"
                className="sr-only"
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  e.currentTarget.value = '';
                  if (file) void handleMediaFilePicked(file, 'voice');
                }}
              />
              <span className="w-8 h-8 rounded-lg bg-sky-600 text-white flex items-center justify-center shrink-0">
                <Music className="w-4 h-4" />
              </span>
              <span>ملف صوتي</span>
            </label>

            <label className="min-h-12 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-teal-50/70 dark:bg-teal-950/30 hover:bg-teal-100/70 flex items-center gap-2.5 text-xs font-bold text-slate-800 dark:text-slate-100 cursor-pointer active:scale-[0.98] transition">
              <input
                type="file"
                accept=".pdf,application/pdf"
                className="sr-only"
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0];
                  e.currentTarget.value = '';
                  if (file) void handleMediaFilePicked(file, 'file');
                }}
              />
              <span className="w-8 h-8 rounded-lg bg-teal-600 text-white flex items-center justify-center shrink-0">
                <Paperclip className="w-4 h-4" />
              </span>
              <span>ملف PDF</span>
            </label>
          </div>

          {/* أزرار التسجيل المباشر غير الحاجب لتمرير الكتاب */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-slate-100 dark:border-slate-800">
            <button
              type="button"
              disabled={startingAudio}
              onClick={() => void startAudioRecording()}
              className="min-h-11 px-3 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-60 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition"
            >
              {startingAudio ? (
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              ) : (
                <Mic className="w-4 h-4 shrink-0" />
              )}
              <span>{startingAudio ? 'جاري تشغيل الميكروفون...' : 'تسجيل صوت مباشر بالميكروفون'}</span>
            </button>

            <button
              type="button"
              onClick={() => void startVideoRecording()}
              className="min-h-11 px-3 py-2 rounded-xl bg-purple-600 hover:bg-purple-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition"
            >
              <Video className="w-4 h-4 shrink-0" />
              <span>تسجيل فيديو مباشر بالكاميرا</span>
            </button>
          </div>
        </div>
      )}

      {/* د) استوديو الترجمة العلمي المتكامل (فقرات / مقارنة ثنائية / بدون نت / قاموس / سجل / نطق) */}
      <PdfTranslateStudio
        open={activeSubPanel === 'translate'}
        onClose={() => setActiveSubPanel(null)}
        currentPage={currentPage}
        numPages={numPages}
        onJumpToPage={jumpToPage}
        loadPageText={extractPageTextForTranslate}
        sourceText={translateSourceText}
        onSourceTextChange={setTranslateSourceText}
        targetLang={translateTargetLang}
        onTargetLangChange={setTranslateTargetLang}
        engine={translateEngine}
        onEngineChange={setTranslateEngine}
        translatedText={translatedText}
        translateProvider={translateProvider}
        translateError={translateError}
        translating={translating}
        offlineMatchRatio={offlineMatchRatio}
        externalTranslateConfirmOpen={externalTranslateConfirmOpen}
        onSetExternalTranslateConfirmOpen={setExternalTranslateConfirmOpen}
        onRunTranslation={(text, lang, eng) => void runTranslation(text, lang, eng)}
        onRunExternalTranslation={(text, lang) => void runExplicitExternalTranslation(text, lang)}
        onPinTranslation={(content, label) => {
          setPendingPinDraft({
            kind: 'translation',
            label,
            content,
          });
          setActiveSubPanel(null);
        }}
        onOpenAskAi={() => setActiveSubPanel('ai')}
        onSaveFlashcard={
          props.onCreateFlashcards
            ? async (front, back, sourcePage) => {
                await props.onCreateFlashcards?.([
                  {
                    front,
                    back,
                    subjectId: props.document?.subjectId ?? null,
                    documentId: String(docId || props.document?.id || '') || null,
                    page: sourcePage,
                    topic: 'ترجمة',
                  },
                ]);
              }
            : undefined
        }
        history={translateHistory}
        onSelectHistory={(item) => {
          setTranslateSourceText(item.source);
          setTranslateTargetLang(item.targetLang);
          setTranslatedText(item.translated);
          setTranslateProvider(item.provider);
          setTranslateError(null);
          setOfflineMatchRatio(null);
        }}
        onClearHistory={() => {
          setTranslateHistory([]);
          try {
            if (typeof localStorage !== 'undefined') {
              localStorage.removeItem('smax_pdf_translate_history_v1');
            }
          } catch {}
        }}
        onStartRegionSelect={() => {
          setDrawMode(false);
          setPendingPinDraft(null);
          setRadialOpen(false);
          setActiveSubPanel(null);
          setTranslateSelectMode(true);
        }}
        selectedRegionPreviewUrl={selectedRegion?.dataUrl ?? null}
        selectedRegionPage={selectedRegion?.pageNumber ?? null}
        onClearRegionPreview={() => setSelectedRegion(null)}
        onRetranslateRegion={
          selectedRegion
            ? () => void runRegionTranslation(selectedRegion, translateTargetLang)
            : undefined
        }
        regionCropBusy={regionCropBusy}
      />

      {/* هـ) بطاقة اسأل AI */}
      {activeSubPanel === 'ai' && (
        <div
          data-floating-card="true"
          className="fixed bottom-[calc(5rem+env(safe-area-inset-bottom,0px))] left-4 right-4 max-w-md mx-auto z-[52] rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-3.5 space-y-2.5 max-h-[calc(100dvh-9rem)] overflow-y-auto overscroll-contain"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-purple-600">
              اسأل AI عن الصفحة {currentPage}
            </span>
            <button
              type="button"
              onClick={() => setActiveSubPanel(null)}
              className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <X className="w-4 h-4 text-slate-400" />
            </button>
          </div>

          <div className="flex gap-1.5">
            <input
              type="text"
              value={aiPromptInput}
              onChange={(e) => setAiPromptInput(e.target.value)}
              placeholder="اكتب سؤالك أو اتركه فارغاً للشرح..."
              className="flex-1 h-9 px-2.5 text-xs rounded-xl bg-slate-100 dark:bg-slate-800 outline-none"
            />
            <button
              type="button"
              onClick={() => void handleAskAiPage()}
              disabled={aiLoading}
              className="px-3 h-9 rounded-xl bg-purple-600 text-white text-xs font-bold cursor-pointer"
            >
              {aiLoading ? '...' : 'إرسال'}
            </button>
          </div>

          {aiResponseText && (
            <>
              <div className="max-h-40 overflow-y-auto text-xs leading-relaxed text-slate-700 dark:text-slate-200 bg-slate-50 dark:bg-slate-800/60 p-2.5 rounded-xl whitespace-pre-wrap">
                {aiResponseText}
              </div>
              <button
                type="button"
                onClick={() => {
                  setPendingPinDraft({
                    kind: 'ai',
                    label: 'شرح AI',
                    content: aiResponseText,
                  });
                  setActiveSubPanel(null);
                }}
                className="w-full h-9 rounded-xl bg-purple-600 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Pin className="w-3.5 h-3.5" />
                <span>تثبيت الرد كملصق في الصفحة</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* و) الانتقال السريع لرقم صفحة */}
      {activeSubPanel === 'jump_page' && (
        <div
          data-floating-card="true"
          className="fixed bottom-[calc(4rem+env(safe-area-inset-bottom,0px))] right-4 z-[52] w-44 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-3 space-y-2"
        >
          <div className="flex items-center justify-between text-[11px] font-bold">
            <span>انتقال إلى صفحة</span>
            <button type="button" onClick={() => setActiveSubPanel(null)} className="cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="flex gap-1.5">
            <input
              type="number"
              min={1}
              max={numPages}
              value={jumpInput}
              onChange={(e) => setJumpInput(e.target.value)}
              className="w-full h-9 px-2 text-xs rounded-lg bg-slate-100 dark:bg-slate-800 text-center font-bold outline-none"
              autoFocus
            />
            <button
              type="button"
              onClick={() => {
                jumpToPage(Number(jumpInput) || 1);
                setActiveSubPanel(null);
              }}
              className="px-2.5 h-9 rounded-lg bg-blue-600 text-white text-xs font-bold cursor-pointer"
            >
              اذهب
            </button>
          </div>
        </div>
      )}

      {/* ز) العارض العائم غير الحاجب للملصق والوسائط — يسمح بتحريك الكتاب ومشاهدة الفيديو/الصورة/الصوت معاً */}
      {openedPin && (
        <FloatingDraggableCard
          title={openedPin.label}
          icon={pinKindIcon(openedPin)}
          collapsed={openedCollapsed}
          onToggleCollapse={() => setOpenedCollapsed((v) => !v)}
          widthClass={
            openedExpanded ? 'w-[min(95vw,560px)]' : 'w-[min(92vw,360px)]'
          }
          extraActions={
            <>
              {(openedPin.kind === 'image' ||
                openedPin.kind === 'video' ||
                openedPin.kind === 'file') && (
                <button
                  type="button"
                  onClick={() => setOpenedExpanded((v) => !v)}
                  className="w-8 h-8 rounded-lg hover:bg-slate-200/70 dark:hover:bg-slate-800 flex items-center justify-center text-slate-600 dark:text-slate-300 cursor-pointer"
                  aria-label="تغيير الحجم"
                >
                  {openedExpanded ? (
                    <Minimize2 className="w-3.5 h-3.5" />
                  ) : (
                    <Maximize2 className="w-3.5 h-3.5" />
                  )}
                </button>
              )}
              <button
                type="button"
                onClick={() => handleDeletePin(openedPin)}
                className="w-8 h-8 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-600 flex items-center justify-center cursor-pointer"
                aria-label="حذف الملصق"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </>
          }
          onClose={() => setOpenedPin(null)}
        >
          <div className="p-3 space-y-2.5">
            {openedPin.content && (
              <div className="max-h-56 overflow-y-auto text-xs leading-relaxed bg-slate-50 dark:bg-slate-800/60 p-3 rounded-xl whitespace-pre-wrap text-slate-800 dark:text-slate-100">
                {openedPin.content}
              </div>
            )}

            {openedMediaLoading && (
              <div className="py-6 flex items-center justify-center gap-2 text-xs text-slate-500">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>جاري تحميل الوسائط...</span>
              </div>
            )}

            {!openedMediaLoading && openedPin.kind === 'voice' && openedMediaUrl && (
              <div className="space-y-1.5">
                <audio key={openedMediaUrl} controls src={openedMediaUrl} className="w-full h-10" />
                {(openedPin.durationSec || openedPin.sizeBytes) && (
                  <div className="text-[11px] text-slate-500 flex items-center gap-2 px-1 tabular-nums">
                    {openedPin.durationSec ? (
                      <span>المدة: {formatDurationSeconds(openedPin.durationSec)}</span>
                    ) : null}
                    {openedPin.sizeBytes ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{formatMediaBytes(openedPin.sizeBytes)}</span>
                      </>
                    ) : null}
                  </div>
                )}
              </div>
            )}

            {!openedMediaLoading && openedPin.kind === 'video' && (
              <div className="space-y-1.5">
                {openedMediaUrl ? (
                  <video
                    key={openedMediaUrl}
                    src={openedMediaUrl}
                    controls
                    playsInline
                    className={`w-full rounded-xl bg-black ${
                      openedExpanded ? 'max-h-[60vh]' : 'max-h-52'
                    }`}
                  />
                ) : (
                  <div className="rounded-xl bg-slate-100 dark:bg-slate-800 p-4 text-center text-xs text-slate-500">
                    تعذّر العثور على ملف الفيديو في التخزين المحلي.
                  </div>
                )}
                {(openedPin.durationSec || openedPin.sizeBytes) && (
                  <div className="text-[11px] text-slate-500 flex items-center gap-2 px-1 tabular-nums">
                    {openedPin.durationSec ? (
                      <span>المدة: {formatDurationSeconds(openedPin.durationSec)}</span>
                    ) : null}
                    {openedPin.sizeBytes ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{formatMediaBytes(openedPin.sizeBytes)}</span>
                      </>
                    ) : null}
                  </div>
                )}
              </div>
            )}

            {!openedMediaLoading && openedPin.kind === 'image' && (
              <div className="space-y-1.5">
                {openedMediaUrl ? (
                  <img
                    src={openedMediaUrl}
                    alt={openedPin.fileName || openedPin.label}
                    referrerPolicy="no-referrer"
                    className={`w-full object-contain rounded-xl bg-slate-100 dark:bg-slate-800 ${
                      openedExpanded ? 'max-h-[65vh]' : 'max-h-56'
                    }`}
                  />
                ) : (
                  <div className="rounded-xl bg-slate-100 dark:bg-slate-800 p-4 text-center text-xs text-slate-500">
                    تعذّر العثور على الصورة في التخزين المحلي.
                  </div>
                )}
              </div>
            )}

            {!openedMediaLoading && openedPin.kind === 'file' && openedMediaUrl && (
              <div className="space-y-2">
                {openedPin.fileMime?.startsWith('image/') && !openedPin.fileMime.includes('svg') ? (
                  <img
                    src={openedMediaUrl}
                    alt={openedPin.fileName}
                    referrerPolicy="no-referrer"
                    className="w-full max-h-64 object-contain rounded-xl bg-slate-100 dark:bg-slate-800"
                  />
                ) : openedPin.fileMime === 'application/pdf' ? (
                  <iframe
                    src={openedMediaUrl}
                    title={openedPin.fileName || openedPin.label}
                    referrerPolicy="no-referrer"
                    className={`w-full rounded-xl border border-slate-200 dark:border-slate-700 ${
                      openedExpanded ? 'h-[60vh]' : 'h-60'
                    }`}
                  />
                ) : (
                  <div className="rounded-xl bg-slate-100 dark:bg-slate-800 p-4 text-center text-xs text-slate-600 dark:text-slate-300">
                    لا يمكن معاينة هذا النوع من الملفات داخل القارئ لأسباب أمنية؛ يمكنك تحميله مباشرة.
                  </div>
                )}
                <a
                  href={openedMediaUrl}
                  download={openedPin.fileName || 'attachment'}
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-600 hover:underline"
                >
                  <span>تحميل / فتح المرفق</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            )}

            {openedPin.kind === 'calc' && openedPin.content && (
              <button
                type="button"
                onClick={() => void navigator.clipboard?.writeText(openedPin.content || '')}
                className="w-full h-9 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>نسخ النتيجة</span>
              </button>
            )}
          </div>
        </FloatingDraggableCard>
      )}

      <CloudConsentModal
        open={aiUploadConsentOpen}
        language="ar"
        summary={
          pendingRegionConsent
            ? 'سيُرسل الجزء المحدد من صفحة ملف PDF إلى خادم التطبيق ونموذج Gemini لقراءته وترجمته بدقة عالية فقط.'
            : pendingTextConsent
              ? 'سيُرسل النص المحدد من ملف PDF إلى خادم التطبيق ونموذج Gemini لترجمته فقط.'
              : 'سيُرسل نص الصفحة الحالية من ملف PDF إلى خادم التطبيق ونموذج Gemini للإجابة عن سؤالك فقط.'
        }
        onAccept={() => {
          setAiUploadConsentOpen(false);
          if (pendingRegionConsent) {
            const target = pendingRegionConsent;
            setPendingRegionConsent(null);
            void runRegionTranslation(target, translateTargetLang, true);
            return;
          }
          if (pendingTextConsent) {
            const target = pendingTextConsent;
            setPendingTextConsent(null);
            void runTranslation(target.rawInput, target.targetLang, 'ai', true);
            return;
          }
          void handleAskAiPage(true);
        }}
        onDecline={() => {
          setAiUploadConsentOpen(false);
          setPendingRegionConsent(null);
          setPendingTextConsent(null);
        }}
      />

      <SelfQuizModal
        open={selfQuizOpen}
        onClose={() => setSelfQuizOpen(false)}
        language="ar"
        subjectId={props.document?.subjectId ?? null}
        subjectName={
          typeof props.subjectName === 'string' && props.subjectName.trim()
            ? props.subjectName.trim()
            : docTitle
        }
        docId={String(docId || props.document?.id || '') || null}
        sourcePages={selfQuizPages}
        flashcards={Array.isArray(props.flashcards) ? props.flashcards : []}
        onSaveFlashcards={props.onCreateFlashcards}
        onAddRevisionTask={props.onAddRevisionTask}
      />

      <PdfSignaturePad
        open={signatureOpen}
        onClose={() => setSignatureOpen(false)}
        onSaveSignature={(blob, width, height) => {
          setSignatureOpen(false);
          setPendingPinDraft({
            kind: 'image',
            label: 'توقيع رقمي',
            fileName: `signature-${Date.now()}.png`,
            fileMime: 'image/png',
            sizeBytes: blob.size,
            width,
            height,
            pendingBlob: blob,
          });
        }}
      />
    </div>
  );
};

export default PdfReader;
