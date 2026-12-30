import { type ReactNode, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./button";

// [AND-01] Global LIFO modal stack so Android hardware Back button closes the topmost modal cleanly
const backButtonModalStack: Array<() => void> = [];

export function pushBackButtonModalHandler(handler: () => void): () => void {
  backButtonModalStack.push(handler);
  return () => {
    const idx = backButtonModalStack.lastIndexOf(handler);
    if (idx >= 0) {
      backButtonModalStack.splice(idx, 1);
    }
  };
}

export function tryHandleTopBackButtonModal(): boolean {
  const top = backButtonModalStack[backButtonModalStack.length - 1];
  if (typeof top === "function") {
    top();
    return true;
  }
  return false;
}

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  children: ReactNode;
  className?: string;
  size?: "sm" | "md" | "lg" | "xl" | "2xl";
}

export function Dialog({ open, onClose, title, description, children, className, size = "md" }: DialogProps) {
  // [AND-03] Track visualViewport height so soft keyboard on Android/iOS never hides modal Save buttons
  const [viewportMaxHeight, setViewportMaxHeight] = useState<number | null>(null);

  useEffect(() => {
    if (!open) {
      setViewportMaxHeight(null);
      return;
    }
    const handler = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", handler);
    document.body.style.overflow = "hidden";
    const unregisterBack = pushBackButtonModalHandler(onClose);

    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    const syncViewportHeight = () => {
      if (!vv) return;
      // Only apply explicit pixel clamp when soft keyboard shrinks viewport noticeably
      const windowH = window.innerHeight || vv.height;
      if (vv.height < windowH - 80) {
        setViewportMaxHeight(Math.max(240, Math.floor(vv.height - 20)));
      } else {
        setViewportMaxHeight(null);
      }
    };
    if (vv) {
      syncViewportHeight();
      vv.addEventListener("resize", syncViewportHeight);
      vv.addEventListener("scroll", syncViewportHeight);
    }

    return () => {
      unregisterBack();
      window.removeEventListener("keydown", handler);
      document.body.style.overflow = "";
      if (vv) {
        vv.removeEventListener("resize", syncViewportHeight);
        vv.removeEventListener("scroll", syncViewportHeight);
      }
    };
  }, [open, onClose]);

  if (!open) return null;

  const sizeClass = {
    sm: "max-w-md",
    md: "max-w-lg",
    lg: "max-w-2xl",
    xl: "max-w-4xl",
    "2xl": "max-w-6xl",
  }[size];

  return createPortal(
    <div
      className={cn(
        "fixed inset-0 z-50 flex justify-center px-2.5 pt-[max(0.625rem,env(safe-area-inset-top))] pb-[max(0.625rem,env(safe-area-inset-bottom))] sm:p-4 print:hidden",
        viewportMaxHeight ? "items-start pt-2" : "items-center",
      )}
    >
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm animate-in fade-in print:hidden" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        data-apk-dialog=""
        style={viewportMaxHeight ? { maxHeight: `${viewportMaxHeight}px` } : undefined}
        className={cn(
          "relative z-50 w-full rounded-xl border bg-card p-3 sm:p-6 pb-[max(1rem,env(safe-area-inset-bottom))] shadow-lg max-h-[calc(100dvh-1.5rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] sm:max-h-[90vh] overflow-y-auto overflow-x-hidden overscroll-contain animate-in fade-in zoom-in-95 print:static print:p-0 print:border-none print:shadow-none print:max-h-none print:overflow-visible print:bg-transparent print:w-full",
          sizeClass,
          className,
        )}
      >
        <div className="flex items-start justify-between gap-2 mb-3 sm:mb-4 print:hidden">
          <div className="min-w-0 flex-1">
            {title && <h2 className="text-base sm:text-lg font-semibold leading-snug break-words">{title}</h2>}
            {description && <p className="text-sm text-muted-foreground mt-1">{description}</p>}
          </div>
          <Button variant="ghost" size="icon" onClick={onClose} className="shrink-0">
            <X className="h-4 w-4" />
          </Button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
