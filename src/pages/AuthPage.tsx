import { useState, useEffect, useRef, useCallback } from "react";
import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { useAuth, SESSION_EXPIRED_NOTICE_KEY } from "@/lib/auth";
import { validatePasswordStrength } from "@/lib/utils";
import {
  parseLoginIdentifier,
  doesLoginInputMatchRemembered,
  formatPhoneToE164,
  isPhoneLoginIdentifier,
} from "@/lib/phone";
import {
  getRememberedAccount,
  didJustExplicitlySignOut,
  clearExplicitSignOut,
  type RememberedAccountHint,
} from "@/services/biometricAuthService";
import { useI18n } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";
import { useRouter } from "@/router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog } from "@/components/ui/dialog";
import {
  Moon,
  Sun,
  Globe,
  Loader2,
  ArrowLeft,
  Shield,
  Mail,
  Smartphone,
  Lock,
  Eye,
  EyeOff,
  CheckCircle2,
  RefreshCw,
  Phone,
  KeyRound,
  Fingerprint,
  UserX,
} from "lucide-react";
import { supabase, capacitorAuthStorage, SUPABASE_AUTH_STORAGE_KEY } from "@/lib/supabase";
import { toast } from "sonner";

const LOGIN_RATE_LIMIT_KEY = "hamko_login_rate_state";

interface LoginRateState {
  failures: number;
  lockedUntilMs: number;
}

function readLoginRateState(): LoginRateState {
  if (typeof window === "undefined") return { failures: 0, lockedUntilMs: 0 };
  try {
    const raw = sessionStorage.getItem(LOGIN_RATE_LIMIT_KEY);
    if (!raw) return { failures: 0, lockedUntilMs: 0 };
    const parsed = JSON.parse(raw);
    return {
      failures: Number(parsed?.failures) || 0,
      lockedUntilMs: Number(parsed?.lockedUntilMs) || 0,
    };
  } catch {
    return { failures: 0, lockedUntilMs: 0 };
  }
}

function writeLoginRateState(state: LoginRateState): void {
  if (typeof window === "undefined") return;
  try {
    sessionStorage.setItem(LOGIN_RATE_LIMIT_KEY, JSON.stringify(state));
  } catch {
    // ignore
  }
}

/**
 * [AUTH-10] Masks Supabase auth error strings that could reveal whether an email/account exists.
 */
function sanitizeLoginErrorMessage(rawError: string, lang: string): string {
  const lower = String(rawError || "").toLowerCase();
  if (
    lower.includes("offline") ||
    lower.includes("timed out") ||
    lower.includes("network") ||
    lower.includes("connection") ||
    lower.includes("rate limit") ||
    lower.includes("too many requests") ||
    lower.includes("inactive") ||
    lower.includes("disabled")
  ) {
    return rawError;
  }
  return lang === "bn"
    ? "ইমেইল/ফোন নম্বর অথবা পাসওয়ার্ড সঠিক নয়। অনুগ্রহ করে আবার চেষ্টা করুন।"
    : "Invalid email/phone or password. Please check your credentials and try again.";
}

const toBengaliNumerals = (num: number | string) =>
  num.toString().replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)]);

export function AuthPage() {
  const { signIn, signInWithBiometric, biometricStatus, forgetDeviceAndClear } = useAuth();
  const { t, lang, setLang } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const { path, navigate } = useRouter();

  const [rememberedAccount, setRememberedAccount] = useState<RememberedAccountHint | null>(() =>
    getRememberedAccount(),
  );
  const [identifier, setIdentifier] = useState(() => getRememberedAccount()?.identifier || "");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [biometricLoading, setBiometricLoading] = useState(false);
  const [biometricNotice, setBiometricNotice] = useState<string | null>(null);
  const identifierInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const biometricInFlightRef = useRef(false);
  const lastPromptSettledAtRef = useRef(0);
  const autoBiometricTriggeredRef = useRef(false);
  const autoPromptSuppressedRef = useRef(false);
  const wasBackgroundedAtRef = useRef(0);
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    try {
      const msg = sessionStorage.getItem(SESSION_EXPIRED_NOTICE_KEY);
      if (msg) {
        sessionStorage.removeItem(SESSION_EXPIRED_NOTICE_KEY);
        return msg;
      }
    } catch {
      // ignore
    }
    return null;
  });
  const [loginCooldownSec, setLoginCooldownSec] = useState<number>(() => {
    const st = readLoginRateState();
    const rem = Math.ceil((st.lockedUntilMs - Date.now()) / 1000);
    return rem > 0 ? rem : 0;
  });

  const canUseBiometricForCurrentInput = Boolean(
    biometricStatus.isNative &&
      biometricStatus.available &&
      biometricStatus.enrolled &&
      rememberedAccount?.biometricEnrolled &&
      doesLoginInputMatchRemembered(identifier, rememberedAccount),
  );
  const canUseBiometricRef = useRef(canUseBiometricForCurrentInput);
  canUseBiometricRef.current = canUseBiometricForCurrentInput;

  // Pre-warm DashboardPage bundle while on the biometric lock screen so post-fingerprint navigation is near-instant
  useEffect(() => {
    if (!canUseBiometricForCurrentInput) return;
    const id = setTimeout(() => {
      void import("@/pages/DashboardPage").catch(() => null);
    }, 100);
    return () => clearTimeout(id);
  }, [canUseBiometricForCurrentInput]);

  const handleBiometricSignIn = useCallback(
    async (isAutoPrompt = false) => {
      if (loading || biometricLoading || biometricInFlightRef.current || loginCooldownSec > 0) return;
      if (!canUseBiometricRef.current) return;
      biometricInFlightRef.current = true;
      setBiometricLoading(true);
      setBiometricNotice(null);
      try {
        const res = await signInWithBiometric(lang);
        if (res.cancelled) {
          // Clean immediate fallback to credentials on cancel without error noise or re-prompt loops
          if (!isAutoPrompt) {
            passwordInputRef.current?.focus();
          }
          return;
        }
        if (res.error) {
          // Suppress further auto-prompts on expired/revoked tokens to guarantee zero loops
          autoPromptSuppressedRef.current = true;
          setRememberedAccount(getRememberedAccount());
          setBiometricNotice(res.error);
          toast.error(res.error);
          setTimeout(() => passwordInputRef.current?.focus(), 60);
          return;
        }
        writeLoginRateState({ failures: 0, lockedUntilMs: 0 });
        setSessionExpiredNotice(null);
        setBiometricNotice(null);
        toast.success(lang === "bn" ? "ফিঙ্গারপ্রিন্ট লগইন সফল হয়েছে!" : "Signed in with Fingerprint!");
        navigate("/dashboard");
      } catch (err: any) {
        autoPromptSuppressedRef.current = true;
        setRememberedAccount(getRememberedAccount());
        const msg = err?.message || "Biometric login failed. Please sign in with your password.";
        setBiometricNotice(msg);
        if (!isAutoPrompt) {
          toast.error(msg);
        }
      } finally {
        lastPromptSettledAtRef.current = Date.now();
        biometricInFlightRef.current = false;
        setBiometricLoading(false);
      }
    },
    [loading, biometricLoading, loginCooldownSec, signInWithBiometric, lang, navigate],
  );
  const handleBiometricSignInRef = useRef(handleBiometricSignIn);
  handleBiometricSignInRef.current = handleBiometricSignIn;

  // 1. Auto-prompt native BiometricPrompt on cold launch once AuthPage mounts (no button tap needed; guarded against duplicates)
  useEffect(() => {
    if (autoBiometricTriggeredRef.current || autoPromptSuppressedRef.current) return;
    if (!canUseBiometricForCurrentInput) return;
    if (didJustExplicitlySignOut() || loginCooldownSec > 0) return;

    autoBiometricTriggeredRef.current = true;
    const timer = setTimeout(() => {
      void handleBiometricSignInRef.current(true);
    }, 180);
    return () => clearTimeout(timer);
  }, [canUseBiometricForCurrentInput, loginCooldownSec]);

  // 2. Auto-prompt native BiometricPrompt on Android app resume from background (strictly ignoring BiometricPrompt dismissal bounce)
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let isMounted = true;
    let stateHandle: { remove: () => Promise<void> } | null = null;

    CapacitorApp.addListener("appStateChange", (state) => {
      if (!isMounted) return;
      if (!state.isActive) {
        // Real transition to background: allow next foreground return to auto-prompt cleanly
        if (!biometricInFlightRef.current) {
          wasBackgroundedAtRef.current = Date.now();
          clearExplicitSignOut();
        }
        return;
      }

      // App returned to foreground: trigger ONLY if genuinely backgrounded & outside prompt-dismissal cooldown
      const backgroundedAt = wasBackgroundedAtRef.current;
      wasBackgroundedAtRef.current = 0;
      if (backgroundedAt <= 0) return;
      if (Date.now() - lastPromptSettledAtRef.current < 2200) return;
      if (biometricInFlightRef.current || autoPromptSuppressedRef.current) return;
      if (!canUseBiometricRef.current) return;

      setTimeout(() => {
        if (isMounted && canUseBiometricRef.current && !biometricInFlightRef.current) {
          void handleBiometricSignInRef.current(true);
        }
      }, 220);
    })
      .then((handle) => {
        if (!isMounted) {
          void handle.remove();
          return;
        }
        stateHandle = handle;
      })
      .catch(() => null);

    return () => {
      isMounted = false;
      if (stateHandle) {
        void stateHandle.remove();
      }
    };
  }, []);

  const handleForgetOrSwitchAccount = async () => {
    if (loading || biometricLoading) return;
    autoBiometricTriggeredRef.current = true;
    autoPromptSuppressedRef.current = true;
    await forgetDeviceAndClear();
    setRememberedAccount(null);
    setBiometricNotice(null);
    setIdentifier("");
    setPassword("");
    toast.info(
      lang === "bn"
        ? "ডিভাইস থেকে অ্যাকাউন্ট ও ফিঙ্গারপ্রিন্ট মুছে ফেলা হয়েছে।"
        : "Device forgotten and saved account cleared.",
    );
    setTimeout(() => identifierInputRef.current?.focus(), 50);
  };

  useEffect(() => {
    if (loginCooldownSec <= 0) return;
    const timer = setTimeout(() => {
      setLoginCooldownSec((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [loginCooldownSec]);

  // Restrict signup route - redirect to /signin with admin notice if accessed directly
  useEffect(() => {
    if (path === "/signup" || path.startsWith("/signup")) {
      toast.info(t("registrationNotice"));
      navigate("/login");
    }
  }, [path, navigate, t]);

  // Recovery Modal State
  const [recoveryModalOpen, setRecoveryModalOpen] = useState(false);
  const [recoveryTab, setRecoveryTab] = useState<"email" | "sms">("email");

  // Tab A: Email Reset State
  const [emailResetInput, setEmailResetInput] = useState("");
  const [emailSending, setEmailSending] = useState(false);
  const [emailSentSuccess, setEmailSentSuccess] = useState(false);

  // Tab B: SMS OTP Reset State
  const [smsPhoneInput, setSmsPhoneInput] = useState("");
  const [smsStep, setSmsStep] = useState<"phone" | "otp">("phone");
  const [smsSending, setSmsSending] = useState(false);
  const [otpCode, setOtpCode] = useState("");
  const [newSmsPassword, setNewSmsPassword] = useState("");
  const [showSmsPassword, setShowSmsPassword] = useState(false);
  const [smsVerifying, setSmsVerifying] = useState(false);
  const [countdown, setCountdown] = useState(0);

  // Countdown timer for SMS Resend OTP
  useEffect(() => {
    let timer: NodeJS.Timeout | undefined;
    if (countdown > 0) {
      timer = setTimeout(() => setCountdown((prev) => prev - 1), 1000);
    }
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [countdown]);

  const [showPassword, setShowPassword] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    if (loginCooldownSec > 0) {
      toast.warning(
        lang === "bn"
          ? `অতিরিক্ত ভুল প্রচেষ্টা। অনুগ্রহ করে ${loginCooldownSec} সেকেন্ড অপেক্ষা করুন।`
          : `Too many failed attempts. Please wait ${loginCooldownSec}s before trying again.`,
      );
      return;
    }
    const cleanIdentifier = identifier.trim();
    const cleanPass = password.trim();
    if (!cleanIdentifier || !cleanPass) {
      toast.error(
        lang === "bn"
          ? "অনুগ্রহ করে ইমেইল/ফোন নম্বর ও পাসওয়ার্ড প্রদান করুন"
          : "Please enter your email or phone number and password",
      );
      return;
    }
    const parsedId = parseLoginIdentifier(cleanIdentifier);
    if (parsedId.type === "invalid") {
      toast.error(
        lang === "bn"
          ? "অনুগ্রহ করে সঠিক ইমেইল অথবা মোবাইল নম্বর প্রদান করুন।"
          : "Please enter a valid email address or mobile phone number.",
      );
      return;
    }
    setLoading(true);
    try {
      const { error, retryAfterSeconds } = await signIn(cleanIdentifier, cleanPass);
      if (error) {
        // [AUTH-10] Rate-limit repeated failed logins and avoid leaking account existence
        const prevRate = readLoginRateState();
        const nextFailures = prevRate.failures + 1;
        let lockSeconds = 0;
        if (retryAfterSeconds && retryAfterSeconds > 0) {
          lockSeconds = retryAfterSeconds;
        } else if (nextFailures >= 8) {
          lockSeconds = 60;
        } else if (nextFailures >= 5) {
          lockSeconds = 30;
        }
        writeLoginRateState({
          failures: nextFailures,
          lockedUntilMs: lockSeconds > 0 ? Date.now() + lockSeconds * 1000 : 0,
        });
        if (lockSeconds > 0) {
          setLoginCooldownSec(lockSeconds);
          toast.error(
            lang === "bn"
              ? `একাধিক ভুল লগইন প্রচেষ্টা। নিরাপত্তার জন্য ${lockSeconds} সেকেন্ড অপেক্ষা করুন।`
              : `Too many failed sign-in attempts. Please wait ${lockSeconds} seconds before retrying.`,
          );
        } else {
          toast.error(sanitizeLoginErrorMessage(error, lang));
        }
      } else {
        writeLoginRateState({ failures: 0, lockedUntilMs: 0 });
        setSessionExpiredNotice(null);
        toast.success(lang === "bn" ? "লগইন সফল হয়েছে!" : "Signed in successfully!");
        navigate("/dashboard");
      }
    } catch (err: any) {
      toast.error(err?.message || (lang === "bn" ? "লগইন করতে সমস্যা হয়েছে" : "Failed to sign in. Please check your connection."));
    } finally {
      setLoading(false);
    }
  }


  // Handle Tab A: Email Reset ([AUTH-10] generic anti-enumeration response)
  const handleEmailReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (emailSending) return;
    const targetEmail = emailResetInput.trim().toLowerCase();
    if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
      toast.error("Please enter a valid email address.");
      return;
    }

    setEmailSending(true);
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(targetEmail, {
        redirectTo: `${window.location.origin}/#/reset-password`,
      });

      if (error) {
        const lower = String(error.message || "").toLowerCase();
        if (lower.includes("rate limit") || lower.includes("too many") || lower.includes("after")) {
          toast.warning("Too many reset requests. Please wait a minute before trying again.");
          return;
        }
        // Anti-enumeration: do not reveal whether the email exists in the system
      }

      setEmailSentSuccess(true);
      toast.success("If an account exists for this email address, a secure reset link has been sent.");
    } catch (err: any) {
      console.error("Email reset dispatch error:", err);
      toast.error("Unable to process password reset right now. Please check your connection.");
    } finally {
      setEmailSending(false);
    }
  };

  // Format phone to E.164 standard (e.g. +88017XXXXXXXX)
  const formatPhone = (raw: string) => formatPhoneToE164(raw);

  // Handle Tab B: Send SMS OTP (SEC-05: strict server verification, never advance on error)
  const handleSendSmsOtp = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (smsSending) return;
    const rawPhone = smsPhoneInput.trim();
    if (!rawPhone || rawPhone.replace(/\D/g, "").length < 10) {
      toast.error("Please enter a valid mobile phone number.");
      return;
    }

    const formattedPhone = formatPhone(rawPhone);
    setSmsSending(true);

    try {
      const { error } = await supabase.auth.signInWithOtp({
        phone: formattedPhone,
        options: { shouldCreateUser: false },
      });

      if (error) {
        console.error("Supabase phone OTP dispatch failed:", error);
        const lower = String(error.message || "").toLowerCase();
        if (lower.includes("rate limit") || lower.includes("too many") || lower.includes("after")) {
          toast.warning("Too many OTP requests. Please wait before trying again.");
          return;
        }
        // [AUTH-10] Avoid leaking whether a specific phone number is registered
        toast.error(
          "Unable to dispatch SMS OTP right now. Please double-check your number or use Email Password Reset.",
        );
        return;
      }

      setSmsStep("otp");
      setCountdown(60);
      toast.success(`6-digit OTP code dispatched to ${formattedPhone}`);
    } catch (err: any) {
      console.error("SMS OTP dispatch error:", err);
      toast.error(err?.message || "Failed to send SMS OTP. Please check your connection or use Email Reset.");
    } finally {
      setSmsSending(false);
    }
  };

  // Handle Tab B: Verify OTP & Update Password (SEC-05: zero bypass, zero plaintext localStorage writes)
  const handleVerifySmsOtpAndReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (smsVerifying) return;
    const token = otpCode.trim();
    const formattedPhone = formatPhone(smsPhoneInput.trim());

    if (!token || !/^\d{6}$/.test(token)) {
      toast.error("Please enter the valid 6-digit OTP code.");
      return;
    }

    const smsPwCheck = validatePasswordStrength(newSmsPassword);
    if (!smsPwCheck.valid) {
      toast.error(smsPwCheck.error || "New password must be at least 8 characters with a letter and a number.");
      return;
    }

    setSmsVerifying(true);
    try {
      // 1. Strictly verify OTP token via Supabase Auth — require verified session
      let verifyResult = await supabase.auth.verifyOtp({
        phone: formattedPhone,
        token,
        type: "sms",
      });

      if (verifyResult.error || !verifyResult.data?.session) {
        // Retry once with recovery channel if phone OTP was dispatched under recovery flow
        verifyResult = await supabase.auth.verifyOtp({
          phone: formattedPhone,
          token,
          type: "recovery",
        });
      }

      if (verifyResult.error || !verifyResult.data?.session) {
        const errMsg =
          verifyResult.error?.message || "Invalid or expired 6-digit OTP code. Password was not changed.";
        toast.error(errMsg);
        return;
      }

      // 2. Strictly execute password update in Supabase Auth and verify zero errors
      const { error: updateErr } = await supabase.auth.updateUser({
        password: newSmsPassword,
      });

      if (updateErr) {
        toast.error(updateErr.message || "Failed to update password in Supabase Auth.");
        return;
      }

      // 3. [AUTH-03] Force global sign-out & clean storage so user signs in fresh with new password
      try {
        await supabase.auth.signOut({ scope: "global" });
      } catch {
        await supabase.auth.signOut({ scope: "local" }).catch(() => {});
      }
      await Promise.resolve(capacitorAuthStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY)).catch(() => {});

      toast.success("Password reset successful! Please sign in with your new password.");

      setRecoveryModalOpen(false);
      setSmsStep("phone");
      setOtpCode("");
      setNewSmsPassword("");
    } catch (err: any) {
      console.error("SMS recovery error:", err);
      toast.error(err?.message || "Failed to verify OTP and reset password.");
    } finally {
      setSmsVerifying(false);
    }
  };

  const handleOpenRecovery = () => {
    const trimmed = identifier.trim();
    if (isPhoneLoginIdentifier(trimmed)) {
      setSmsPhoneInput(trimmed);
      setEmailResetInput(rememberedAccount?.email || "");
      setRecoveryTab("sms");
    } else {
      setEmailResetInput(trimmed.includes("@") ? trimmed : rememberedAccount?.email || "");
      setSmsPhoneInput(rememberedAccount?.phone || "");
      setRecoveryTab("email");
    }
    setEmailSentSuccess(false);
    setSmsStep("phone");
    setOtpCode("");
    setNewSmsPassword("");
    setRecoveryModalOpen(true);
  };

  return (
    <div className="min-h-screen flex flex-col md:flex-row">
      {/* Left brand panel — hidden on mobile, visible from md breakpoint */}
      <div className="hidden md:flex relative flex-1 bg-gradient-to-br from-sky-600 via-sky-700 to-blue-800 p-8 lg:p-12 flex-col justify-between text-white overflow-hidden">
        <div
          className="absolute inset-0 opacity-10"
          style={{
            backgroundImage: "radial-gradient(circle at 20% 50%, white 1px, transparent 1px)",
            backgroundSize: "24px 24px",
          }}
        />
        <div className="relative">
          <div className="flex items-center gap-3.5 mb-8">
            <div className="bg-white/90 backdrop-blur p-2 rounded-xl shadow-sm inline-flex items-center justify-center shrink-0">
              <img src="/Hamko.png" alt="Hamko" className="h-8 sm:h-9 w-auto object-contain" />
            </div>
            <div>
              <p className="text-white font-semibold text-xl leading-tight">Hamko ERP</p>
              <p className="text-blue-100 text-xs mt-0.5">
                {lang === "bn" ? "হামকো কুকওয়্যার ডিস্ট্রিবিউশন ইআরপি" : "Hamko Cookware Distribution ERP"}
              </p>
            </div>
          </div>
        </div>

        <div className="relative max-w-md">
          <h2 className="text-3xl lg:text-4xl font-bold leading-tight mb-4">
            {t("welcomeTo")} Hamko ERP
          </h2>
          <p className="text-white/80 text-sm lg:text-base leading-relaxed">
            {lang === "bn"
              ? "আধুনিক কুকওয়্যার ব্যবসার জন্য সম্পূর্ণ সেলস, ডিস্ট্রিবিউশন এবং ইনভেন্টরি ম্যানেজমেন্ট। কাস্টমার, অর্ডার, স্টক, কালেকশন এবং সেলস টিম পরিচালনা করুন — এক জায়গায়।"
              : "Complete sales, distribution, and inventory management for modern cookware businesses. Manage customers, orders, stock, collections, and your sales team — all in one place."}
          </p>
          <div className="mt-8 grid grid-cols-2 gap-3 text-sm">
            {(lang === "bn"
              ? ["ড্যাশবোর্ড ও রিপোর্ট", "সিআরএম ও অর্ডার", "ইনভেন্টরি ও স্টক", "অ্যাকাউন্টস ও ফাইন্যান্স"]
              : ["Dashboard & Reports", "CRM & Orders", "Inventory & Stock", "Accounts & Finance"]
            ).map((f) => (
              <div key={f} className="flex items-center gap-2 rounded-lg bg-white/10 px-3 py-2 backdrop-blur">
                <div className="h-1.5 w-1.5 rounded-full bg-white" />
                {f}
              </div>
            ))}
          </div>
        </div>

        <div className="relative text-xs text-white/60 mt-8">
          {lang === "bn"
            ? `© ${toBengaliNumerals(new Date().getFullYear())} হামকো ইআরপি। সর্বস্বত্ব সংরক্ষিত।`
            : `© ${new Date().getFullYear()} Hamko ERP. All rights reserved.`}
        </div>
      </div>

      {/* Right form panel — crisp Nagad/bKash-grade mobile-first lock/login card, half-width on md+ */}
      <div
        data-apk-auth-panel=""
        className="flex-1 flex items-center justify-center p-4 sm:p-6 lg:p-12 bg-gradient-to-b from-sky-50/70 via-background to-background dark:from-slate-950 dark:via-background dark:to-background md:bg-none min-h-screen md:min-h-0"
      >
        <div className="w-full max-w-sm">
          <div data-apk-auth-topbar="" className="flex justify-between gap-2 mb-4">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-apk-auth-home=""
              onClick={() => navigate(Capacitor.isNativePlatform() || biometricStatus.locked ? "/landing" : "/")}
              className="gap-1.5 h-8 px-2"
            >
              <ArrowLeft className="h-4 w-4" /> {lang === "bn" ? "হোম" : "Home"}
            </Button>
            <div className="flex gap-1.5">
              <Button type="button" variant="ghost" size="icon" className="h-8 w-8" onClick={() => setLang(lang === "en" ? "bn" : "en")}>
                <Globe className="h-4 w-4" />
              </Button>
              <Button type="button" variant="ghost" size="icon" className="h-8 w-8" onClick={toggleTheme}>
                {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              </Button>
            </div>
          </div>

          <div className="rounded-2xl border border-border/70 bg-card/95 p-5 shadow-lg backdrop-blur-sm md:rounded-none md:border-0 md:bg-transparent md:p-0 md:shadow-none">
            {/* Compact mobile-only brand emblem */}
            <div className="md:hidden mb-4 flex flex-col items-center text-center">
              <div className="inline-flex items-center justify-center bg-white p-2 rounded-xl shadow-xs mb-2 border border-border/40">
                <img src="/Hamko.png" alt="Hamko" className="h-10 w-auto object-contain" />
              </div>
              <h1 className="text-base font-bold text-foreground leading-tight">Hamko ERP</h1>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                {lang === "bn" ? "হামকো কুকওয়্যার ডিস্ট্রিবিউশন ইআরপি" : "Hamko Cookware Distribution ERP"}
              </p>
            </div>

            {!rememberedAccount && (
              <div className="mb-5">
                <h2 className="text-2xl font-bold">{t("welcome")}</h2>
                <p className="text-sm text-muted-foreground mt-1">
                  {t("signInSubtitle")}
                </p>
              </div>
            )}

            {(sessionExpiredNotice || biometricNotice) && (
              <div
                role="alert"
                className="mb-4 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200"
              >
                <p className="font-semibold">
                  {biometricNotice
                    ? lang === "bn"
                      ? "পাসওয়ার্ড দিয়ে লগইন করুন"
                      : "Sign In With Password"
                    : lang === "bn"
                    ? "সেশনের মেয়াদ শেষ হয়েছে"
                    : "Session Expired"}
                </p>
                <p className="mt-0.5 opacity-90">{biometricNotice || sessionExpiredNotice}</p>
              </div>
            )}

            {loginCooldownSec > 0 && (
              <div
                role="alert"
                className="mb-4 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200"
              >
                {lang === "bn"
                  ? `নিরাপত্তার জন্য লগইন সাময়িকভাবে বিরতিতে আছে (${loginCooldownSec} সেকেন্ড বাকি)।`
                  : `Sign-in temporarily paused for security (${loginCooldownSec}s remaining).`}
              </div>
            )}

            {/* Nagad/bKash-style Remembered Account Badge (non-sensitive hint only; never stores passwords) */}
            {rememberedAccount && (
              <div className="mb-4 rounded-xl border border-primary/25 bg-gradient-to-br from-sky-500/8 via-primary/5 to-transparent p-3 shadow-2xs">
                <div className="flex items-center gap-3">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-sky-500 to-blue-600 text-sm font-bold text-white shadow-sm ring-2 ring-background">
                    {rememberedAccount.avatarInitials}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <p className="text-sm font-bold text-foreground truncate">
                        {rememberedAccount.displayName}
                      </p>
                      {rememberedAccount.roleName && (
                        <span className="shrink-0 rounded-full bg-primary/12 px-2 py-0.5 text-[10px] font-semibold text-primary">
                          {rememberedAccount.roleName}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground truncate font-mono mt-0.5">
                      {rememberedAccount.identifier}
                    </p>
                  </div>
                </div>
                <div className="mt-2.5 pt-2 border-t border-border/50 flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">
                    {canUseBiometricForCurrentInput
                      ? lang === "bn"
                        ? "ফিঙ্গারপ্রিন্ট সক্রিয় আছে"
                        : "Fingerprint Unlock Ready"
                      : lang === "bn"
                      ? "সংরক্ষিত অ্যাকাউন্ট"
                      : "Remembered Account"}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleForgetOrSwitchAccount()}
                    className="inline-flex items-center gap-1 font-medium text-muted-foreground hover:text-destructive transition-colors cursor-pointer"
                  >
                    <UserX className="h-3.5 w-3.5" />
                    <span>{lang === "bn" ? "ডিভাইস ভুলুন / পরিবর্তন" : "Forget Device / Switch"}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Nagad/bKash-grade Prominent Fingerprint Hero Trigger (native Android when enrolled) */}
            {canUseBiometricForCurrentInput && (
              <div className="mb-4 flex flex-col items-center text-center">
                <button
                  type="button"
                  onClick={() => void handleBiometricSignIn(false)}
                  disabled={loading || biometricLoading || loginCooldownSec > 0}
                  aria-label={lang === "bn" ? "ফিঙ্গারপ্রিন্ট দিয়ে আনলক করুন" : "Unlock with Fingerprint"}
                  className="group relative flex h-16 w-16 items-center justify-center rounded-full border-2 border-primary/50 bg-gradient-to-br from-sky-500/15 via-primary/15 to-blue-600/20 text-primary shadow-md hover:border-primary hover:shadow-lg active:scale-95 transition-all disabled:opacity-60 cursor-pointer"
                >
                  {!biometricLoading && (
                    <span
                      aria-hidden="true"
                      className="absolute inset-0 rounded-full border-2 border-primary/30 animate-ping [animation-duration:2.6s]"
                    />
                  )}
                  {biometricLoading ? (
                    <Loader2 className="h-7 w-7 animate-spin" />
                  ) : (
                    <Fingerprint className="h-8 w-8 transition-transform group-hover:scale-105" />
                  )}
                </button>
                <p className="mt-2 text-xs font-semibold text-foreground">
                  {biometricLoading
                    ? lang === "bn"
                      ? "ফিঙ্গারপ্রিন্ট যাচাই হচ্ছে..."
                      : "Verifying Fingerprint..."
                    : lang === "bn"
                    ? "ফিঙ্গারপ্রিন্ট দিয়ে আনলক করুন"
                    : "Tap to Unlock with Fingerprint"}
                </p>
                <div className="mt-3 flex w-full items-center gap-2.5 text-[11px] text-muted-foreground">
                  <div className="h-px flex-1 bg-border/80" />
                  <span>{lang === "bn" ? "অথবা পাসওয়ার্ড দিন" : "or sign in with password"}</span>
                  <div className="h-px flex-1 bg-border/80" />
                </div>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-3.5">
              <div className="space-y-1.5">
                <Label htmlFor="login-identifier">{t("emailOrPhone")}</Label>
                <Input
                  ref={identifierInputRef}
                  id="login-identifier"
                  type="text"
                  inputMode="text"
                  placeholder={t("emailOrPhonePlaceholder")}
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="password">{t("password")}</Label>
                  <button
                    type="button"
                    onClick={handleOpenRecovery}
                    className="text-xs text-primary hover:underline font-medium cursor-pointer transition-colors"
                  >
                    {t("forgotPassword")}
                  </button>
                </div>
                <div className="relative">
                  <Input
                    ref={passwordInputRef}
                    id="password"
                    type={showPassword ? "text" : "password"}
                    placeholder="••••••••"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                    autoFocus={Boolean(rememberedAccount && !canUseBiometricForCurrentInput)}
                    className="pr-10"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    tabIndex={-1}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              {/* Primary LOGIN + Sleek Side Fingerprint Button */}
              <div className="flex items-center gap-2.5 pt-0.5">
                <Button
                  type="submit"
                  className="flex-1 h-11 font-semibold shadow-xs"
                  disabled={loading || biometricLoading || loginCooldownSec > 0}
                >
                  {loading && <Loader2 className="h-4 w-4 animate-spin" />}
                  {loginCooldownSec > 0
                    ? lang === "bn"
                      ? `অপেক্ষা করুন (${loginCooldownSec}s)`
                      : `Please wait (${loginCooldownSec}s)`
                    : t("signIn")}
                </Button>

                {canUseBiometricForCurrentInput && (
                  <button
                    type="button"
                    onClick={() => void handleBiometricSignIn(false)}
                    disabled={loading || biometricLoading || loginCooldownSec > 0}
                    aria-label={lang === "bn" ? "ফিঙ্গারপ্রিন্ট দিয়ে লগইন করুন" : "Sign in with Fingerprint"}
                    title={lang === "bn" ? "ফিঙ্গারপ্রিন্ট দিয়ে লগইন করুন" : "Unlock with Fingerprint"}
                    className="flex h-11 w-12 shrink-0 items-center justify-center rounded-lg border-2 border-primary/45 bg-gradient-to-br from-sky-500/15 to-blue-600/15 text-primary shadow-xs hover:bg-primary/20 hover:border-primary active:scale-95 transition-all disabled:opacity-50 cursor-pointer"
                  >
                    {biometricLoading ? (
                      <Loader2 className="h-5 w-5 animate-spin" />
                    ) : (
                      <Fingerprint className="h-6 w-6" />
                    )}
                  </button>
                )}
              </div>
            </form>
          </div>

          <div className="mt-5 text-center text-xs text-muted-foreground">
            <p className="flex items-center justify-center gap-1.5">
              <Shield className="h-3.5 w-3.5 text-muted-foreground/70" />
              <span>{t("registrationNotice")}</span>
            </p>
          </div>
        </div>
      </div>

      {/* Complete Hybrid Password Recovery Modal: Email Link & Mobile SMS OTP */}
      <Dialog
        open={recoveryModalOpen}
        onClose={() => setRecoveryModalOpen(false)}
        title="Password Recovery"
        size="md"
      >
        <div className="space-y-4">
          <p className="text-xs text-muted-foreground leading-relaxed -mt-2">
            Select your preferred recovery method to reset your account password.
          </p>

          {/* TWO Tabs: Tab A (Reset via Email) & Tab B (Reset via Mobile SMS OTP) */}
          <div className="grid grid-cols-2 p-1 bg-muted/60 rounded-lg border border-border/60">
            <button
              type="button"
              onClick={() => setRecoveryTab("email")}
              className={`flex items-center justify-center gap-2 py-2 px-3 rounded-md text-xs font-semibold transition-all ${
                recoveryTab === "email"
                  ? "bg-background text-primary shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Mail className="h-3.5 w-3.5" />
              <span>Reset via Email</span>
            </button>

            <button
              type="button"
              onClick={() => setRecoveryTab("sms")}
              className={`flex items-center justify-center gap-2 py-2 px-3 rounded-md text-xs font-semibold transition-all ${
                recoveryTab === "sms"
                  ? "bg-background text-primary shadow-xs"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Smartphone className="h-3.5 w-3.5" />
              <span>Reset via Mobile SMS OTP</span>
            </button>
          </div>

          {/* TAB A: Reset via Email Flow */}
          {recoveryTab === "email" && (
            <div className="space-y-4 pt-1">
              {emailSentSuccess ? (
                <div className="p-4 rounded-xl border border-emerald-500/20 bg-emerald-500/5 text-center space-y-3">
                  <div className="mx-auto h-10 w-10 rounded-full bg-emerald-500/10 text-emerald-600 flex items-center justify-center">
                    <CheckCircle2 className="h-6 w-6" />
                  </div>
                  <div>
                    <h4 className="text-sm font-semibold text-foreground">Reset Email Sent</h4>
                    <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                      If an account is associated with <strong>{emailResetInput}</strong>, a secure password reset link has been sent to your inbox.
                    </p>
                  </div>

                  <div className="pt-2 flex justify-center">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="text-xs h-8"
                      onClick={() => {
                        setEmailSentSuccess(false);
                        setRecoveryModalOpen(false);
                      }}
                    >
                      Close & Return to Sign In
                    </Button>
                  </div>
                </div>
              ) : (
                <form onSubmit={handleEmailReset} className="space-y-3.5">
                  <div className="space-y-1.5">
                    <Label htmlFor="recovery-email" className="text-xs font-semibold">
                      Registered Email Address <span className="text-destructive">*</span>
                    </Label>
                    <div className="relative">
                      <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                      <Input
                        id="recovery-email"
                        type="email"
                        required
                        placeholder="name@company.com"
                        value={emailResetInput}
                        onChange={(e) => setEmailResetInput(e.target.value)}
                        className="pl-9 h-9 text-xs"
                        autoFocus
                      />
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      We will send an encrypted password reset link to this email.
                    </p>
                  </div>

                  <div className="flex justify-end gap-2 pt-2 border-t">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setRecoveryModalOpen(false)}
                      disabled={emailSending}
                      className="text-xs h-8"
                    >
                      {t("cancel")}
                    </Button>
                    <Button
                      type="submit"
                      size="sm"
                      disabled={emailSending}
                      className="text-xs h-8 gap-1.5"
                    >
                      {emailSending ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          Sending Link...
                        </>
                      ) : (
                        <>
                          <Mail className="h-3.5 w-3.5" />
                          Send Reset Link
                        </>
                      )}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          )}

          {/* TAB B: Reset via Mobile SMS OTP Flow */}
          {recoveryTab === "sms" && (
            <div className="space-y-4 pt-1">
              {smsStep === "phone" ? (
                /* Step 1: Input registered mobile number */
                <form onSubmit={handleSendSmsOtp} className="space-y-3.5">
                  <div className="space-y-1.5">
                    <Label htmlFor="recovery-phone" className="text-xs font-semibold">
                      Registered Mobile Phone Number <span className="text-destructive">*</span>
                    </Label>
                    <div className="relative">
                      <Phone className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                      <Input
                        id="recovery-phone"
                        type="tel"
                        required
                        placeholder="e.g. +880 1711-000001 or 01711000001"
                        value={smsPhoneInput}
                        onChange={(e) => setSmsPhoneInput(e.target.value)}
                        className="pl-9 h-9 text-xs"
                        autoFocus
                      />
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Enter the phone number associated with your account to receive a 6-digit OTP code via SMS.
                    </p>
                  </div>

                  <div className="flex justify-end gap-2 pt-2 border-t">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setRecoveryModalOpen(false)}
                      disabled={smsSending}
                      className="text-xs h-8"
                    >
                      {t("cancel")}
                    </Button>
                    <Button
                      type="submit"
                      size="sm"
                      disabled={smsSending}
                      className="text-xs h-8 gap-1.5"
                    >
                      {smsSending ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          Sending OTP...
                        </>
                      ) : (
                        <>
                          <Smartphone className="h-3.5 w-3.5" />
                          Send OTP Code
                        </>
                      )}
                    </Button>
                  </div>
                </form>
              ) : (
                /* Step 2 & 3: Input 6-Digit OTP and New Password */
                <form onSubmit={handleVerifySmsOtpAndReset} className="space-y-3.5">
                  <div className="flex items-center justify-between p-2.5 rounded-lg bg-muted/40 border border-border/60 text-xs">
                    <div>
                      <span className="text-muted-foreground">Recipient: </span>
                      <strong className="font-semibold text-foreground">{formatPhone(smsPhoneInput)}</strong>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSmsStep("phone")}
                      className="text-[11px] text-primary hover:underline font-medium"
                    >
                      Change Phone
                    </button>
                  </div>

                  {/* 6-digit OTP code input */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label htmlFor="sms-otp-token" className="text-xs font-semibold">
                        6-Digit OTP Code <span className="text-destructive">*</span>
                      </Label>
                      {countdown > 0 ? (
                        <span className="text-[11px] text-muted-foreground font-mono">
                          Resend in {countdown}s
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleSendSmsOtp()}
                          disabled={smsSending}
                          className="text-[11px] text-primary hover:underline font-medium flex items-center gap-1"
                        >
                          <RefreshCw className="h-3 w-3" /> Resend OTP
                        </button>
                      )}
                    </div>
                    <div className="relative">
                      <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                      <Input
                        id="sms-otp-token"
                        type="text"
                        required
                        maxLength={6}
                        placeholder="Enter 6-digit OTP (e.g. 123456)"
                        value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, ""))}
                        className="pl-9 h-9 text-xs tracking-widest font-mono text-base"
                        autoFocus
                      />
                    </div>
                  </div>

                  {/* New Password */}
                  <div className="space-y-1.5">
                    <Label htmlFor="sms-new-password" className="text-xs font-semibold">
                      New Password <span className="text-destructive">*</span>
                    </Label>
                    <div className="relative">
                      <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                      <Input
                        id="sms-new-password"
                        type={showSmsPassword ? "text" : "password"}
                        required
                        minLength={8}
                        placeholder="Min 8 chars, letter + number"
                        value={newSmsPassword}
                        onChange={(e) => setNewSmsPassword(e.target.value)}
                        className="pl-9 pr-9 h-9 text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => setShowSmsPassword(!showSmsPassword)}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        tabIndex={-1}
                      >
                        {showSmsPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                      </button>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Minimum 8 characters with at least one letter and one number.
                    </p>
                  </div>

                  <div className="flex justify-end gap-2 pt-2 border-t">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setSmsStep("phone")}
                      disabled={smsVerifying}
                      className="text-xs h-8"
                    >
                      Back
                    </Button>
                    <Button
                      type="submit"
                      size="sm"
                      disabled={smsVerifying}
                      className="text-xs h-8 gap-1.5"
                    >
                      {smsVerifying ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          Verifying & Saving...
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Verify & Reset Password
                        </>
                      )}
                    </Button>
                  </div>
                </form>
              )}
            </div>
          )}
        </div>
      </Dialog>
    </div>
  );
}
