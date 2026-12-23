import type { WorkBook } from "xlsx";
import { Capacitor, registerPlugin } from "@capacitor/core";
import { Filesystem, Directory } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { toast } from "sonner";
import { sanitizeFormulaInput, getDhakaTodayDateKey } from "@/lib/utils";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const CSV_MIME = "text/csv;charset=utf-8";
const PDF_MIME = "application/pdf";
const JSON_MIME = "application/json";

// [FILE-07] Track temporary Blob Object URLs so none leak on downloads or navigation
const activeObjectUrls = new Set<string>();

function createTrackedObjectUrl(blob: Blob): string {
  const url = URL.createObjectURL(blob);
  activeObjectUrls.add(url);
  return url;
}

function revokeTrackedObjectUrl(url: string): void {
  if (!url) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore
  }
  activeObjectUrls.delete(url);
}

if (typeof window !== "undefined") {
  const revokeAllTrackedUrls = () => {
    activeObjectUrls.forEach((url) => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    });
    activeObjectUrls.clear();
  };
  window.addEventListener("pagehide", revokeAllTrackedUrls);
  window.addEventListener("beforeunload", revokeAllTrackedUrls);
}

export interface SavedNativePdfResult {
  savedToDownloads: boolean;
  contentUri: string;
  cacheFileUri: string;
  displayPath: string;
  filename: string;
  sizeBytes: number;
}

interface NativePrintPluginInterface {
  printHtml(options: {
    html: string;
    jobName?: string;
    orientation?: "portrait" | "landscape";
    baseUrl?: string;
  }): Promise<{ started: boolean; jobName: string }>;
  savePdfToDownloads(options: {
    filename: string;
    base64Data: string;
    mimeType?: string;
  }): Promise<SavedNativePdfResult>;
  openPdf(options: {
    contentUri?: string;
    cacheFileUri?: string;
    mimeType?: string;
  }): Promise<{ opened: boolean }>;
}

const NativePrint = registerPlugin<NativePrintPluginInterface>("NativePrint");

export interface PrintActionRequest {
  id: string;
  title: string;
  filename: string;
  orientation: "portrait" | "landscape";
  html: string;
  resolve: () => void;
}

type PrintActionPresenter = (request: PrintActionRequest) => void;
let activePrintActionPresenter: PrintActionPresenter | null = null;

/**
 * Registers the global mobile Print Action Popup presenter (mounted once in App.tsx).
 */
export function registerPrintActionPresenter(presenter: PrintActionPresenter): () => void {
  activePrintActionPresenter = presenter;
  return () => {
    if (activePrintActionPresenter === presenter) {
      activePrintActionPresenter = null;
    }
  };
}

/**
 * Detects whether the app is running inside a native Capacitor WebView (Android / iOS).
 */
export function isCapacitorNative(): boolean {
  try {
    if (typeof Capacitor?.isNativePlatform === "function" && Capacitor.isNativePlatform()) {
      return true;
    }
    const winCap = typeof window !== "undefined" ? (window as any).Capacitor : undefined;
    if (typeof winCap?.isNativePlatform === "function" && winCap.isNativePlatform()) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Checks whether our custom native Android NativePrint plugin is registered and available.
 */
export function isNativePrintAvailable(): boolean {
  try {
    return (
      isCapacitorNative() &&
      Capacitor.getPlatform() === "android" &&
      Capacitor.isPluginAvailable("NativePrint")
    );
  } catch {
    return false;
  }
}

/**
 * Detects whether the app is running on a Capacitor native WebView or a mobile/tablet browser
 * where `window.print()` or `<a download>` may be unsupported or unreliable.
 */
export function isMobileEnvironment(): boolean {
  if (isCapacitorNative()) return true;
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) {
    return true;
  }
  // iPadOS desktop-class UA detection
  if (
    typeof window !== "undefined" &&
    navigator.maxTouchPoints > 1 &&
    /Macintosh/i.test(ua)
  ) {
    return true;
  }
  return false;
}

/**
 * [FILE-06] Sanitizes export filenames (removes invalid filesystem characters, trailing dots/spaces)
 * and appends a canonical Asia/Dhaka YYYY-MM-DD date stamp when no date stamp is already present.
 */
function sanitizeFileName(rawName: string, extension: string): string {
  const ext = extension.startsWith(".") ? extension : `.${extension}`;
  const stripped = String(rawName || "")
    .normalize("NFC")
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F\x7F]+/g, "_");
  const base = stripped.toLowerCase().endsWith(ext.toLowerCase())
    ? stripped.slice(0, stripped.length - ext.length)
    : stripped;
  let safeBase = base
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_.\-]+|[_.\-]+$/g, "")
    .slice(0, 96);

  if (!safeBase) {
    safeBase = "Hamko_ERP_Export";
  }

  const hasDateStamp = /\d{4}[-_]?\d{2}[-_]?\d{2}/.test(safeBase);
  if (!hasDateStamp) {
    const dhakaDate = getDhakaTodayDateKey();
    if (dhakaDate) {
      safeBase = `${safeBase}_${dhakaDate}`;
    }
  }

  return `${safeBase}${ext}`;
}

/**
 * Converts a Uint8Array to a raw base64 string in safe chunks without overflowing the call stack.
 */
function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    chunks.push(String.fromCharCode(...sub));
  }
  return btoa(chunks.join(""));
}

function isUserShareCancelError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || "").toLowerCase();
  return (
    msg.includes("cancel") ||
    msg.includes("canceled") ||
    msg.includes("cancelled") ||
    msg.includes("dismiss") ||
    msg.includes("aborterror") ||
    msg.includes("share canceled")
  );
}

function escapeHtml(text: string): string {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// =============================================================================
// Pure-sRGB Color Normalization & Local Image Inlining (eliminates Tailwind v4
// oklch() / oklab() / color-mix() crashes in html2canvas / html2pdf.js)
// =============================================================================

let colorNormalizerCtx: CanvasRenderingContext2D | null | undefined;
const colorCache = new Map<string, string>();
const localImageDataUriCache = new Map<string, string>();

function getColorNormalizerContext(): CanvasRenderingContext2D | null {
  if (colorNormalizerCtx !== undefined) return colorNormalizerCtx;
  if (typeof document === "undefined") {
    colorNormalizerCtx = null;
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    colorNormalizerCtx = canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    colorNormalizerCtx = null;
  }
  return colorNormalizerCtx;
}

/**
 * Resolves any modern CSS color (including Tailwind v4 `oklch()`, `oklab()`, `color-mix()`)
 * into a safe sRGB `rgb(...)` / `rgba(...)` string that html2canvas and WebView always parse cleanly.
 */
function toSafeRgbColor(rawColor: string | null | undefined, fallback = "#000000"): string {
  if (!rawColor) return fallback;
  const trimmed = rawColor.trim();
  if (!trimmed) return fallback;
  if (
    trimmed === "transparent" ||
    trimmed === "none" ||
    trimmed === "inherit" ||
    trimmed === "currentcolor" ||
    trimmed === "currentColor"
  ) {
    return trimmed;
  }
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) {
    return trimmed;
  }
  if (/^rgba?\(\s*\d+(\.\d+)?\s*,\s*\d+(\.\d+)?\s*,\s*\d+(\.\d+)?(\s*,\s*[\d.]+)?\s*\)$/i.test(trimmed)) {
    return trimmed;
  }

  const cached = colorCache.get(trimmed);
  if (cached) return cached;

  const ctx = getColorNormalizerContext();
  if (!ctx) {
    return /(oklch|oklab|color-mix|lab\(|lch\()/i.test(trimmed) ? fallback : trimmed;
  }

  try {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = trimmed;
    ctx.fillRect(0, 0, 1, 1);
    const data = ctx.getImageData(0, 0, 1, 1).data;
    const [r, g, b, a] = data;
    const normalized =
      a === 0
        ? "transparent"
        : a === 255
        ? `rgb(${r}, ${g}, ${b})`
        : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
    colorCache.set(trimmed, normalized);
    return normalized;
  } catch {
    return fallback;
  }
}

/**
 * Scrubs unsupported Tailwind v4 color functions from an inline CSS string.
 */
function scrubUnsupportedCssColors(cssText: string): string {
  if (!cssText || !/(oklch|oklab|color-mix|\blab\(|\blch\()/i.test(cssText)) {
    return cssText;
  }
  // Replace nested/simple unsupported color expressions with safe neutral hex/rgb fallbacks
  return cssText.replace(/(?:oklch|oklab|color-mix|lab|lch)\([^;{}]*\)/gi, (match) => {
    return toSafeRgbColor(match, "#334155");
  });
}

async function fetchLocalImageAsDataUri(src: string): Promise<string | null> {
  if (!src || src.startsWith("data:") || src.startsWith("blob:")) return src;
  const cached = localImageDataUriCache.get(src);
  if (cached) return cached;

  try {
    const resolvedUrl = new URL(src, window.location.origin);
    if (resolvedUrl.origin !== window.location.origin) {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await fetch(resolvedUrl.toString(), { signal: controller.signal });
      if (!res.ok) return null;
      const blob = await res.blob();
      const dataUri = await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
      if (dataUri) {
        localImageDataUriCache.set(src, dataUri);
      }
      return dataUri;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function inlineCloneImages(cloneRoot: HTMLElement): Promise<void> {
  const imgs = Array.from(cloneRoot.querySelectorAll("img"));
  if (imgs.length === 0) return;

  await Promise.all(
    imgs.map(async (img) => {
      const rawSrc = img.getAttribute("src") || "";
      if (!rawSrc || rawSrc.startsWith("data:")) return;
      let dataUri = await fetchLocalImageAsDataUri(rawSrc);
      if (!dataUri && rawSrc === "/logo.png") {
        dataUri = await fetchLocalImageAsDataUri("/Hamko.png");
      }
      if (dataUri) {
        img.setAttribute("src", dataUri);
      }
    }),
  );
}

/**
 * Copies safe computed layout & sRGB color styles from a visible on-screen Tailwind element
 * onto its detached clone so Reports/Handover cards render accurately inside a pure-Hex document
 * without relying on Tailwind v4 `oklch()` / `color-mix()` stylesheets.
 */
function bakeVisibleComputedStyles(origRoot: HTMLElement, cloneRoot: HTMLElement): void {
  const origElements = [origRoot, ...Array.from(origRoot.querySelectorAll("*"))];
  const cloneElements = [cloneRoot, ...Array.from(cloneRoot.querySelectorAll("*"))];

  if (origElements.length !== cloneElements.length) {
    return;
  }

  for (let i = 0; i < origElements.length; i++) {
    const orig = origElements[i];
    const clone = cloneElements[i];

    // Handle SVG charts & QR icons
    if (orig instanceof SVGElement && clone instanceof SVGElement) {
      const cs = window.getComputedStyle(orig);
      if (orig.tagName.toLowerCase() === "svg") {
        const rect = orig.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          clone.setAttribute("width", String(Math.round(rect.width)));
          clone.setAttribute("height", String(Math.round(rect.height)));
          clone.style.maxWidth = "100%";
        }
      }
      if (cs.fill && cs.fill !== "none") {
        clone.style.fill = toSafeRgbColor(cs.fill, "#111827");
      }
      if (cs.stroke && cs.stroke !== "none") {
        clone.style.stroke = toSafeRgbColor(cs.stroke, "#111827");
      }
      continue;
    }

    if (!(orig instanceof HTMLElement) || !(clone instanceof HTMLElement)) {
      continue;
    }

    const cs = window.getComputedStyle(orig);
    if (cs.display === "none") continue;

    // Preserve layout & typography structure for Tailwind-styled cards/tables
    if (!clone.style.display && cs.display && cs.display !== "inline") {
      clone.style.display = cs.display;
    }
    if (cs.display === "flex" || cs.display === "inline-flex") {
      if (!clone.style.flexDirection) clone.style.flexDirection = cs.flexDirection;
      if (!clone.style.justifyContent) clone.style.justifyContent = cs.justifyContent;
      if (!clone.style.alignItems) clone.style.alignItems = cs.alignItems;
      if (!clone.style.flexWrap) clone.style.flexWrap = cs.flexWrap;
      if (!clone.style.gap && cs.gap && cs.gap !== "normal") clone.style.gap = cs.gap;
    } else if (cs.display === "grid" || cs.display === "inline-grid") {
      if (!clone.style.gridTemplateColumns && cs.gridTemplateColumns && cs.gridTemplateColumns !== "none") {
        clone.style.gridTemplateColumns = cs.gridTemplateColumns;
      }
      if (!clone.style.gap && cs.gap && cs.gap !== "normal") clone.style.gap = cs.gap;
    }

    if (!clone.style.padding && cs.padding && cs.padding !== "0px") {
      clone.style.padding = cs.padding;
    }
    if (!clone.style.margin && cs.margin && cs.margin !== "0px") {
      clone.style.margin = cs.margin;
    }
    if (!clone.style.fontSize && cs.fontSize) {
      clone.style.fontSize = cs.fontSize;
    }
    if (!clone.style.fontWeight && cs.fontWeight) {
      clone.style.fontWeight = cs.fontWeight;
    }
    if (!clone.style.textAlign && cs.textAlign) {
      clone.style.textAlign = cs.textAlign;
    }
    if (!clone.style.borderRadius && cs.borderRadius && cs.borderRadius !== "0px") {
      clone.style.borderRadius = cs.borderRadius;
    }

    // Force readable light-mode colors converted strictly to sRGB
    const bg = toSafeRgbColor(cs.backgroundColor, "transparent");
    if (bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)") {
      // Avoid dark-theme black backgrounds on white paper printouts
      const rgbMatch = bg.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
      const isDarkCardBg =
        rgbMatch &&
        Number(rgbMatch[1]) < 45 &&
        Number(rgbMatch[2]) < 55 &&
        Number(rgbMatch[3]) < 70 &&
        !orig.classList.contains("bg-primary") &&
        !orig.classList.contains("collection-badge");
      clone.style.backgroundColor = isDarkCardBg ? "#ffffff" : bg;
    }

    const fg = toSafeRgbColor(cs.color, "#000000");
    const fgMatch = fg.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
    const isNearWhiteText =
      fgMatch &&
      Number(fgMatch[1]) > 225 &&
      Number(fgMatch[2]) > 225 &&
      Number(fgMatch[3]) > 225 &&
      !orig.closest(".collection-badge") &&
      !orig.closest(".bg-primary") &&
      !orig.classList.contains("bg-primary");
    clone.style.color = isNearWhiteText ? "#111827" : fg;

    if (cs.borderTopWidth && cs.borderTopWidth !== "0px" && cs.borderTopStyle !== "none") {
      clone.style.borderTop = `${cs.borderTopWidth} ${cs.borderTopStyle} ${toSafeRgbColor(cs.borderTopColor, "#cbd5e1")}`;
    }
    if (cs.borderRightWidth && cs.borderRightWidth !== "0px" && cs.borderRightStyle !== "none") {
      clone.style.borderRight = `${cs.borderRightWidth} ${cs.borderRightStyle} ${toSafeRgbColor(cs.borderRightColor, "#cbd5e1")}`;
    }
    if (cs.borderBottomWidth && cs.borderBottomWidth !== "0px" && cs.borderBottomStyle !== "none") {
      clone.style.borderBottom = `${cs.borderBottomWidth} ${cs.borderBottomStyle} ${toSafeRgbColor(cs.borderBottomColor, "#cbd5e1")}`;
    }
    if (cs.borderLeftWidth && cs.borderLeftWidth !== "0px" && cs.borderLeftStyle !== "none") {
      clone.style.borderLeft = `${cs.borderLeftWidth} ${cs.borderLeftStyle} ${toSafeRgbColor(cs.borderLeftColor, "#cbd5e1")}`;
    }
  }
}

/**
 * Pure-Hex A4 print CSS matching `src/styles.css` print templates without any Tailwind v4
 * `oklch()` / `oklab()` / `color-mix()` declarations.
 */
function buildStandalonePureHexPrintCss(orientation: "portrait" | "landscape"): string {
  return `
    @page {
      size: A4 ${orientation};
      margin: 10mm 12mm 10mm 12mm;
    }
    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff !important;
      color: #000000 !important;
      font-family: Arial, Helvetica, 'Noto Sans Bengali', 'Hind Siliguri', sans-serif;
      font-size: 12px;
      line-height: 1.35;
      width: 100%;
    }
    #hamko-standalone-print-root {
      width: 100%;
      max-width: 100%;
      margin: 0 auto;
      padding: 4px 2px;
      background: #ffffff;
      color: #000000;
    }
    .no-print, button, [data-bolt] {
      display: none !important;
    }
    img {
      max-width: 100%;
      height: auto;
    }
    hr, .pi-header-divider {
      border: none;
      border-top: 2px solid #000000 !important;
      margin: 8px 0;
      width: 100%;
      opacity: 1;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    thead {
      display: table-header-group;
    }
    tr {
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .print-invoice-root,
    .pdf-container,
    .print-container,
    .ledger-pdf-container {
      display: block !important;
      visibility: visible !important;
      width: 100% !important;
      max-width: 100% !important;
      margin: 0 auto !important;
      background: #ffffff !important;
      color: #000000 !important;
      font-family: Arial, Helvetica, 'Noto Sans Bengali', sans-serif !important;
    }
    .pi-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      margin-bottom: 6px;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .pi-logo {
      height: 40px;
      max-height: 40px;
      width: auto;
      object-fit: contain;
      display: block;
    }
    .pi-title {
      font-family: Georgia, 'Times New Roman', Times, serif !important;
      font-size: 18px;
      font-weight: 700;
      color: #000000;
      margin: 0 0 2px 0;
      line-height: 1.2;
      text-align: center;
    }
    .pi-subtitle {
      font-family: Arial, Helvetica, sans-serif !important;
      font-size: 12px;
      font-weight: 500;
      color: #333333;
      margin: 0;
      line-height: 1.2;
      text-align: center;
    }
    .pi-meta-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      border: 1px solid #000000;
      margin: 8px 0;
      width: 100%;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .pi-meta-block {
      padding: 6px 10px;
      border-right: 1px solid #000000;
    }
    .pi-meta-block:last-child {
      border-right: none;
    }
    .pi-meta-row {
      display: flex;
      font-size: 11.5px;
      padding: 1px 0;
      gap: 6px;
    }
    .pi-meta-label {
      font-weight: 700;
      min-width: 80px;
    }
    .pi-barcode {
      display: flex;
      align-items: flex-end;
      height: 22px;
      max-height: 22px;
      overflow: hidden;
      margin: 2px 0;
    }
    .pi-bar {
      display: inline-block;
      height: 22px;
    }
    .pi-items-table {
      width: 100%;
      border-collapse: collapse;
      border: 1.5px solid #000000;
      margin-bottom: 4px;
    }
    .pi-items-table th {
      border: 1px solid #000000;
      background: #f0f0f0;
      font-size: 12px;
      font-weight: 700;
      padding: 5px 6px;
      text-align: center;
      color: #000000;
    }
    .pi-items-table td {
      border: 1px solid #000000;
      font-size: 11.5px;
      padding: 4px 6px;
      color: #000000;
    }
    .pi-col-sr { width: 46px; text-align: center; }
    .pi-col-desc { text-align: left; }
    .pi-col-qty { width: 58px; text-align: center; }
    .pi-col-rate { width: 80px; text-align: right; }
    .pi-col-amount { width: 92px; text-align: right; }
    .pi-tier-tag { font-size: 10.5px; color: #555555; margin-left: 4px; }
    .pi-empty-row td { height: 14px; }
    .pi-summary {
      display: flex;
      justify-content: space-between;
      margin-bottom: 6px;
      gap: 8px;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .pi-summary-left { flex: 1; }
    .pi-summary-qty { font-size: 13px; font-weight: 700; padding: 2px 0; }
    .pi-summary-right { flex: 1; max-width: 280px; }
    .pi-sum-row {
      display: flex;
      justify-content: space-between;
      font-size: 13px;
      font-weight: 700;
      padding: 4px 6px;
      border-bottom: 1px dotted #999999;
    }
    .pi-sum-grand {
      font-weight: 700;
      font-size: 13px;
      border: 1.5px solid #000000;
      padding: 4px 6px;
      margin-top: 2px;
      background: #f5f5f5;
    }
    .pi-sum-net {
      font-weight: 700;
      font-size: 13px;
      border: 1.5px solid #000000;
      padding: 4px 6px;
      margin-top: 2px;
      background: #e8e8e8;
    }
    .pi-signatures, .signature-section, .ledger-signature-footer {
      display: flex;
      justify-content: space-between;
      margin-top: 14px;
      padding-top: 4px;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .pi-sig-block p { font-size: 11.5px; margin: 6px 0; }
    .pi-sig-right { text-align: right; }
    .ledger-table, .clean-ledger-table {
      width: 100%;
      border-collapse: collapse;
    }
    .ledger-table th, .ledger-table td,
    .clean-ledger-table th, .clean-ledger-table td {
      border: 1px solid #000000;
      padding: 5px 7px;
      font-size: 10.5px;
      vertical-align: top;
      word-break: break-word;
    }
    .ledger-table th, .clean-ledger-table th {
      background: #f2f2f2;
      font-weight: 700;
    }
    .collection-badge, .collection-badge * {
      background-color: #059669 !important;
      color: #ffffff !important;
    }
    .font-bold, strong, b { font-weight: 700; }
    .font-semibold { font-weight: 600; }
    .font-mono { font-family: 'Courier New', Courier, monospace; }
    .text-right { text-align: right; }
    .text-center { text-align: center; }
    .text-left { text-align: left; }
    .uppercase { text-transform: uppercase; }
    .space-y-4 > * + * { margin-top: 12px; }
    .space-y-3 > * + * { margin-top: 9px; }
    .space-y-2 > * + * { margin-top: 6px; }
  `;
}

/**
 * Converts a target DOM element (hidden print portal OR visible Tailwind report/slip)
 * into a self-contained pure-Hex HTML document free of Tailwind v4 `oklch()` / `color-mix()`.
 */
export async function buildStandalonePrintableHtml(
  sourceEl: HTMLElement,
  options?: {
    title?: string;
    orientation?: "portrait" | "landscape";
  },
): Promise<string> {
  const orientation = options?.orientation || "portrait";
  const docTitle = options?.title || "Hamko ERP Document";

  const isSourceVisible =
    typeof window !== "undefined" &&
    window.getComputedStyle(sourceEl).display !== "none" &&
    !sourceEl.classList.contains("hidden");

  const clone = sourceEl.cloneNode(true) as HTMLElement;

  // For visible Tailwind-styled containers (e.g., #report-content), bake sRGB computed styles BEFORE removing buttons/classes
  if (isSourceVisible) {
    bakeVisibleComputedStyles(sourceEl, clone);
  }

  // Strip interactive controls, hidden utility guards, and scripts
  clone.classList.remove("hidden", "print:block");
  clone.style.display = "block";
  clone.style.visibility = "visible";
  clone.style.position = "static";
  clone.style.width = "100%";
  clone.style.maxWidth = "100%";
  clone.style.backgroundColor = "#ffffff";
  if (!isSourceVisible) {
    clone.style.color = "#000000";
  }

  clone.querySelectorAll(".no-print, button, script, iframe").forEach((node) => {
    node.remove();
  });

  clone.querySelectorAll(".hidden").forEach((el) => {
    if (el.classList.contains("print:block") || el.classList.contains("print-container")) {
      el.classList.remove("hidden");
      (el as HTMLElement).style.display = "block";
    }
  });

  // Scrub any inline oklch() / oklab() / color-mix() tokens from the entire cloned subtree
  const allCloned = [clone, ...Array.from(clone.querySelectorAll("*"))];
  for (const node of allCloned) {
    const rawStyle = node.getAttribute("style");
    if (rawStyle && /(oklch|oklab|color-mix|\blab\(|\blch\()/i.test(rawStyle)) {
      node.setAttribute("style", scrubUnsupportedCssColors(rawStyle));
    }
  }

  // Inline local logos/images as base64 data URIs so Android PrintManager & iframe always render them
  await inlineCloneImages(clone);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(docTitle)}</title>
  <style>${buildStandalonePureHexPrintCss(orientation)}</style>
</head>
<body>
  <div id="hamko-standalone-print-root">${clone.outerHTML}</div>
</body>
</html>`;
}

/**
 * Checks whether a CSS border string represents a visible, non-zero border.
 */
function hasVisibleCssBorder(borderVal: string | null | undefined): boolean {
  if (!borderVal) return false;
  const v = borderVal.trim().toLowerCase();
  if (!v || v === "none" || v === "0" || v === "0px" || v.startsWith("0px ") || v.includes(" none")) {
    return false;
  }
  return true;
}

/**
 * Inspects all tables inside the isolated PDF capture iframe and converts bordered data tables
 * into `html2canvas`-safe non-overlapping grid borders (since html2canvas does not implement
 * `border-collapse: collapse` or `<tr>` borders cleanly), reinforces summary card boxes and
 * signature lines, and guarantees generous vertical breathing room so descenders (`By`) and
 * bottom borders are never clipped.
 */
function normalizeTablesAndBoxesForHtml2Canvas(frameDoc: Document, targetNode: HTMLElement): void {
  const frameWin = frameDoc.defaultView;

  // 1. Ensure no wrapper/card/table container clips bottom borders or overflow
  targetNode.querySelectorAll<HTMLElement>("*").forEach((el) => {
    const cls = typeof el.className === "string" ? el.className : "";
    if (
      el.style.overflow === "hidden" ||
      el.style.overflow === "auto" ||
      el.style.overflowY === "auto" ||
      el.style.overflowY === "hidden" ||
      el.style.overflowX === "auto" ||
      cls.includes("overflow-hidden") ||
      cls.includes("overflow-auto") ||
      cls.includes("max-h-")
    ) {
      // Preserve barcode fixed-height strip clipping only
      if (!cls.includes("pi-barcode")) {
        el.style.setProperty("overflow", "visible", "important");
        el.style.setProperty("max-height", "none", "important");
      }
    }
  });

  // 2. Reinforce bordered boxes / metadata cards / summary cards / signature dividers
  targetNode.querySelectorAll<HTMLElement>("div").forEach((div) => {
    const inlineBorder = div.style.border || "";
    const inlineBorderTop = div.style.borderTop || "";
    const inlineBorderBottom = div.style.borderBottom || "";
    const text = (div.textContent || "").trim();

    // Darken overly faint gray borders (#e5e7eb / #d1d5db / #ccc) so they stay crisp in PDF
    if (inlineBorder && /(#e5e7eb|#d1d5db|#ccc|rgb\(229,\s*231,\s*235\)|rgba\(255,\s*255,\s*255)/i.test(inlineBorder)) {
      div.style.borderColor = "#64748b";
    }
    if (inlineBorderTop && /(#e5e7eb|#d1d5db|#94a3b8|#4b5563|#000|#0f172a)/i.test(inlineBorderTop)) {
      const styleType = inlineBorderTop.toLowerCase().includes("dotted")
        ? "dotted"
        : inlineBorderTop.toLowerCase().includes("dashed")
        ? "dashed"
        : "solid";
      div.style.borderTop = `1.5px ${styleType} #1e293b`;
      if (
        /prepared by|checked|verified|authorized|signature|collected by|signatory/i.test(text)
      ) {
        div.style.setProperty("padding-top", "6px", "important");
        div.style.setProperty("padding-bottom", "12px", "important");
        div.style.setProperty("line-height", "1.65", "important");
        div.style.setProperty("overflow", "visible", "important");
      }
    }
    if (inlineBorderBottom && /(#e5e7eb|#d1d5db)/i.test(inlineBorderBottom)) {
      div.style.borderBottomColor = "#64748b";
    }
  });

  // 3. Process every <table> cleanly by category (Summary Cards / Bordered Data Tables / Layout & Signatures)
  const tables = Array.from(targetNode.querySelectorAll("table"));
  for (const table of tables) {
    const cls = typeof table.className === "string" ? table.className : "";
    const isInsideManual = Boolean(table.closest("#manual-a4-root"));
    const isInsideCollection = Boolean(table.closest("#print-collection-receipt"));
    const isInsideHandover = Boolean(table.closest("#print-handover-slip"));
    const isInsideReport = Boolean(table.closest("#report-content"));

    // Direct rows of this table ONLY (never touch rows belonging to nested sub-tables)
    const directRows = Array.from(table.querySelectorAll("tr")).filter(
      (row) => row.closest("table") === table,
    );
    const directCells = directRows.flatMap((row) =>
      Array.from(row.children).filter(
        (child): child is HTMLTableCellElement =>
          child.tagName === "TH" || child.tagName === "TD",
      ),
    );

    const hasDirectThead = Boolean(
      Array.from(table.children).some((c) => c.tagName === "THEAD") ||
        directCells.some((c) => c.tagName === "TH"),
    );

    // Category A: Summary Stat Card Tables (border-collapse: separate with border-spacing)
    const inlineSpacing = table.style.borderSpacing || "";
    const isSummaryCardTable =
      cls.includes("summary-cards-block") ||
      (table.style.borderCollapse === "separate" &&
        inlineSpacing !== "" &&
        inlineSpacing !== "0px" &&
        inlineSpacing !== "0px 0px");

    if (isSummaryCardTable) {
      table.style.setProperty("border-collapse", "separate", "important");
      table.style.setProperty("width", "100%", "important");
      table.style.setProperty("overflow", "visible", "important");
      for (const cell of directCells) {
        cell.style.setProperty("border", "1.5px solid #1e293b", "important");
        cell.style.setProperty("padding", "8px 6px", "important");
        cell.style.setProperty("line-height", "1.5", "important");
        cell.style.setProperty("vertical-align", "middle", "important");
        cell.style.setProperty("overflow", "visible", "important");
      }
      continue;
    }

    // Category C-1: Explicit Header / Signature Layout Tables (must stay borderless, with crisp signature top-lines)
    const isBrandOrSignatureTable =
      cls.includes("brand-header-block") ||
      cls.includes("signature-section") ||
      (!hasDirectThead &&
        directCells.length > 0 &&
        directCells.every((c) => {
          const hasSideBorder =
            hasVisibleCssBorder(c.style.borderLeft) ||
            hasVisibleCssBorder(c.style.borderRight) ||
            hasVisibleCssBorder(c.style.borderBottom);
          return !hasSideBorder;
        }) &&
        !hasVisibleCssBorder(table.style.border) &&
        !directRows.some((r) => hasVisibleCssBorder(r.style.borderBottom)));

    if (isBrandOrSignatureTable) {
      for (const cell of directCells) {
        const text = (cell.textContent || "").trim();
        if (
          hasVisibleCssBorder(cell.style.borderTop) ||
          /prepared by|checked|verified|authorized|signature|collected by|signatory/i.test(text)
        ) {
          if (hasVisibleCssBorder(cell.style.borderTop)) {
            cell.style.setProperty("border-top", "1.5px solid #1e293b", "important");
          }
          cell.style.setProperty("padding-top", "6px", "important");
          cell.style.setProperty("padding-bottom", "14px", "important");
          cell.style.setProperty("line-height", "1.65", "important");
          cell.style.setProperty("font-size", "10.5px", "important");
          cell.style.setProperty("overflow", "visible", "important");
        }
      }
      continue;
    }

    // Manual callout/tip boxes (no thead, custom colored cell borders): preserve tinted box borders cleanly
    if (isInsideManual && !hasDirectThead) {
      table.style.setProperty("border-collapse", "separate", "important");
      table.style.setProperty("border-spacing", "0", "important");
      for (const cell of directCells) {
        if (!hasVisibleCssBorder(cell.style.border)) {
          cell.style.setProperty("border", "1px solid #64748b", "important");
        }
        cell.style.setProperty("line-height", "1.5", "important");
        cell.style.setProperty("overflow", "visible", "important");
      }
      continue;
    }

    // Category B: Bordered Data Tables (Invoices, Customer Ledger, Supplier Ledger, Collection Receipt, Handover, Reports, Manual data tables)
    const isKnownDataTable =
      cls.includes("pi-items-table") ||
      cls.includes("clean-ledger-table") ||
      cls.includes("ledger-table") ||
      cls.includes("supplier-ledger-table") ||
      isInsideCollection ||
      isInsideHandover ||
      isInsideReport ||
      hasDirectThead ||
      hasVisibleCssBorder(table.style.border) ||
      directRows.some((r) => hasVisibleCssBorder(r.style.borderBottom)) ||
      directCells.filter((c) => hasVisibleCssBorder(c.style.border)).length >= 2;

    if (!isKnownDataTable) {
      continue;
    }

    const isStrongDarkGrid =
      cls.includes("pi-items-table") ||
      cls.includes("clean-ledger-table") ||
      cls.includes("ledger-table") ||
      isInsideHandover;

    const gridColor = isStrongDarkGrid ? "#1e293b" : "#475569";
    const headerBorderColor = isStrongDarkGrid ? "#1e293b" : "#334155";

    // Use border-collapse: separate + border-spacing: 0 with table top/left & cell right/bottom borders
    // so html2canvas draws 100% of outer, inner, and bottom borders with zero collapsed-border loss!
    table.style.setProperty("border-collapse", "separate", "important");
    table.style.setProperty("border-spacing", "0", "important");
    table.style.setProperty("width", "100%", "important");
    table.style.setProperty("border-top", `1.25px solid ${headerBorderColor}`, "important");
    table.style.setProperty("border-left", `1.25px solid ${gridColor}`, "important");
    table.style.setProperty("border-right", "0", "important");
    table.style.setProperty("border-bottom", "0", "important");
    table.style.setProperty("overflow", "visible", "important");

    for (const row of directRows) {
      const rowCls = typeof row.className === "string" ? row.className : "";
      const isTotalRow = rowCls.includes("row-total");
      // Clear <tr> border since html2canvas ignores/misaligns <tr> borders; cells own all grid lines
      row.style.setProperty("border", "0", "important");

      const rowCells = Array.from(row.children).filter(
        (child): child is HTMLTableCellElement =>
          child.tagName === "TH" || child.tagName === "TD",
      );

      for (const cell of rowCells) {
        const isHeaderCell = cell.tagName === "TH";
        const cellBorderColor = isHeaderCell ? headerBorderColor : gridColor;

        cell.style.setProperty(
          "border-top",
          isTotalRow ? "2px solid #0f172a" : "0",
          "important",
        );
        cell.style.setProperty("border-left", "0", "important");
        cell.style.setProperty("border-right", `1.25px solid ${cellBorderColor}`, "important");
        cell.style.setProperty("border-bottom", `1.25px solid ${cellBorderColor}`, "important");
        cell.style.setProperty("overflow", "visible", "important");
        cell.style.setProperty("line-height", "1.48", "important");

        const cs = frameWin ? frameWin.getComputedStyle(cell) : null;
        const padTop = cs ? parseFloat(cs.paddingTop) || 0 : 0;
        const padBottom = cs ? parseFloat(cs.paddingBottom) || 0 : 0;
        if (padTop < 6) {
          cell.style.setProperty("padding-top", "6px", "important");
        }
        if (padBottom < 7) {
          cell.style.setProperty("padding-bottom", "7px", "important");
        }

        if (isHeaderCell) {
          const curBg = cell.style.backgroundColor || "";
          if (!curBg || curBg === "transparent" || curBg === "rgba(0, 0, 0, 0)") {
            cell.style.setProperty("background-color", "#f1f5f9", "important");
          }
          cell.style.setProperty("color", "#0f172a", "important");
          cell.style.setProperty("font-weight", "700", "important");
        }
      }
    }
  }
}

/**
 * Protects Bengali Taka currency symbols (`৳`, `(+৳)`, `(-৳)`, `(৳)`, `+৳`, `-৳`) inside text
 * nodes of the PDF capture DOM so `html2canvas` never clips or distorts `৳` into `৮` and never
 * splits currency badges across lines.
 */
function protectCurrencyGlyphsForHtml2Canvas(frameDoc: Document, targetNode: HTMLElement): void {
  const walker = frameDoc.createTreeWalker(targetNode, NodeFilter.SHOW_TEXT);
  const matchingTextNodes: Text[] = [];
  let current = walker.nextNode();
  while (current) {
    const parentTag = current.parentElement?.tagName?.toUpperCase() || "";
    if (
      parentTag !== "STYLE" &&
      parentTag !== "SCRIPT" &&
      parentTag !== "SVG" &&
      !current.parentElement?.classList.contains("pdf-taka-glyph") &&
      current.nodeValue &&
      current.nodeValue.includes("৳")
    ) {
      matchingTextNodes.push(current as Text);
    }
    current = walker.nextNode();
  }

  const tokenRegex = /(\([+-]?৳\)|[+-]?৳)/g;

  for (const textNode of matchingTextNodes) {
    const text = textNode.nodeValue || "";
    const parts = text.split(tokenRegex);
    if (parts.length <= 1) continue;

    const frag = frameDoc.createDocumentFragment();
    for (const part of parts) {
      if (!part) continue;
      if (part.includes("৳")) {
        const wrapper = frameDoc.createElement("span");
        wrapper.className = "pdf-nowrap-token";
        const idx = part.indexOf("৳");
        const before = part.slice(0, idx);
        const after = part.slice(idx + 1);
        if (before) wrapper.appendChild(frameDoc.createTextNode(before));
        const glyph = frameDoc.createElement("span");
        glyph.className = "pdf-taka-glyph";
        glyph.textContent = "৳";
        wrapper.appendChild(glyph);
        if (after) wrapper.appendChild(frameDoc.createTextNode(after));
        frag.appendChild(wrapper);
      } else {
        frag.appendChild(frameDoc.createTextNode(part));
      }
    }
    textNode.parentNode?.replaceChild(frag, textNode);
  }
}

/**
 * Injects PDF-capture-only fonts, non-clipping layout overrides, crisp table/box borders,
 * and Bengali Taka glyph styling into the isolated PDF iframe (zero impact on PC print or
 * Android PrintManager).
 */
function prepareDocumentForHtml2CanvasPdf(frameDoc: Document, targetNode: HTMLElement): void {
  // 1. Mirror any loaded web font links (Hind Siliguri, Anek Bangla, Inter, Yellowtail) into the isolated iframe
  if (typeof document !== "undefined" && frameDoc.head) {
    const fontLinks = Array.from(
      document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href*="fonts.googleapis.com"]'),
    );
    for (const link of fontLinks) {
      const clonedLink = frameDoc.createElement("link");
      clonedLink.rel = "stylesheet";
      clonedLink.href = link.href;
      frameDoc.head.appendChild(clonedLink);
    }
  }

  // 2. Inject PDF-capture-only override CSS
  const overrideStyle = frameDoc.createElement("style");
  overrideStyle.id = "hamko-pdf-capture-overrides";
  overrideStyle.textContent = `
    html, body {
      font-family: 'Hind Siliguri', 'Noto Sans Bengali', 'Anek Bangla', 'Inter', Roboto, Arial, Helvetica, sans-serif !important;
      background: #ffffff !important;
      color: #000000 !important;
      line-height: 1.5 !important;
      overflow: visible !important;
      height: auto !important;
      -webkit-font-smoothing: antialiased;
    }
    #hamko-standalone-print-root {
      padding: 4px 2px 32px 2px !important;
      overflow: visible !important;
      height: auto !important;
    }
    /* Remove redundant 10mm internal side padding on ledgers since jsPDF applies page margins */
    #print-ledger,
    #print-supplier-ledger,
    .ledger-pdf-container,
    .supplier-ledger-pdf-container {
      width: 100% !important;
      max-width: 100% !important;
      padding-left: 2px !important;
      padding-right: 2px !important;
      margin-left: 0 !important;
      margin-right: 0 !important;
      overflow: visible !important;
    }
    .pdf-container table,
    .pdf-container th,
    .pdf-container td,
    .ledger-pdf-container,
    .supplier-ledger-pdf-container {
      font-family: 'Hind Siliguri', 'Noto Sans Bengali', 'Anek Bangla', 'Inter', Roboto, Arial, Helvetica, sans-serif !important;
    }
    .pi-meta-grid {
      border: 1.25px solid #1e293b !important;
    }
    .pi-meta-block {
      border-right: 1.25px solid #1e293b !important;
    }
    .pi-meta-block:last-child {
      border-right: none !important;
    }
    .pi-sum-grand,
    .pi-sum-net {
      border: 1.5px solid #1e293b !important;
      padding: 5px 8px !important;
      line-height: 1.5 !important;
    }
    .pi-signatures,
    .pi-sig-block,
    .pi-sig-block p,
    .signature-section,
    .signature-section td {
      line-height: 1.65 !important;
      overflow: visible !important;
    }
    /* [FILE-04] Multi-page A4 print/PDF table headers & break-inside protection */
    thead {
      display: table-header-group !important;
    }
    tfoot {
      display: table-footer-group !important;
    }
    tr,
    .pi-header,
    .pi-meta-grid,
    .pi-summary,
    .pi-signatures,
    .signature-section,
    .ledger-header-block,
    .ledger-meta-card,
    .ledger-summary-strip,
    .ledger-signature-footer {
      break-inside: avoid !important;
      page-break-inside: avoid !important;
    }
    .print-invoice-root,
    #print-invoice,
    #print-ledger,
    #print-supplier-ledger {
      break-inside: auto !important;
      page-break-inside: auto !important;
    }
    .pi-sig-block p {
      padding-bottom: 4px !important;
    }
    .pdf-nowrap-token {
      white-space: nowrap !important;
      display: inline !important;
    }
    .pdf-taka-glyph {
      font-family: 'Noto Sans Bengali', 'Hind Siliguri', 'Anek Bangla', sans-serif !important;
      font-weight: inherit !important;
      line-height: 1.65 !important;
      display: inline !important;
      letter-spacing: 0 !important;
    }
    .digital-signature-font {
      font-family: 'Yellowtail', 'Dancing Script', 'Caveat', cursive !important;
      line-height: 1.3 !important;
      padding-bottom: 4px !important;
      overflow: visible !important;
    }
  `;
  if (frameDoc.head) {
    frameDoc.head.appendChild(overrideStyle);
  }

  // 3. Convert bordered data tables to non-overlapping crisp grids & guard signatures/boxes
  normalizeTablesAndBoxesForHtml2Canvas(frameDoc, targetNode);

  // 4. Protect Taka symbols & currency tokens against line breaks and glyph distortion
  protectCurrencyGlyphsForHtml2Canvas(frameDoc, targetNode);
}

/**
 * Renders a standalone pure-Hex HTML document to A4 PDF bytes inside a completely isolated
 * off-screen `<iframe>` so Tailwind v4 `oklch()` / `color-mix()` stylesheets from the main
 * window can NEVER cause `html2canvas` ("Attempting to parse an unsupported color function") crashes,
 * and applies PDF-capture-only table border, box border, and Bengali/Taka glyph hardening.
 */
async function renderHtmlToPdfBytes(
  standaloneHtml: string,
  orientation: "portrait" | "landscape" = "portrait",
): Promise<Uint8Array> {
  const stageWidthPx = orientation === "landscape" ? 1122 : 794;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.cssText = [
    "position: fixed",
    "left: -12000px",
    "top: 0",
    `width: ${stageWidthPx}px`,
    "height: 1400px",
    "border: 0",
    "background: #ffffff",
    "z-index: -9999",
    "pointer-events: none",
  ].join(";");
  document.body.appendChild(iframe);

  try {
    const frameDoc = iframe.contentDocument || iframe.contentWindow?.document;
    if (!frameDoc) {
      throw new Error("Could not initialize isolated PDF render frame");
    }

    frameDoc.open();
    frameDoc.write(standaloneHtml);
    frameDoc.close();

    const targetNode =
      frameDoc.getElementById("hamko-standalone-print-root") ||
      frameDoc.getElementById("manual-a4-root") ||
      frameDoc.body;

    // Apply PDF-capture-only crisp table borders, box borders, non-clipping wrappers & Bengali/Taka protection
    prepareDocumentForHtml2CanvasPdf(frameDoc, targetNode);

    if ((frameDoc as any).fonts?.ready) {
      await Promise.race([
        (frameDoc as any).fonts.ready.catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
    await waitForImagesLoaded(frameDoc.body, 2500);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );

    // Expand iframe height dynamically to encompass the entire document so bottom borders & signatures never clip
    const fullHeight = Math.max(
      1123,
      frameDoc.documentElement?.scrollHeight || 0,
      frameDoc.body?.scrollHeight || 0,
      targetNode.scrollHeight || 0,
    ) + 160;
    iframe.style.height = `${fullHeight}px`;

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    // Use high-DPI lossless PNG for crisp 1px borders, Taka glyphs, and text descenders
    // (cap scale at 2 for very tall multi-page manuals to prevent Android WebView canvas OOM)
    const renderScale = fullHeight > 5000 ? 2 : 2.5;

    const { default: html2pdf } = await import("html2pdf.js");
    const arrayBuf = (await html2pdf()
      .set({
        margin: [8, 8, 8, 8],
        filename: "document.pdf",
        image: { type: "png", quality: 1 },
        html2canvas: {
          scale: renderScale,
          useCORS: true,
          backgroundColor: "#ffffff",
          windowWidth: stageWidthPx,
          windowHeight: fullHeight,
          scrollX: 0,
          scrollY: 0,
        },
        jsPDF: { unit: "mm", format: "a4", orientation },
        pagebreak: {
          mode: ["avoid-all", "css", "legacy"],
          avoid: [
            "tr",
            ".pi-header",
            ".pi-meta-grid",
            ".pi-summary",
            ".pi-signatures",
            ".signature-section",
            ".ledger-header-block",
            ".ledger-meta-card",
            ".ledger-summary-strip",
            ".ledger-signature-footer",
          ],
        },
      } as any)
      .from(targetNode)
      .outputPdf("arraybuffer")) as ArrayBuffer;

    return new Uint8Array(arrayBuf);
  } finally {
    if (iframe.parentNode) {
      iframe.parentNode.removeChild(iframe);
    }
  }
}

/**
 * Clones a target DOM element into an isolated pure-Hex HTML document and renders A4 PDF bytes.
 */
async function renderElementToPdfBytes(
  sourceEl: HTMLElement,
  orientation: "portrait" | "landscape" = "portrait",
): Promise<Uint8Array> {
  const standaloneHtml = await buildStandalonePrintableHtml(sourceEl, { orientation });
  return renderHtmlToPdfBytes(standaloneHtml, orientation);
}

function triggerBrowserDownload(
  blob: Blob,
  filename: string,
  openInNewTabFallback = false,
  title?: string,
): void {
  if (typeof document === "undefined") return;
  const url = createTrackedObjectUrl(blob);

  if (openInNewTabFallback) {
    const opened = window.open(url, "_blank", "noopener,noreferrer");
    if (opened) {
      setTimeout(() => revokeTrackedObjectUrl(url), 120_000);
      return;
    }

    // Mobile browsers may block async `window.open` after PDF generation; provide a fresh-gesture Open/Share toast
    toast.success(`${title || filename} is ready`, {
      duration: 10_000,
      action: {
        label: "Open / Print",
        onClick: () => {
          if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
            const file = new File([blob], filename, { type: blob.type });
            const canShare =
              typeof navigator.canShare === "function" ? navigator.canShare({ files: [file] }) : false;
            if (canShare) {
              void navigator.share({ title: title || filename, files: [file] }).catch(() => {
                window.open(url, "_blank", "noopener,noreferrer");
              });
              return;
            }
          }
          window.open(url, "_blank", "noopener,noreferrer");
        },
      },
    });
  }

  const a = document.createElement("a");
  try {
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
  } finally {
    if (a.parentNode) {
      a.parentNode.removeChild(a);
    }
    setTimeout(() => revokeTrackedObjectUrl(url), openInNewTabFallback ? 120_000 : 10_000);
  }
}

/**
 * Launches Android's native PrintManager dialog for a pure-Hex standalone HTML document.
 */
export async function executeNativePrintHtml(
  html: string,
  title: string,
  orientation: "portrait" | "landscape" = "portrait",
): Promise<void> {
  // [AND-02 & AND-05] Strictly guard native print and gracefully fall back to PDF Share if plugin is unavailable
  if (!Capacitor.isNativePlatform()) {
    throw new Error("Native print is only available inside the mobile app.");
  }
  if (!isNativePrintAvailable()) {
    await executeNativeDownloadPdf(html, sanitizeFileName(title || "Hamko_ERP_Print", ".pdf"), orientation, title);
    return;
  }
  const baseUrl = typeof window !== "undefined" ? `${window.location.origin}/` : "https://localhost/";
  const res = await NativePrint.printHtml({
    html,
    jobName: title || "Hamko_ERP_Document",
    orientation,
    baseUrl,
  });
  if (!res?.started) {
    throw new Error("Android print dialog failed to start");
  }
}

/**
 * Generates an A4 PDF from standalone pure-Hex HTML and saves it directly to Android
 * `Downloads/HamkoERP/` via MediaStore.Downloads (plus cache copy for instant Open/Share).
 */
export async function executeNativeDownloadPdf(
  html: string,
  filename: string,
  orientation: "portrait" | "landscape" = "portrait",
  title?: string,
): Promise<SavedNativePdfResult> {
  const safeFilename = sanitizeFileName(filename, ".pdf");
  const pdfBytes = await renderHtmlToPdfBytes(html, orientation);
  const base64Data = uint8ArrayToBase64(pdfBytes);

  if (isNativePrintAvailable()) {
    return await NativePrint.savePdfToDownloads({
      filename: safeFilename,
      base64Data,
      mimeType: PDF_MIME,
    });
  }

  // Fallback for older native builds without NativePrintPlugin
  const cacheWrite = await Filesystem.writeFile({
    path: safeFilename,
    data: base64Data,
    directory: Directory.Cache,
    recursive: true,
  });

  let savedToDocs = false;
  try {
    await Filesystem.writeFile({
      path: `HamkoERP/${safeFilename}`,
      data: base64Data,
      directory: Directory.Documents,
      recursive: true,
    });
    savedToDocs = true;
  } catch {
    // Scoped storage fallback
  }

  try {
    await Share.share({
      title: title || safeFilename,
      text: safeFilename,
      files: [cacheWrite.uri],
      dialogTitle: `Save or Share ${safeFilename}`,
    });
  } catch (err) {
    if (!isUserShareCancelError(err)) {
      console.warn("[Export] Legacy share notice:", err);
    }
  }

  return {
    savedToDownloads: savedToDocs,
    contentUri: "",
    cacheFileUri: cacheWrite.uri,
    displayPath: savedToDocs ? `Documents/HamkoERP/${safeFilename}` : safeFilename,
    filename: safeFilename,
    sizeBytes: pdfBytes.length,
  };
}

/**
 * Opens a saved native PDF using Android's default PDF viewer, falling back to Share sheet if none exists.
 */
export async function openSavedNativePdf(
  saved: SavedNativePdfResult,
  title?: string,
): Promise<void> {
  if (isNativePrintAvailable()) {
    try {
      await NativePrint.openPdf({
        contentUri: saved.contentUri,
        cacheFileUri: saved.cacheFileUri,
        mimeType: PDF_MIME,
      });
      return;
    } catch (err: any) {
      const code = String(err?.code || "");
      if (code !== "NO_PDF_VIEWER") {
        console.warn("[Export] Native openPdf notice, trying Share:", err);
      }
    }
  }
  await shareSavedNativePdf(saved, title);
}

/**
 * Opens Android's native Share sheet for a saved PDF file.
 */
export async function shareSavedNativePdf(
  saved: SavedNativePdfResult,
  title?: string,
): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  const fileUri = saved.cacheFileUri || saved.contentUri;
  if (!fileUri) {
    toast.error("PDF file path is unavailable to share");
    return;
  }
  try {
    await Share.share({
      title: title || saved.filename,
      text: saved.filename,
      files: [fileUri],
      dialogTitle: `Share ${saved.filename}`,
    });
  } catch (err) {
    if (!isUserShareCancelError(err)) {
      try {
        await Share.share({
          title: title || saved.filename,
          text: saved.filename,
          url: fileUri,
          dialogTitle: `Share ${saved.filename}`,
        });
      } catch (fallbackErr) {
        if (!isUserShareCancelError(fallbackErr)) {
          toast.error("Unable to open Share sheet for this PDF");
        }
      }
    }
  }
}

/**
 * Unified cross-platform binary file exporter:
 * - On Capacitor Native (`Capacitor.isNativePlatform()`): for PDFs with NativePrint available, saves directly
 *   to `Downloads/HamkoERP/` via MediaStore.Downloads and notifies with Open/Share actions; for other binaries
 *   (Excel/JSON), writes via `@capacitor/filesystem` and opens native OS Share sheet via `@capacitor/share`.
 * - On Mobile Web Browsers: attempts Web Share API Level 2 (`navigator.share({ files })`) when supported,
 *   gracefully falling back to PDF viewer tab / Blob download + fresh-gesture toast action.
 * - On Desktop Browsers: triggers immediate `<a download>` file save.
 */
export async function saveOrShareBinaryFile(
  filename: string,
  bytes: Uint8Array,
  mimeType: string,
  options?: {
    title?: string;
    dialogTitle?: string;
    openInTabOnMobileFallback?: boolean;
  },
): Promise<void> {
  if (Capacitor.isNativePlatform() || isCapacitorNative()) {
    const base64Data = uint8ArrayToBase64(bytes);

    if (mimeType === PDF_MIME && isNativePrintAvailable()) {
      const saved = await NativePrint.savePdfToDownloads({
        filename: sanitizeFileName(filename, ".pdf"),
        base64Data,
        mimeType: PDF_MIME,
      });
      toast.success(`PDF saved: ${saved.displayPath}`, {
        duration: 8000,
        action: {
          label: "Open / Share",
          onClick: () => {
            void openSavedNativePdf(saved, options?.title || saved.filename);
          },
        },
      });
      return;
    }

    // 1. Write to Directory.Cache (always permitted on Android 10–16 & iOS without storage permission prompts)
    const cacheWrite = await Filesystem.writeFile({
      path: filename,
      data: base64Data,
      directory: Directory.Cache,
      recursive: true,
    });

    // 2. Best-effort copy to Directory.Documents so user also retains a local copy in Documents
    try {
      await Filesystem.writeFile({
        path: `HamkoERP/${filename}`,
        data: base64Data,
        directory: Directory.Documents,
        recursive: true,
      });
    } catch {
      // Scoped storage on certain Android versions may restrict public Documents; Cache URI handles Share cleanly
    }

    // 3. Launch native Share / Open sheet
    try {
      const canShareRes = await Share.canShare().catch(() => ({ value: true }));
      if (canShareRes.value) {
        try {
          await Share.share({
            title: options?.title || filename,
            text: filename,
            files: [cacheWrite.uri],
            dialogTitle: options?.dialogTitle || `Open or Share ${filename}`,
          });
        } catch (shareFileErr) {
          if (isUserShareCancelError(shareFileErr)) return;
          await Share.share({
            title: options?.title || filename,
            text: filename,
            url: cacheWrite.uri,
            dialogTitle: options?.dialogTitle || `Open or Share ${filename}`,
          });
        }
      } else {
        toast.success(`Saved ${filename} to device storage`);
      }
    } catch (shareErr) {
      if (!isUserShareCancelError(shareErr)) {
        console.warn("[Export] Native share fallback notice:", shareErr);
        toast.success(`File saved: ${filename}`);
      }
    }
    return;
  }

  // Standard Web / Mobile Browser path
  const safeArrayBuffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const blob = new Blob([safeArrayBuffer], { type: mimeType });

  if (isMobileEnvironment() && typeof navigator !== "undefined" && typeof navigator.share === "function") {
    try {
      const file = new File([blob], filename, { type: mimeType });
      const canShareFiles =
        typeof navigator.canShare === "function" ? navigator.canShare({ files: [file] }) : false;
      if (canShareFiles) {
        await navigator.share({
          title: options?.title || filename,
          files: [file],
        });
        return;
      }
    } catch (webShareErr) {
      if (isUserShareCancelError(webShareErr)) return;
      // NotAllowedError (gesture expired after async PDF render) or unsupported MIME — fall through to download/tab
    }
  }

  triggerBrowserDownload(
    blob,
    filename,
    Boolean(isMobileEnvironment() && options?.openInTabOnMobileFallback),
    options?.title,
  );
}

/**
 * Neutralizes spreadsheet formula injection (CSV/Excel DDE) across every string cell in a workbook.
 */
function neutralizeFormulaCell(val: string): string {
  if (/^[\s\t\r\n]*[=+\-@|]/.test(val)) {
    return `'${val}`;
  }
  return val;
}

function sanitizeWorkbookCells(wb: WorkBook): void {
  for (const sheetName of wb.SheetNames || []) {
    const ws = wb.Sheets?.[sheetName];
    if (!ws) continue;
    for (const key of Object.keys(ws)) {
      if (key.startsWith("!")) continue;
      const cell = ws[key];
      if (cell && cell.t === "s" && typeof cell.v === "string") {
        cell.v = neutralizeFormulaCell(cell.v);
        if (typeof cell.w === "string") {
          cell.w = neutralizeFormulaCell(cell.w);
        }
      }
    }
  }
}

/**
 * Exports a pre-built SheetJS `XLSX.WorkBook` across Desktop, Mobile Browsers, and Capacitor WebViews.
 */
export async function exportWorkbookToExcel(wb: WorkBook, filename: string): Promise<void> {
  try {
    const XLSX = await import("xlsx");
    sanitizeWorkbookCells(wb);
    const safeFilename = sanitizeFileName(filename, ".xlsx");
    const arrayBuf = XLSX.write(wb, { bookType: "xlsx", type: "array" }) as ArrayBuffer;
    const bytes = new Uint8Array(arrayBuf);
    await saveOrShareBinaryFile(safeFilename, bytes, XLSX_MIME, {
      title: safeFilename,
      dialogTitle: "Save or Share Excel Report",
    });
  } catch (err: any) {
    console.error("[Export] Excel export error:", err);
    toast.error(err?.message || "Failed to export Excel file");
  }
}

/**
 * Sanitizes row values against CSV/Excel formula injection, builds an `.xlsx` workbook,
 * and saves or shares it seamlessly on both Desktop and Mobile (Capacitor / mobile browsers).
 */
export async function exportToExcel(
  filename: string,
  data: Record<string, unknown>[],
  sheetName = "Sheet1",
): Promise<void> {
  const XLSX = await import("xlsx");
  const sanitizedData = (Array.isArray(data) ? data : []).map((row) => {
    const cleanRow: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(row || {})) {
      const safeKey = neutralizeFormulaCell(String(key));
      if (typeof val === "string") {
        cleanRow[safeKey] = neutralizeFormulaCell(sanitizeFormulaInput(val));
      } else {
        cleanRow[safeKey] = val;
      }
    }
    return cleanRow;
  });

  const ws = XLSX.utils.json_to_sheet(sanitizedData);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  await exportWorkbookToExcel(wb, filename);
}

/**
 * [FILE-02 & FILE-03 & AND-02] Exports rows to a UTF-8 BOM (`\uFEFF`) CSV file with strict
 * CSV formula-injection neutralization (`=`, `+`, `-`, `@`, tab, CR) so Bengali names open
 * cleanly in Microsoft Excel and Android WebView shares seamlessly via Capacitor Filesystem/Share.
 */
function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  let str = typeof value === "string" ? neutralizeFormulaCell(value) : String(value);
  if (typeof value === "string") {
    // Also neutralize leading tab/CR formula tricks
    if (/^[\t\r]/.test(str)) {
      str = `'${str}`;
    }
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export async function exportToCsv(
  filename: string,
  data: Record<string, unknown>[],
): Promise<void> {
  try {
    const rows = Array.isArray(data) ? data : [];
    const headerSet = new Set<string>();
    for (const row of rows) {
      if (row && typeof row === "object") {
        Object.keys(row).forEach((k) => headerSet.add(k));
      }
    }
    const headers = Array.from(headerSet);
    const lines: string[] = [];
    if (headers.length > 0) {
      lines.push(headers.map((h) => escapeCsvCell(h)).join(","));
      for (const row of rows) {
        lines.push(headers.map((h) => escapeCsvCell((row as Record<string, unknown>)?.[h])).join(","));
      }
    }
    // Prepend UTF-8 BOM (\uFEFF) so Microsoft Excel decodes Bengali UTF-8 text accurately
    const csvContent = `\uFEFF${lines.join("\r\n")}`;
    const safeFilename = sanitizeFileName(filename, ".csv");
    const bytes = new TextEncoder().encode(csvContent);
    await saveOrShareBinaryFile(safeFilename, bytes, CSV_MIME, {
      title: safeFilename,
      dialogTitle: "Save or Share CSV Report",
    });
  } catch (err: any) {
    console.error("[Export] CSV export error:", err);
    toast.error(err?.message || "Failed to export CSV file");
  }
}

/**
 * Exports a UTF-8 JSON backup file across Desktop, Mobile Browsers, and Capacitor WebViews.
 */
export async function exportJsonBackup(filename: string, jsonContent: string): Promise<void> {
  try {
    const safeFilename = sanitizeFileName(filename, ".json");
    const encoder = new TextEncoder();
    const bytes = encoder.encode(jsonContent);
    await saveOrShareBinaryFile(safeFilename, bytes, JSON_MIME, {
      title: safeFilename,
      dialogTitle: "Save or Share Backup JSON",
    });
  } catch (err: any) {
    console.error("[Export] JSON backup export error:", err);
    toast.error(err?.message || "Failed to export JSON backup");
  }
}

/**
 * Waits for every <img> inside `container` to finish loading and decoding before
 * invoking `html2canvas` PDF generation or `window.print()` (CRUD-11).
 */
async function waitForImagesLoaded(container: ParentNode, timeoutMs = 2500): Promise<void> {
  const images = Array.from(container.querySelectorAll("img"));
  if (images.length === 0) return;

  await Promise.all(
    images.map(
      (img) =>
        new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          const timer = setTimeout(finish, timeoutMs);

          const decodeAndFinish = () => {
            if (typeof img.decode === "function") {
              img.decode().catch(() => null).finally(() => {
                clearTimeout(timer);
                finish();
              });
            } else {
              clearTimeout(timer);
              finish();
            }
          };

          if (img.complete) {
            if (img.naturalWidth > 0) {
              decodeAndFinish();
              return;
            }
            if (img.getAttribute("src") === "/logo.png" && !img.dataset.fallbackApplied) {
              img.dataset.fallbackApplied = "1";
              img.addEventListener("load", decodeAndFinish, { once: true });
              img.addEventListener("error", () => { clearTimeout(timer); finish(); }, { once: true });
              img.src = "/Hamko.png";
              return;
            }
            clearTimeout(timer);
            finish();
            return;
          }

          img.addEventListener("load", decodeAndFinish, { once: true });
          img.addEventListener(
            "error",
            () => {
              if (img.getAttribute("src") === "/logo.png" && !img.dataset.fallbackApplied) {
                img.dataset.fallbackApplied = "1";
                img.addEventListener("load", decodeAndFinish, { once: true });
                img.addEventListener("error", () => { clearTimeout(timer); finish(); }, { once: true });
                img.src = "/Hamko.png";
                return;
              }
              clearTimeout(timer);
              finish();
            },
            { once: true },
          );
        }),
    ),
  );
}

/**
 * Generates an A4 PDF from `#elementId` and saves/shares it across Desktop, Mobile Browsers, and Capacitor.
 */
export async function exportToPdf(
  elementId: string,
  filename: string,
  orientation: "portrait" | "landscape" = "landscape",
): Promise<void> {
  if (typeof document === "undefined") return;
  const element = document.getElementById(elementId);
  if (!element) {
    toast.error("Printable content is not ready yet. Please try again.");
    return;
  }

  const safeFilename = sanitizeFileName(filename, ".pdf");
  const toastId = `pdf-export-${Date.now()}`;

  try {
    if (isMobileEnvironment()) {
      toast.loading("Generating PDF...", { id: toastId });
    }
    const pdfBytes = await renderElementToPdfBytes(element, orientation);
    toast.dismiss(toastId);

    await saveOrShareBinaryFile(safeFilename, pdfBytes, PDF_MIME, {
      title: safeFilename,
      dialogTitle: "Print or Share PDF",
      openInTabOnMobileFallback: true,
    });
  } catch (err: any) {
    toast.dismiss(toastId);
    console.error("[Export] PDF generation error:", err);
    toast.error(err?.message || "Failed to generate PDF");
  }
}

/**
 * Generates an A4 PDF directly from standalone pure-Hex HTML (used by UserManualPage on native Android).
 */
export async function exportHtmlToPdf(
  standaloneHtml: string,
  filename: string,
  orientation: "portrait" | "landscape" = "portrait",
  title?: string,
): Promise<void> {
  const safeFilename = sanitizeFileName(filename, ".pdf");
  const toastId = `html-pdf-export-${Date.now()}`;
  try {
    toast.loading("Generating A4 PDF (পিডিএফ তৈরি হচ্ছে)...", { id: toastId });
    const pdfBytes = await renderHtmlToPdfBytes(standaloneHtml, orientation);
    toast.dismiss(toastId);

    await saveOrShareBinaryFile(safeFilename, pdfBytes, PDF_MIME, {
      title: title || safeFilename,
      dialogTitle: "Save or Share PDF",
      openInTabOnMobileFallback: true,
    });
  } catch (err: any) {
    toast.dismiss(toastId);
    console.error("[Export] HTML PDF export error:", err);
    toast.error(err?.message || "Failed to generate PDF file");
  }
}

export interface CrossPlatformPrintOptions {
  /** Target DOM element ID to render into standalone HTML/PDF */
  elementId?: string;
  /** Optional pre-built standalone pure-Hex HTML document (e.g. UserManualPage on Android) */
  rawHtml?: string;
  /** Output PDF filename when downloading/sharing on Mobile / Capacitor */
  filename?: string;
  /** Optional class temporarily added to `document.body` during desktop `window.print()` */
  bodyPrintClass?: string;
  /** PDF/Print page orientation (defaults to `"portrait"`) */
  orientation?: "portrait" | "landscape";
  /** Optional title for the Print dialog & Action popup */
  title?: string;
}

/**
 * Opens a standalone printable HTML view in a new tab as a mobile web browser fallback
 * if PDF canvas generation is unavailable.
 */
function openPrintableHtmlView(targetEl: HTMLElement, docTitle: string): boolean {
  if (typeof window === "undefined") return false;
  const previewWin = window.open("", "_blank");
  if (!previewWin) return false;
  try {
    previewWin.opener = null;
  } catch {
    // ignore read-only opener in restricted browsers
  }

  const previewDoc = previewWin.document;
  previewDoc.open();
  previewDoc.write("<!DOCTYPE html><html><head><meta charset='utf-8' /><meta name='viewport' content='width=device-width, initial-scale=1.0' /></head><body></body></html>");
  previewDoc.close();

  const titleEl = previewDoc.createElement("title");
  titleEl.textContent = docTitle || "Document Print";
  previewDoc.head.appendChild(titleEl);

  const styleEl = previewDoc.createElement("style");
  styleEl.textContent = [
    "body { font-family: Arial, Helvetica, sans-serif; background: #fff; color: #000; margin: 16px; }",
    "table { width: 100%; border-collapse: collapse; }",
    "th, td { border: 1px solid #000; padding: 6px 8px; font-size: 11px; }",
    "th { background: #f2f2f2; font-weight: 700; }",
    ".toolbar { display: flex; gap: 8px; margin-bottom: 16px; padding-bottom: 12px; border-bottom: 1px solid #ddd; }",
    ".btn { padding: 8px 14px; border-radius: 6px; border: 1px solid #0ea5e9; background: #0ea5e9; color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; }",
    "@media print { .toolbar { display: none !important; } body { margin: 0; } }",
  ].join("\n");
  previewDoc.head.appendChild(styleEl);

  const toolbar = previewDoc.createElement("div");
  toolbar.className = "toolbar";
  const printBtn = previewDoc.createElement("button");
  printBtn.type = "button";
  printBtn.className = "btn";
  printBtn.textContent = "Print / Save PDF";
  printBtn.addEventListener("click", () => previewWin.print());
  toolbar.appendChild(printBtn);
  previewDoc.body.appendChild(toolbar);

  const clone = previewDoc.importNode(targetEl, true) as HTMLElement;
  clone.classList.remove("hidden", "print:block");
  clone.style.display = "block";
  clone.querySelectorAll(".no-print, button, script, iframe").forEach((n) => n.remove());
  previewDoc.body.appendChild(clone);

  return true;
}

function locatePrintableElement(elementId?: string): HTMLElement {
  const candidateIds = [
    elementId,
    "print-invoice",
    "print-collection-receipt",
    "print-ledger",
    "print-supplier-ledger",
    "print-handover-slip",
    "report-content",
  ].filter(Boolean) as string[];

  for (const id of candidateIds) {
    const found = document.getElementById(id);
    if (found) return found;
  }

  return (document.querySelector(".print-container") as HTMLElement | null) || document.body;
}

/**
 * Cross-platform Print handler:
 * - On Desktop Browsers (`!isMobileEnvironment()`): uses native `window.print()` unchanged
 *   with `bodyPrintClass` isolation & `afterprint` cleanup.
 * - On Capacitor Native Android (`isCapacitorNative()`): snapshots the printable document into
 *   pure-Hex standalone HTML and opens the lightweight Print Action Popup ("Print" via Android
 *   PrintManager or "Download PDF" via MediaStore.Downloads + Open/Share).
 * - On Mobile Web Browsers: generates an isolated pure-Hex A4 PDF and shares/opens cleanly.
 */
export async function printElementOrDocument(options: CrossPlatformPrintOptions = {}): Promise<void> {
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const {
    elementId,
    rawHtml,
    filename = `Hamko_ERP_Print_${getDhakaTodayDateKey()}`,
    bodyPrintClass,
    orientation = "portrait",
    title,
  } = options;

  // 1. Desktop browsers: keep existing native window.print() behavior 100% unchanged
  if (!isMobileEnvironment() && typeof window.print === "function") {
    const printTarget = elementId ? document.getElementById(elementId) : null;
    if (printTarget) {
      await waitForImagesLoaded(printTarget, 2000);
    }
    let cleanup: (() => void) | null = null;
    if (bodyPrintClass) {
      document.body.classList.add(bodyPrintClass);
      cleanup = () => {
        document.body.classList.remove(bodyPrintClass);
        window.removeEventListener("afterprint", cleanup!);
      };
      window.addEventListener("afterprint", cleanup, { once: true });
      setTimeout(cleanup, 3000);
    }
    try {
      window.print();
    } catch (printErr) {
      cleanup?.();
      throw printErr;
    }
    return;
  }

  const safeFilename = sanitizeFileName(filename, ".pdf");
  const resolvedTitle = title || safeFilename.replace(/\.pdf$/i, "");

  // 2. Capacitor Native Android/iOS: snapshot standalone HTML immediately & open Print Action Popup
  if (isCapacitorNative()) {
    try {
      const html = rawHtml
        ? rawHtml
        : await buildStandalonePrintableHtml(locatePrintableElement(elementId), {
            title: resolvedTitle,
            orientation,
          });

      if (activePrintActionPresenter) {
        await new Promise<void>((resolve) => {
          activePrintActionPresenter!({
            id: `print-req-${Date.now()}`,
            title: resolvedTitle,
            filename: safeFilename,
            orientation,
            html,
            resolve,
          });
        });
        return;
      }

      // Direct fallback if global PrintActionModal presenter is not mounted
      if (isNativePrintAvailable()) {
        await executeNativePrintHtml(html, resolvedTitle, orientation);
        return;
      }
      const saved = await executeNativeDownloadPdf(html, safeFilename, orientation, resolvedTitle);
      toast.success(`PDF ready: ${saved.displayPath}`);
      return;
    } catch (err: any) {
      console.error("[Print] Native print action preparation error:", err);
      toast.error(err?.message || "প্রিন্ট বা পিডিএফ প্রস্তুত করা যায়নি। অনুগ্রহ করে আবার চেষ্টা করুন।");
      return;
    }
  }

  // 3. Mobile Web Browser path (non-Capacitor): generate oklch-safe A4 PDF & share/download
  const targetEl = locatePrintableElement(elementId);
  const toastId = `mobile-print-${Date.now()}`;

  try {
    toast.loading("Preparing printable PDF...", { id: toastId });
    const pdfBytes = rawHtml
      ? await renderHtmlToPdfBytes(rawHtml, orientation)
      : await renderElementToPdfBytes(targetEl, orientation);
    toast.dismiss(toastId);

    await saveOrShareBinaryFile(safeFilename, pdfBytes, PDF_MIME, {
      title: resolvedTitle,
      dialogTitle: "Print or Share Document",
      openInTabOnMobileFallback: true,
    });
  } catch (err: any) {
    toast.dismiss(toastId);
    console.error("[Print] Mobile web print/PDF fallback error:", err);
    if (openPrintableHtmlView(targetEl, resolvedTitle)) {
      return;
    }
    if (typeof window.print === "function") {
      window.print();
    } else {
      toast.error(err?.message || "Unable to prepare printable document on this device");
    }
  }
}
