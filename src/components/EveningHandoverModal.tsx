import { useState, useMemo, useEffect } from "react";
import { createPortal } from "react-dom";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  Wallet,
  CheckCircle2,
  QrCode,
  ShieldCheck,
  Receipt,
  Banknote,
  Smartphone,
  CreditCard,
  Printer,
  KeyRound,
  ArrowRight,
  AlertCircle
} from "lucide-react";
import { toast } from "sonner";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import { supabase } from "@/lib/supabase";
import { generateUuid, isValidUuid } from "@/lib/payloadSanitizer";
import { getDhakaDateKey, getDhakaTodayDateKey } from "@/lib/utils";
import { printElementOrDocument } from "@/lib/export";
import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  getCollections,
  dispatchGlobalStateUpdate,
  type HandoverRecord,
  type Collection,
} from "@/utils/localStore";
import { classifyPaymentMethodBucket } from "@/utils/cloudSync";

const formatCurrency = (val: number) =>
  Number(val || 0).toLocaleString("en-BD", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

interface EveningHandoverModalProps {
  open: boolean;
  onClose: () => void;
  mode?: "officer" | "cashier"; // Sales officer generating slip vs Cashier verifying PIN
  selectedUserId?: string; // Optional officer ID override for Admin viewing specific officer's handover
}

export function EveningHandoverModal({
  open,
  onClose,
  mode = "officer",
  selectedUserId,
}: EveningHandoverModalProps) {
  const { profile, user } = useAuth();
  const { isFinancialAuditor } = resolveVerifiedRole(profile, user);
  const canVerifyHandover = isFinancialAuditor;

  const [activeTab, setActiveTab] = useState<"officer" | "cashier">(() =>
    mode === "cashier" && canVerifyHandover ? "cashier" : "officer",
  );
  const [verificationInputPin, setVerificationInputPin] = useState("");
  const [selectedHandoverId, setSelectedHandoverId] = useState<string>("");
  const [verifying, setVerifying] = useState(false);
  const [pinFailCount, setPinFailCount] = useState(0);
  const [pinCooldownSec, setPinCooldownSec] = useState(0);
  const [submittingSlip, setSubmittingSlip] = useState(false);

  useEffect(() => {
    if (pinCooldownSec <= 0) return;
    const timer = setTimeout(() => {
      setPinCooldownSec((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [pinCooldownSec]);
  const [generatedSlip, setGeneratedSlip] = useState<HandoverRecord | null>(null);
  // Ephemeral one-time PIN returned ONCE by `create_handover_with_pin` RPC — NEVER stored in localStorage or DB
  const [oneTimePin, setOneTimePin] = useState<string | null>(null);

  useEffect(() => {
    if (!canVerifyHandover && activeTab === "cashier") {
      setActiveTab("officer");
    }
  }, [canVerifyHandover, activeTab]);

  const targetOfficerId = String(
    canVerifyHandover && selectedUserId ? selectedUserId : profile?.id || user?.id || "",
  ).trim();
  const targetOfficerEmail = String(profile?.email || user?.email || "").toLowerCase().trim();
  const targetOfficerName = String(profile?.full_name || "").toLowerCase().trim();

  const [dbPendingHandovers, setDbPendingHandovers] = useState<HandoverRecord[]>([]);
  const [remoteHandoversLoaded, setRemoteHandoversLoaded] = useState(false);

  // 1. Gather all un-handed-over collections from today (Asia/Dhaka +06:00) strictly isolated to the target officer
  //    CALC-19: Also cross-check all PENDING_VERIFICATION / VERIFIED handovers' collection_ids so zero collections are double-counted
  const myTodayCollections: Collection[] = useMemo(() => {
    const list = getCollections();
    const todayDhaka = getDhakaTodayDateKey();

    const lockedCollectionIds = new Set<string>();
    const localHandovers = getLocalData<HandoverRecord[]>(STORAGE_KEYS.HANDOVERS, []);
    const allKnownHandovers = [...(Array.isArray(localHandovers) ? localHandovers : []), ...dbPendingHandovers];
    for (const h of allKnownHandovers) {
      if (!h) continue;
      const hSt = String(h.status || "").toUpperCase();
      if (hSt === "PENDING_VERIFICATION" || hSt === "VERIFIED") {
        if (Array.isArray(h.collection_ids)) {
          h.collection_ids.forEach((cid) => lockedCollectionIds.add(String(cid).trim()));
        }
      }
    }

    return list.filter((c: any) => {
      // Exclude collections already locked into a pending or verified handover
      if (
        c.handover_id ||
        c.status === "PENDING_VERIFICATION" ||
        c.status === "VERIFIED" ||
        lockedCollectionIds.has(String(c.id || "").trim())
      ) {
        return false;
      }

      const colDate = c.collection_date || c.created_at;
      const isToday = colDate ? getDhakaDateKey(colDate) === todayDhaka : false;
      if (!isToday) return false;

      // Ownership filter: match strictly on collected_by / officer ID
      const colOfficerId = String(c.collected_by || c.collector?.id || (c as any).collector_id || "").trim();
      if (targetOfficerId && colOfficerId) {
        return colOfficerId === targetOfficerId;
      }

      // Fallback matching by collector email or name if ID was unpopulated
      const colOfficerEmail = String(c.collector?.email || (c as any).collected_by_email || "").toLowerCase().trim();
      if (targetOfficerEmail && colOfficerEmail && colOfficerEmail === targetOfficerEmail) {
        return true;
      }

      const colOfficerName = String(c.collector_name || c.collected_by_name || c.collector?.full_name || "").toLowerCase().trim();
      if (targetOfficerName && colOfficerName && colOfficerName === targetOfficerName) {
        return true;
      }

      return !targetOfficerId;
    });
  }, [open, targetOfficerId, targetOfficerEmail, targetOfficerName, generatedSlip, dbPendingHandovers]);

  // CALC-19: Breakdown by payment method separating Cash, MFS, Cheque, AND Bank Transfer
  const summary = useMemo(() => {
    let cash = 0;
    let mfs = 0;
    let cheque = 0;
    let bankTransfer = 0;

    myTodayCollections.forEach((c) => {
      const amt = Number(c.amount) || 0;
      const bucket = classifyPaymentMethodBucket(c.payment_method);
      if (bucket === "cash") {
        cash += amt;
      } else if (bucket === "mfs") {
        mfs += amt;
      } else if (bucket === "cheque") {
        cheque += amt;
      } else {
        bankTransfer += amt;
      }
    });

    const total = cash + mfs + cheque + bankTransfer;
    return {
      cash,
      mfs,
      cheque,
      bankTransfer,
      chequeAndBank: cheque + bankTransfer,
      total,
      count: myTodayCollections.length,
    };
  }, [myTodayCollections]);

  useEffect(() => {
    if (!open) {
      setDbPendingHandovers([]);
      setRemoteHandoversLoaded(false);
      setOneTimePin(null);
      setGeneratedSlip(null);
      setVerificationInputPin("");
      setSelectedHandoverId("");
      return;
    }
    let isMounted = true;
    const baseQuery = supabase
      .from("handovers")
      .select("id, handover_number, officer_id, sales_rep_id, officer_name, session_date, total_amount, cash_amount, mfs_amount, cheque_amount, status, collection_ids, created_at, verified_at, verified_by");

    const scopedQuery = canVerifyHandover
      ? baseQuery.in("status", ["PENDING_VERIFICATION", "VERIFIED"]).order("created_at", { ascending: false }).limit(200)
      : targetOfficerId && isValidUuid(targetOfficerId)
      ? baseQuery.eq("officer_id", targetOfficerId).in("status", ["PENDING_VERIFICATION", "VERIFIED"]).order("created_at", { ascending: false }).limit(50)
      : null;

    if (scopedQuery) {
      Promise.resolve(scopedQuery)
        .then(({ data, error }) => {
          if (!isMounted) return;
          if (!error && Array.isArray(data)) {
            setDbPendingHandovers(data as HandoverRecord[]);
            setRemoteHandoversLoaded(true);
            setLocalData(STORAGE_KEYS.HANDOVERS, data as HandoverRecord[], null, true, false);
          }
        })
        .catch(() => {});
    }
    return () => {
      isMounted = false;
    };
  }, [open, generatedSlip, canVerifyHandover, targetOfficerId]);

  // Gather existing pending handovers (restricted to authorized Cashier / Admin / Manager)
  const pendingHandovers: HandoverRecord[] = useMemo(() => {
    if (!canVerifyHandover) return [];
    const pendingRemote = dbPendingHandovers.filter((h) => h.status === "PENDING_VERIFICATION");
    if (remoteHandoversLoaded) return pendingRemote;
    if (pendingRemote.length > 0) return pendingRemote;
    const records = getLocalData<HandoverRecord[]>(STORAGE_KEYS.HANDOVERS, []);
    return records.filter((h) => h.status === "PENDING_VERIFICATION");
  }, [dbPendingHandovers, remoteHandoversLoaded, open, generatedSlip, canVerifyHandover]);

  // 1-Click Day-End Closing: creates handover via server-side `create_handover_with_pin` RPC
  // which generates a 6-digit CSPRNG PIN, stores ONLY a salted bcrypt hash privately, and returns
  // the one-time PIN once for the physical handover slip (SFA-01).
  async function handleCompleteDayAndGenerateSlip() {
    if (submittingSlip) return;
    if (summary.total <= 0 && summary.count === 0) {
      toast.error("No un-handed-over collections recorded today to handover.");
      return;
    }

    setSubmittingSlip(true);
    try {
      const dateCode = getDhakaTodayDateKey().replace(/-/g, "");
      const handoverNum = `HO-${dateCode}-${Math.floor(100 + Math.random() * 900)}`;

      const officerDisplayName =
        (canVerifyHandover && selectedUserId && selectedUserId !== profile?.id)
          ? (myTodayCollections[0]?.collector_name || myTodayCollections[0]?.collected_by_name || "Sales Officer")
          : (profile?.full_name || "Sales Officer");

      const handoverId = generateUuid();
      const todayDateKey = getDhakaTodayDateKey();
      const validOfficerId = isValidUuid(targetOfficerId) ? targetOfficerId : null;
      const collectionIds = myTodayCollections.map((c) => c.id);

      const { data: rpcRes, error: rpcErr } = await supabase.rpc("create_handover_with_pin", {
        p_payload: {
          id: handoverId,
          handover_number: handoverNum,
          officer_id: validOfficerId,
          sales_rep_id: validOfficerId,
          officer_name: officerDisplayName,
          handover_date: todayDateKey,
          session_date: new Date().toISOString(),
          total_amount: summary.total,
          cash_amount: summary.cash,
          mfs_amount: summary.mfs,
          cheque_amount: summary.chequeAndBank,
          collection_ids: collectionIds,
        },
      });

      if (rpcErr) {
        toast.error(`Database handover creation error: ${rpcErr.message}`);
        return;
      }

      const rawServerHandover = (rpcRes as any)?.handover;
      const issuedPin = String((rpcRes as any)?.one_time_pin || "").trim();
      if (!rawServerHandover || !rawServerHandover.id || !issuedPin) {
        toast.error("Server did not return a valid handover slip and verification PIN. Please retry.");
        return;
      }

      // Sanitize record before caching locally — NEVER persist any PIN field in localStorage
      const { verification_pin: _dropPin, verification_pin_hash: _dropHash, ...cleanServerRow } = rawServerHandover;
      const sanitizedHandover: HandoverRecord = {
        ...cleanServerRow,
        id: String(cleanServerRow.id),
        handover_number: String(cleanServerRow.handover_number || handoverNum),
        officer_id: cleanServerRow.officer_id ?? validOfficerId,
        sales_rep_id: cleanServerRow.sales_rep_id ?? validOfficerId,
        officer_name: String(cleanServerRow.officer_name || officerDisplayName),
        handover_date: String(cleanServerRow.handover_date || todayDateKey),
        session_date: String(cleanServerRow.session_date || new Date().toISOString()),
        total_amount: Number(cleanServerRow.total_amount ?? summary.total),
        total_collected: Number(cleanServerRow.total_collected ?? cleanServerRow.total_amount ?? summary.total),
        cash_amount: Number(cleanServerRow.cash_amount ?? summary.cash),
        cash_handed_over: Number(cleanServerRow.cash_handed_over ?? cleanServerRow.cash_amount ?? summary.cash),
        mfs_amount: Number(cleanServerRow.mfs_amount ?? summary.mfs),
        cheque_amount: Number(cleanServerRow.cheque_amount ?? summary.chequeAndBank),
        status: "PENDING_VERIFICATION",
        collection_ids: Array.isArray(cleanServerRow.collection_ids) ? cleanServerRow.collection_ids : collectionIds,
        created_at: String(cleanServerRow.created_at || new Date().toISOString()),
      };

      const existing = getLocalData<HandoverRecord[]>(STORAGE_KEYS.HANDOVERS, []);
      const updatedHandovers = [
        sanitizedHandover,
        ...existing.filter((h) => h.id !== sanitizedHandover.id),
      ];
      setLocalData(STORAGE_KEYS.HANDOVERS, updatedHandovers);

      // Update collections status to PENDING_VERIFICATION with handover_id
      const targetColIds = new Set(sanitizedHandover.collection_ids.map(String));
      const colList = getCollections();
      const updatedCollections = colList.map((c) => {
        if (targetColIds.has(String(c.id))) {
          return {
            ...c,
            status: "PENDING_VERIFICATION",
            handover_id: sanitizedHandover.id,
          };
        }
        return c;
      });
      setLocalData(STORAGE_KEYS.COLLECTIONS, updatedCollections);

      dispatchGlobalStateUpdate({ type: "handover_created" as any });
      setOneTimePin(issuedPin);
      setGeneratedSlip(sanitizedHandover);
      if (canVerifyHandover) {
        setDbPendingHandovers((prev) => [
          sanitizedHandover,
          ...prev.filter((h) => h.id !== sanitizedHandover.id),
        ]);
      }
      toast.success("Day-end closing completed! Print or share the one-time 6-digit verification PIN with the Cashier.");
    } catch (err: any) {
      toast.error(err?.message || "Failed to generate handover slip");
    } finally {
      setSubmittingSlip(false);
    }
  }

  // Cashier / Admin verification strictly via rate-limited server-side SECURITY DEFINER RPC (SFA-01)
  async function handleVerifyPin() {
    if (!canVerifyHandover) {
      toast.error("Access Denied: Only authorized Cashiers, Accountants, Managers, or Administrators can verify handovers.");
      return;
    }

    if (pinCooldownSec > 0) {
      toast.warning(`Verification temporarily paused for security. Please wait ${pinCooldownSec}s.`);
      return;
    }

    const pinToVerify = verificationInputPin.trim();
    if (!pinToVerify || !/^\d{4,6}$/.test(pinToVerify)) {
      toast.error("Please enter the valid 6-digit verification PIN from the officer's slip.");
      return;
    }

    const targetHandoverId =
      selectedHandoverId || (pendingHandovers.length === 1 ? pendingHandovers[0].id : "");

    if (!targetHandoverId) {
      toast.warning("Please select the specific officer's pending handover slip below before verifying.");
      return;
    }

    if (verifying) return;
    setVerifying(true);
    try {
      const { data: verifyRes, error: rpcErr } = await supabase.rpc("verify_handover_pin_atomic", {
        p_handover_id: targetHandoverId,
        p_pin: pinToVerify,
      });

      if (rpcErr) {
        toast.error(`Handover verification failed: ${rpcErr.message}`);
        return;
      }

      if (!verifyRes || (verifyRes as any).verified !== true) {
        const errCode = String((verifyRes as any)?.code || "");
        const nextFails = pinFailCount + 1;
        setPinFailCount(nextFails);
        if (errCode === "PIN_LOCKED") {
          setVerificationInputPin("");
          setPinCooldownSec(60);
          toast.error("Too many failed PIN attempts. Verification is locked for 60 seconds.");
        } else if (nextFails >= 3) {
          setPinCooldownSec(15);
          toast.error("Invalid verification PIN. Please wait 15 seconds before trying again.");
        } else {
          toast.error("Invalid or expired verification PIN. Please confirm the officer's slip and try again.");
        }
        return;
      }
      setPinFailCount(0);
      setPinCooldownSec(0);

      const verifiedRow = (verifyRes as any).handover || {};
      const verifiedId = String(verifiedRow.id || targetHandoverId);
      const verifiedAtIso = String(verifiedRow.verified_at || new Date().toISOString());
      const verifierName = String(verifiedRow.verified_by || profile?.full_name || "Head Cashier");

      // Database verification confirmed — sync local handover & collection caches cleanly (without any PIN fields)
      const allHandovers = getLocalData<HandoverRecord[]>(STORAGE_KEYS.HANDOVERS, []);
      const updatedHandovers = allHandovers.map((h) =>
        h.id === verifiedId
          ? {
              ...h,
              status: "VERIFIED" as const,
              verified_at: verifiedAtIso,
              verified_by: verifierName,
            }
          : h,
      );
      setLocalData(STORAGE_KEYS.HANDOVERS, updatedHandovers);

      const targetIds = new Set<string>(
        Array.isArray(verifiedRow.collection_ids) ? verifiedRow.collection_ids.map(String) : [],
      );
      const colList = getCollections();
      const updatedCols = colList.map((c) => {
        if (targetIds.has(String(c.id)) || (c as any).handover_id === verifiedId) {
          return {
            ...c,
            status: "VERIFIED",
            verified_at: verifiedAtIso,
            verified_by: verifierName,
          };
        }
        return c;
      });
      setLocalData(STORAGE_KEYS.COLLECTIONS, updatedCols);

      setDbPendingHandovers((prev) => prev.filter((h) => h.id !== verifiedId));
      setSelectedHandoverId("");
      setVerificationInputPin("");
      dispatchGlobalStateUpdate({ type: "handover_verified" as any });
      toast.success(`Handover ${verifiedRow.handover_number || ""} verified! Physical cash & collections confirmed.`);
    } catch (e: any) {
      toast.error(e?.message || "Verification failed");
    } finally {
      setVerifying(false);
    }
  }

  return (
    <>
    <Dialog open={open} onClose={onClose} title="Evening Handover & Cash Reconciliation" size="lg">
      <div className="space-y-4">
        {/* Role Toggle Switcher — Cashier tab strictly restricted to authorized Admins/Managers/Accountants */}
        <div className="flex border-b pb-2 justify-between items-center">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setActiveTab("officer")}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                activeTab === "officer"
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : "bg-muted text-muted-foreground hover:bg-muted/80"
              }`}
            >
              Sales Officer: Day-End Closing
            </button>
            {canVerifyHandover && (
              <button
                type="button"
                onClick={() => setActiveTab("cashier")}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                  activeTab === "cashier"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "bg-muted text-muted-foreground hover:bg-muted/80"
                }`}
              >
                Cashier: PIN Verification
              </button>
            )}
          </div>

          <Badge variant="outline" className="text-xs font-mono">
            {new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" })}
          </Badge>
        </div>

        {/* TAB 1: SALES OFFICER VIEW */}
        {activeTab === "officer" && (
          <div className="space-y-4">
            {/* Daily Collections Breakdown Cards */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <Card className="border-emerald-200/80 bg-emerald-50/40 dark:bg-emerald-950/20">
                <CardContent className="p-3">
                  <div className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
                    <Banknote className="h-4 w-4" />
                    <span className="text-xs font-semibold">Physical Cash</span>
                  </div>
                  <p className="text-lg font-bold mt-1 text-emerald-800 dark:text-emerald-300">
                    ৳{formatCurrency(summary.cash)}
                  </p>
                </CardContent>
              </Card>

              <Card className="border-pink-200/80 bg-pink-50/40 dark:bg-pink-950/20">
                <CardContent className="p-3">
                  <div className="flex items-center gap-1.5 text-pink-700 dark:text-pink-400">
                    <Smartphone className="h-4 w-4" />
                    <span className="text-xs font-semibold">MFS</span>
                  </div>
                  <p className="text-lg font-bold mt-1 text-pink-800 dark:text-pink-300">
                    ৳{formatCurrency(summary.mfs)}
                  </p>
                </CardContent>
              </Card>

              <Card className="border-blue-200/80 bg-blue-50/40 dark:bg-blue-950/20">
                <CardContent className="p-3">
                  <div className="flex items-center gap-1.5 text-blue-700 dark:text-blue-400">
                    <CreditCard className="h-4 w-4" />
                    <span className="text-xs font-semibold">Cheque / Bank</span>
                  </div>
                  <p className="text-lg font-bold mt-1 text-blue-800 dark:text-blue-300">
                    ৳{formatCurrency(summary.chequeAndBank)}
                  </p>
                  {summary.bankTransfer > 0 && summary.cheque > 0 && (
                    <p className="text-[10px] text-blue-700/80 dark:text-blue-300/80 mt-0.5">
                      Chq: ৳{formatCurrency(summary.cheque)} · Bank: ৳{formatCurrency(summary.bankTransfer)}
                    </p>
                  )}
                </CardContent>
              </Card>

              <Card className="border-primary/30 bg-primary/10">
                <CardContent className="p-3">
                  <div className="flex items-center gap-1.5 text-primary">
                    <Wallet className="h-4 w-4" />
                    <span className="text-xs font-semibold">Total Handover</span>
                  </div>
                  <p className="text-lg font-bold mt-1 text-primary">
                    ৳{formatCurrency(summary.total)}
                  </p>
                </CardContent>
              </Card>
            </div>

            {/* Generated Slip Display (if completed) */}
            {generatedSlip ? (
              <div id="handover-slip-preview" className="rounded-xl border-2 border-primary/40 bg-card p-5 space-y-4 shadow-sm">
                <div className="flex justify-between items-start border-b pb-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <Receipt className="h-5 w-5 text-primary" />
                      <h4 className="font-bold text-base">Evening Cash Handover Slip</h4>
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5 font-mono">
                      Slip ID: {generatedSlip.handover_number} | Officer: {generatedSlip.officer_name}
                    </p>
                  </div>

                  <Badge
                    variant={generatedSlip.status === "VERIFIED" ? "default" : "outline"}
                    className="gap-1 font-semibold"
                  >
                    {generatedSlip.status === "VERIFIED" ? (
                      <>
                        <CheckCircle2 className="h-3 w-3" /> VERIFIED BY CASHIER
                      </>
                    ) : (
                      <>
                        <AlertCircle className="h-3 w-3 text-amber-500" /> PENDING CASHIER RECEIPT
                      </>
                    )}
                  </Badge>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-center">
                  {/* Left: Summary Table */}
                  <div className="space-y-2 text-xs">
                    <div className="flex justify-between py-1 border-b">
                      <span className="text-muted-foreground">Session Date:</span>
                      <span className="font-medium">{new Date(generatedSlip.session_date).toLocaleDateString()}</span>
                    </div>
                    <div className="flex justify-between py-1 border-b">
                      <span className="text-muted-foreground">Invoices / Receipts:</span>
                      <span className="font-medium">{generatedSlip.collection_ids?.length || summary.count} vouchers</span>
                    </div>
                    <div className="flex justify-between py-1 border-b">
                      <span className="text-muted-foreground">Physical Cash to Handover:</span>
                      <span className="font-bold text-emerald-600">৳{formatCurrency(generatedSlip.cash_amount)}</span>
                    </div>
                    <div className="flex justify-between py-1 border-b">
                      <span className="text-muted-foreground">MFS:</span>
                      <span className="font-medium">৳{formatCurrency(generatedSlip.mfs_amount)}</span>
                    </div>
                    <div className="flex justify-between py-1 border-b">
                      <span className="text-muted-foreground">Cheques / Bank Slips:</span>
                      <span className="font-medium">৳{formatCurrency(generatedSlip.cheque_amount)}</span>
                    </div>
                    <div className="flex justify-between py-1.5 text-sm font-bold bg-muted/60 px-2 rounded">
                      <span>Total Collection:</span>
                      <span className="text-primary">৳{formatCurrency(generatedSlip.total_amount)}</span>
                    </div>
                  </div>

                  {/* Right: Security Handover QR Code & One-Time 6-Digit PIN */}
                  <div className="flex flex-col items-center justify-center p-3 rounded-xl border bg-muted/30 text-center space-y-2">
                    <p className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">
                      One-Time Cashier Verification PIN
                    </p>
                    <div className="px-5 py-2 rounded-lg bg-primary text-primary-foreground font-mono text-3xl font-extrabold tracking-widest shadow-inner">
                      {oneTimePin || "••••••"}
                    </div>

                    {/* QR Code Canvas Representation */}
                    <div className="p-2 bg-white rounded-lg border shadow-sm flex items-center justify-center">
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        viewBox="0 0 100 100"
                        className="h-20 w-20 fill-slate-900"
                      >
                        {/* Crisp QR Code Pattern representation */}
                        <rect x="0" y="0" width="30" height="30" rx="3" />
                        <rect x="5" y="5" width="20" height="20" fill="white" />
                        <rect x="10" y="10" width="10" height="10" />

                        <rect x="70" y="0" width="30" height="30" rx="3" />
                        <rect x="75" y="5" width="20" height="20" fill="white" />
                        <rect x="80" y="10" width="10" height="10" />

                        <rect x="0" y="70" width="30" height="30" rx="3" />
                        <rect x="5" y="75" width="20" height="20" fill="white" />
                        <rect x="10" y="80" width="10" height="10" />

                        <rect x="40" y="10" width="10" height="10" />
                        <rect x="55" y="20" width="8" height="8" />
                        <rect x="45" y="45" width="12" height="12" />
                        <rect x="65" y="55" width="10" height="10" />
                        <rect x="75" y="75" width="15" height="15" />
                        <rect x="40" y="75" width="8" height="15" />
                      </svg>
                    </div>

                    <p className="text-[10px] text-muted-foreground">
                      Shown once for this slip (not saved in plaintext). Print or show this 6-digit PIN to the Cashier to confirm cash deposit.
                    </p>
                  </div>
                </div>

                <div className="flex justify-between items-center pt-2 no-print">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      void printElementOrDocument({
                        elementId: "print-handover-slip",
                        filename: `Cash_Handover_${generatedSlip.handover_number}`,
                        bodyPrintClass: "printing-handover",
                        orientation: "portrait",
                        title: `Cash Handover Slip ${generatedSlip.handover_number}`,
                      }).catch((err: any) => toast.error(err?.message || "Failed to print handover slip"))
                    }
                    className="gap-1.5 text-xs"
                  >
                    <Printer className="h-3.5 w-3.5" /> Print Cash Slip
                  </Button>
                  {canVerifyHandover && (
                    <Button
                      size="sm"
                      variant="default"
                      onClick={() => {
                        setSelectedHandoverId(generatedSlip.id);
                        setVerificationInputPin("");
                        setActiveTab("cashier");
                      }}
                      className="gap-1.5 text-xs"
                    >
                      Go to Cashier Verification <ArrowRight className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <div className="rounded-xl border bg-muted/20 p-5 text-center space-y-3">
                <div className="mx-auto w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center text-primary">
                  <ShieldCheck className="h-6 w-6" />
                </div>
                <div>
                  <h4 className="font-semibold text-sm">Ready for Evening Cash Handover?</h4>
                  <p className="text-xs text-muted-foreground max-w-md mx-auto mt-1">
                    Clicking &quot;Complete Day &amp; Generate Cash Slip&quot; closes your daily collection session,
                    generates a one-time cryptographically random 6-digit verification PIN on the server, and queues records for cashier confirmation.
                  </p>
                </div>

                {myTodayCollections.length > 0 && (
                  <div className="rounded-xl border bg-card p-3.5 space-y-2 text-left text-xs">
                    <div className="flex justify-between items-center font-semibold text-muted-foreground border-b pb-2">
                      <span>Today&apos;s Officer Receipts ({myTodayCollections.length})</span>
                      <span>Officer: {profile?.full_name || "Sales Officer"}</span>
                    </div>
                    <div className="max-h-36 overflow-y-auto divide-y divide-border/60">
                      {myTodayCollections.map((c) => (
                        <div key={c.id} className="py-1.5 flex justify-between items-center text-xs">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-medium">{c.collection_number || `COL-${c.id.slice(0, 6)}`}</span>
                            <span className="text-muted-foreground truncate max-w-[150px]">{c.customer?.name || "Customer"}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <Badge variant="outline" className="text-[10px] py-0 px-1.5">{c.payment_method}</Badge>
                            <span className="font-bold font-mono">৳{formatCurrency(c.amount)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <Button
                  onClick={handleCompleteDayAndGenerateSlip}
                  disabled={submittingSlip}
                  size="default"
                  className="gap-2 font-semibold shadow-sm"
                >
                  <Receipt className="h-4 w-4" />{" "}
                  {submittingSlip ? "Generating Slip..." : "Complete Day & Generate Cash Slip"}
                </Button>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: CASHIER / MANAGER VERIFICATION VIEW (Strictly RBAC-Gated) */}
        {activeTab === "cashier" && canVerifyHandover && (
          <div className="space-y-4">
            <div className="rounded-xl border bg-card p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-primary">
                  <KeyRound className="h-5 w-5" />
                  <h4 className="font-bold text-sm">Cashier / Manager Instant Cash Verification</h4>
                </div>
                {selectedHandoverId && (
                  <Badge variant="secondary" className="text-[10px] font-mono">
                    Slip Selected
                  </Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                Select the officer&apos;s pending slip below, ask for the 6-digit one-time PIN printed on their evening handover slip, and enter it to confirm physical cash receipt.
              </p>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleVerifyPin();
                }}
                className="flex gap-2 max-w-sm"
              >
                <Input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={verificationInputPin}
                  onChange={(e) => setVerificationInputPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="6-digit PIN"
                  className="text-center font-mono text-xl tracking-widest font-bold h-11"
                />
                <Button
                  type="submit"
                  disabled={verifying || verificationInputPin.length < 4}
                  className="gap-1.5 h-11 px-5"
                >
                  {verifying ? "Verifying..." : "Verify & Settle"}
                </Button>
              </form>
            </div>

            {/* List of Pending Handover Sessions — PINs are NEVER displayed in plaintext */}
            <div className="space-y-2">
              <h5 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Pending Daily Handovers ({pendingHandovers.length})
              </h5>

              {pendingHandovers.length === 0 ? (
                <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
                  No pending cash handovers. All daily officer collections are settled.
                </div>
              ) : (
                <div className="space-y-2">
                  {pendingHandovers.map((h) => {
                    const isSelected = selectedHandoverId === h.id;
                    return (
                      <div
                        key={h.id}
                        className={`flex items-center justify-between p-3 rounded-lg border bg-card transition-colors ${
                          isSelected ? "border-primary ring-1 ring-primary/30" : "hover:border-primary/40"
                        }`}
                      >
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-sm">{h.officer_name}</span>
                            <Badge variant="outline" className="font-mono text-[10px]">
                              {h.handover_number}
                            </Badge>
                          </div>
                          <p className="text-xs text-muted-foreground">
                            Cash: <span className="font-semibold text-emerald-600">৳{formatCurrency(h.cash_amount)}</span> |
                            Total: <span className="font-semibold">৳{formatCurrency(h.total_amount)}</span>
                          </p>
                        </div>

                        <div className="flex items-center gap-2">
                          <Badge variant="outline" className="text-[10px] font-mono text-muted-foreground">
                            PIN: ••••••
                          </Badge>
                          <Button
                            size="sm"
                            variant={isSelected ? "default" : "outline"}
                            onClick={() => setSelectedHandoverId(isSelected ? "" : h.id)}
                            className="h-8 text-xs font-medium gap-1"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {isSelected ? "Selected" : "Select Slip"}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        <div className="flex justify-end pt-2 border-t">
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </Dialog>

    {open && generatedSlip && typeof document !== "undefined" &&
      createPortal(
        <div id="print-handover-slip" className="hidden print:block bg-white text-black p-6 max-w-2xl mx-auto">
          <div style={{ borderBottom: "2px solid #000", paddingBottom: "8px", marginBottom: "12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
            <div>
              <h2 style={{ fontSize: "18px", fontWeight: 700, margin: 0 }}>HAMKO COOKWARE — EVENING CASH HANDOVER SLIP</h2>
              <p style={{ fontSize: "12px", margin: "4px 0 0 0", fontFamily: "monospace" }}>
                Slip ID: {generatedSlip.handover_number} | Officer: {generatedSlip.officer_name}
              </p>
            </div>
            <div style={{ fontSize: "11px", fontWeight: 700, border: "1.5px solid #000", padding: "4px 8px" }}>
              {generatedSlip.status === "VERIFIED" ? "VERIFIED BY CASHIER" : "PENDING CASHIER RECEIPT"}
            </div>
          </div>

          <table style={{ width: "100%", borderCollapse: "collapse", marginBottom: "14px", fontSize: "12px" }}>
            <tbody>
              <tr>
                <td style={{ border: "1px solid #000", padding: "6px 8px", fontWeight: 700 }}>Session Date</td>
                <td style={{ border: "1px solid #000", padding: "6px 8px", textAlign: "right" }}>
                  {new Date(generatedSlip.session_date).toLocaleDateString()}
                </td>
              </tr>
              <tr>
                <td style={{ border: "1px solid #000", padding: "6px 8px", fontWeight: 700 }}>Vouchers / Receipts Included</td>
                <td style={{ border: "1px solid #000", padding: "6px 8px", textAlign: "right" }}>
                  {generatedSlip.collection_ids?.length || summary.count}
                </td>
              </tr>
              <tr>
                <td style={{ border: "1px solid #000", padding: "6px 8px", fontWeight: 700 }}>Physical Cash to Handover</td>
                <td style={{ border: "1px solid #000", padding: "6px 8px", textAlign: "right", fontWeight: 700 }}>
                  ৳{formatCurrency(generatedSlip.cash_amount)}
                </td>
              </tr>
              <tr>
                <td style={{ border: "1px solid #000", padding: "6px 8px", fontWeight: 700 }}>MFS</td>
                <td style={{ border: "1px solid #000", padding: "6px 8px", textAlign: "right" }}>
                  ৳{formatCurrency(generatedSlip.mfs_amount)}
                </td>
              </tr>
              <tr>
                <td style={{ border: "1px solid #000", padding: "6px 8px", fontWeight: 700 }}>Cheques / Bank Slips</td>
                <td style={{ border: "1px solid #000", padding: "6px 8px", textAlign: "right" }}>
                  ৳{formatCurrency(generatedSlip.cheque_amount)}
                </td>
              </tr>
              <tr style={{ backgroundColor: "#f2f2f2" }}>
                <td style={{ border: "1.5px solid #000", padding: "8px", fontWeight: 700, fontSize: "13px" }}>TOTAL HANDOVER AMOUNT</td>
                <td style={{ border: "1.5px solid #000", padding: "8px", textAlign: "right", fontWeight: 700, fontSize: "13px" }}>
                  ৳{formatCurrency(generatedSlip.total_amount)}
                </td>
              </tr>
            </tbody>
          </table>

          <div style={{ border: "1.5px dashed #000", padding: "10px", textAlign: "center", marginBottom: "28px" }}>
            <div style={{ fontSize: "11px", fontWeight: 700, letterSpacing: "0.08em" }}>ONE-TIME CASHIER VERIFICATION PIN</div>
            <div style={{ fontSize: "26px", fontWeight: 800, fontFamily: "monospace", letterSpacing: "0.2em", marginTop: "4px" }}>
              {oneTimePin || "••••••"}
            </div>
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", marginTop: "36px", fontSize: "12px" }}>
            <div style={{ borderTop: "1px solid #000", paddingTop: "4px", width: "40%", textAlign: "center" }}>
              Sales Officer Signature
            </div>
            <div style={{ borderTop: "1px solid #000", paddingTop: "4px", width: "40%", textAlign: "center" }}>
              Cashier / Accounts Verification
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
