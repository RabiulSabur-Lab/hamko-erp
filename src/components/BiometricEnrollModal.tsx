import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { Fingerprint, ShieldCheck, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { Capacitor } from "@capacitor/core";
import { Button } from "@/components/ui/button";
import { pushBackButtonModalHandler } from "@/components/ui/dialog";
import { useAuth } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";

/**
 * One-tap "Enable Once" Fingerprint Enrollment Prompt shown after a successful password login
 * on a supported native Android device when biometric unlock is not yet enrolled.
 */
export function BiometricEnrollModal() {
  const {
    session,
    biometricStatus,
    shouldOfferBiometricEnroll,
    enableBiometricLogin,
    dismissBiometricEnroll,
  } = useAuth();
  const { lang } = useI18n();
  const isBn = lang === "bn";
  const [enrolling, setEnrolling] = useState(false);

  const open = Boolean(
    Capacitor.isNativePlatform() &&
      session &&
      shouldOfferBiometricEnroll &&
      biometricStatus.isNative &&
      biometricStatus.available &&
      !biometricStatus.enrolled,
  );

  useEffect(() => {
    if (!open) return;
    const unregisterBack = pushBackButtonModalHandler(() => {
      if (!enrolling) dismissBiometricEnroll();
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !enrolling) {
        dismissBiometricEnroll();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      unregisterBack();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, enrolling, dismissBiometricEnroll]);

  if (!open) return null;

  const handleEnable = async () => {
    if (enrolling) return;
    setEnrolling(true);
    try {
      const res = await enableBiometricLogin(lang);
      if (res.enrolled) {
        toast.success(
          isBn
            ? "ফিঙ্গারপ্রিন্ট লগইন সফলভাবে চালু হয়েছে!"
            : "Fingerprint Login enabled! Unlock instantly next time.",
        );
      } else if (!res.cancelled) {
        toast.error(
          res.message ||
            (isBn
              ? "ফিঙ্গারপ্রিন্ট সেটআপ সম্পন্ন করা যায়নি।"
              : "Could not enable Fingerprint Login right now."),
        );
      }
    } finally {
      setEnrolling(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[65] flex items-end sm:items-center justify-center p-3 sm:p-4 print:hidden animate-in fade-in duration-150">
      <div
        className="absolute inset-0 bg-black/55 backdrop-blur-xs"
        onClick={enrolling ? undefined : dismissBiometricEnroll}
      />

      <div
        role="dialog"
        aria-modal="true"
        className="relative z-[65] w-full max-w-sm rounded-2xl border bg-card p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl space-y-4 animate-in slide-in-from-bottom-4 sm:zoom-in-95 duration-150"
      >
        {!enrolling && (
          <button
            type="button"
            onClick={dismissBiometricEnroll}
            className="absolute right-3.5 top-3.5 rounded-full p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        )}

        <div className="flex flex-col items-center text-center pt-1 space-y-2.5">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-500/20 to-blue-600/20 text-primary ring-1 ring-inset ring-primary/30 shadow-inner">
            <Fingerprint className="h-8 w-8" />
          </div>

          <div className="space-y-1">
            <h3 className="text-base font-bold text-foreground">
              {isBn
                ? "ফিঙ্গারপ্রিন্ট লগইন চালু করবেন?"
                : "Enable Fingerprint Login?"}
            </h3>
            <p className="text-xs text-muted-foreground leading-relaxed px-2">
              {isBn
                ? "পরবর্তীবার আরও দ্রুত ও নিরাপদে অ্যাপ খোলার জন্য এক ট্যাপেই ফিঙ্গারপ্রিন্ট লগইন চালু করুন।"
                : "Enable Fingerprint Login for faster access next time with one touch."}
            </p>
          </div>

          <div className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/10 border border-emerald-500/25 px-3 py-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
            <span>
              {isBn
                ? "Android Keystore দ্বারা সুরক্ষিত — পাসওয়ার্ড কখনো সেভ হয় না"
                : "Secured by Android Keystore — passwords are never stored"}
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-2 pt-1">
          <Button
            type="button"
            onClick={() => void handleEnable()}
            disabled={enrolling}
            className="w-full h-11 text-sm font-semibold gap-2 shadow-sm"
          >
            {enrolling ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                {isBn ? "ফিঙ্গারপ্রিন্ট যাচাই হচ্ছে..." : "Verifying Fingerprint..."}
              </>
            ) : (
              <>
                <Fingerprint className="h-4 w-4" />
                {isBn ? "ফিঙ্গারপ্রিন্ট চালু করুন" : "Enable Fingerprint Login"}
              </>
            )}
          </Button>

          <Button
            type="button"
            variant="ghost"
            disabled={enrolling}
            onClick={dismissBiometricEnroll}
            className="w-full h-9 text-xs text-muted-foreground"
          >
            {isBn ? "এখন নয়" : "Not Now"}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default BiometricEnrollModal;
