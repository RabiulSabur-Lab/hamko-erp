import { useState, useEffect, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import {
  Printer,
  FileDown,
  X,
  Loader2,
  CheckCircle2,
  ExternalLink,
  Share2,
  AlertCircle,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { pushBackButtonModalHandler } from "@/components/ui/dialog";
import { useI18n } from "@/lib/i18n";
import {
  isCapacitorNative,
  registerPrintActionPresenter,
  executeNativePrintHtml,
  executeNativeDownloadPdf,
  openSavedNativePdf,
  shareSavedNativePdf,
  type PrintActionRequest,
  type SavedNativePdfResult,
} from "@/utils/export";

type ModalBusyMode = null | "printing" | "downloading";

/**
 * Lightweight native-only Print Action Popup mounted once globally in App.tsx.
 * Triggered automatically whenever any existing Print button is tapped inside the Android app,
 * offering "Print" (native Android PrintManager) or "Download PDF" (Downloads/HamkoERP + Open/Share).
 * On PC / Web (`!isCapacitorNative()`), this component does nothing and renders null.
 */
export function PrintActionModal() {
  const { lang } = useI18n();
  const isBn = lang === "bn";
  const [request, setRequest] = useState<PrintActionRequest | null>(null);
  const [busy, setBusy] = useState<ModalBusyMode>(null);
  const [savedPdf, setSavedPdf] = useState<SavedNativePdfResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const activeReqRef = useRef<PrintActionRequest | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isCapacitorNative()) return;

    const unregister = registerPrintActionPresenter((nextReq) => {
      // Resolve any previously superseded request cleanly so callers never hang
      if (activeReqRef.current && activeReqRef.current.id !== nextReq.id) {
        activeReqRef.current.resolve();
      }
      activeReqRef.current = nextReq;
      setBusy(null);
      setSavedPdf(null);
      setErrorMsg(null);
      setRequest(nextReq);
    });

    return () => {
      unregister();
      if (activeReqRef.current) {
        activeReqRef.current.resolve();
        activeReqRef.current = null;
      }
    };
  }, []);

  const closePopup = useCallback(() => {
    if (busy) return;
    const current = activeReqRef.current;
    activeReqRef.current = null;
    setRequest(null);
    setSavedPdf(null);
    setErrorMsg(null);
    setBusy(null);
    if (current) {
      current.resolve();
    }
  }, [busy]);

  useEffect(() => {
    if (!request) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        closePopup();
      }
    };
    const unregisterBack = pushBackButtonModalHandler(() => {
      if (!busy) closePopup();
    });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      unregisterBack();
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, [request, busy, closePopup]);

  if (!request || !isCapacitorNative()) {
    return null;
  }

  const handlePrint = async () => {
    if (busy) return;
    setBusy("printing");
    setErrorMsg(null);
    try {
      await executeNativePrintHtml(request.html, request.title, request.orientation);
      if (!mountedRef.current) return;
      setBusy(null);
      // Close our action sheet cleanly once Android's native Print Dialog is launched
      const current = activeReqRef.current;
      activeReqRef.current = null;
      setRequest(null);
      setSavedPdf(null);
      if (current) {
        current.resolve();
      }
    } catch (err: any) {
      if (!mountedRef.current) return;
      const msg = err?.message || (isBn ? "Android প্রিন্ট ডায়ালগ খোলা যায়নি।" : "Unable to open Android print dialog.");
      setErrorMsg(msg);
      toast.error(msg);
      setBusy(null);
    }
  };

  const handleDownloadPdf = async () => {
    if (busy) return;
    setBusy("downloading");
    setErrorMsg(null);
    try {
      const result = await executeNativeDownloadPdf(
        request.html,
        request.filename,
        request.orientation,
        request.title,
      );
      if (!mountedRef.current) return;
      setSavedPdf(result);
      setBusy(null);
      toast.success(
        isBn
          ? `PDF সেভ হয়েছে: ${result.displayPath}`
          : `PDF saved: ${result.displayPath}`,
      );
    } catch (err: any) {
      if (!mountedRef.current) return;
      const msg = err?.message || (isBn ? "PDF তৈরি করা যায়নি। নিচে 'Print' অপশন থেকে Save as PDF ব্যবহার করুন।" : "Failed to generate PDF. Try 'Print' to use Android Save as PDF.");
      setErrorMsg(msg);
      toast.error(msg);
      setBusy(null);
    }
  };

  const handleOpenSaved = async () => {
    if (!savedPdf) return;
    await openSavedNativePdf(savedPdf, request.title);
  };

  const handleShareSaved = async () => {
    if (!savedPdf) return;
    await shareSavedNativePdf(savedPdf, request.title);
  };

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center p-3 sm:p-4 print:hidden animate-in fade-in duration-150">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/55 backdrop-blur-xs"
        onClick={busy ? undefined : closePopup}
      />

      {/* Compact Action Sheet / Dialog */}
      <div
        role="dialog"
        aria-modal="true"
        className="relative z-[70] w-full max-w-sm rounded-2xl border bg-card p-5 shadow-2xl space-y-4 animate-in slide-in-from-bottom-4 sm:zoom-in-95 duration-150"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-foreground truncate">
              {isBn ? "প্রিন্ট বা PDF অপশন" : "Print or Download PDF"}
            </h3>
            <p className="text-xs text-muted-foreground truncate mt-0.5">
              {request.title}
            </p>
          </div>
          {!busy && (
            <button
              type="button"
              onClick={closePopup}
              className="rounded-full p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors shrink-0"
              aria-label="Close"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Error Alert (Never silent) */}
        {errorMsg && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span className="leading-relaxed break-words">{errorMsg}</span>
          </div>
        )}

        {/* Saved PDF Confirmation Banner */}
        {savedPdf && (
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-800 dark:text-emerald-300 space-y-2.5">
            <div className="flex items-start gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
              <div className="min-w-0">
                <p className="font-semibold">
                  {isBn ? "PDF ডাউনলোড সম্পন্ন হয়েছে!" : "PDF Saved Successfully!"}
                </p>
                <p className="font-mono text-[11px] opacity-85 break-all mt-0.5">
                  {savedPdf.displayPath}
                </p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Button
                type="button"
                size="sm"
                onClick={() => void handleOpenSaved()}
                className="h-9 text-xs gap-1.5"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {isBn ? "PDF খুলুন" : "Open PDF"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleShareSaved()}
                className="h-9 text-xs gap-1.5 bg-background/70"
              >
                <Share2 className="h-3.5 w-3.5" />
                {isBn ? "শেয়ার করুন" : "Share"}
              </Button>
            </div>
          </div>
        )}

        {/* Primary 2 Options: Print & Download PDF */}
        <div className="grid grid-cols-1 gap-2.5">
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => void handlePrint()}
            className="flex items-center gap-3 w-full rounded-xl border border-border bg-background hover:bg-accent/50 active:scale-[0.99] p-3.5 text-left transition-all disabled:opacity-60"
          >
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              {busy === "printing" ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <Printer className="h-5 w-5" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-foreground">
                {busy === "printing"
                  ? isBn
                    ? "প্রিন্ট ডায়ালগ খোলা হচ্ছে..."
                    : "Opening Print Dialog..."
                  : isBn
                  ? "Print (প্রিন্ট করুন)"
                  : "Print"}
              </p>
              <p className="text-[11px] text-muted-foreground leading-snug mt-0.5">
                {isBn
                  ? "Android প্রিন্ট ডায়ালগ খুলুন বা সরাসরি Save as PDF করুন"
                  : "Open Android Print dialog or Save as PDF"}
              </p>
            </div>
          </button>

          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => void handleDownloadPdf()}
            className="flex items-center gap-3 w-full rounded-xl border border-border bg-background hover:bg-accent/50 active:scale-[0.99] p-3.5 text-left transition-all disabled:opacity-60"
          >
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
              {busy === "downloading" ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <FileDown className="h-5 w-5" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-foreground">
                {busy === "downloading"
                  ? isBn
                    ? "PDF তৈরি ও সেভ হচ্ছে..."
                    : "Generating & Saving PDF..."
                  : isBn
                  ? "Download PDF (পিডিএফ ডাউনলোড)"
                  : "Download PDF"}
              </p>
              <p className="text-[11px] text-muted-foreground leading-snug mt-0.5">
                {isBn
                  ? "Downloads/HamkoERP ফোল্ডারে সেভ করে খুলুন বা শেয়ার করুন"
                  : "Save to Downloads/HamkoERP, then Open or Share"}
              </p>
            </div>
          </button>
        </div>

        {/* Cancel / Done Button */}
        <Button
          type="button"
          variant="ghost"
          disabled={Boolean(busy)}
          onClick={closePopup}
          className="w-full h-9 text-xs text-muted-foreground"
        >
          {savedPdf
            ? isBn
              ? "বন্ধ করুন"
              : "Done"
            : isBn
            ? "বাতিল করুন"
            : "Cancel"}
        </Button>
      </div>
    </div>,
    document.body,
  );
}

export default PrintActionModal;
