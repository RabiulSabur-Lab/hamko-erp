import React, { useState, useEffect, useRef } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Loader2, CreditCard, ShieldCheck, Info } from "lucide-react";
import { toast } from "sonner";
import { useI18n } from "@/lib/i18n";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import { supabase, type Collection, type Customer, type Order, type Expense } from "@/lib/supabase";
import {
  formatBDT,
  isBengaliMode,
  getDhakaNowDateTimeLocal,
  getDhakaTodayDateKey,
  toDhakaDateTimeLocal,
  parseDhakaDateTimeToIso,
  getDhakaDateKey,
} from "@/lib/utils";
import {
  STORAGE_KEYS,
  getLocalData,
  setLocalData,
  saveCollections,
  saveOrders,
  saveExpenses,
  optimisticAdd,
  getOrders,
  calculateCustomerDues,
  getCustomerLedgerDetails,
  getCustomerCurrentBalance,
  getEffectiveSettlementDiscount,
  recalculateCustomerLedger,
  updateCustomerBalance,
  applyAuthoritativeCustomerBalance,
  upsertOrderInList,
  isCollectionLockedInLocalHandovers,
  checkCollectionLockedInHandoverLive,
  refreshCustomers,
  dispatchGlobalStateUpdate,
  r2,
  generateCollectionNumber,
  isRpcMissingError,
  isExcludedOrderStatus,
} from "@/utils/localStore";
import { normalizePaymentMethod } from "@/utils/cloudSync";
import {
  sanitizeCollectionPayload,
  sanitizeExpensePayload,
  sanitizeCustomerPayload,
  sanitizeOrderPayload,
  executeWithSchemaResilience,
  generateUuid,
  isValidUuid,
} from "@/lib/payloadSanitizer";

export const PAYMENT_METHODS = [
  "Cash",
  "Cheque",
  "Bank Cheque",
  "Bank Transfer",
  "Mobile Banking",
] as const;

export const BANGLADESH_BANKS = [
  "Dutch-Bangla Bank (DBBL)",
  "Islami Bank Bangladesh (IBBL)",
  "BRAC Bank",
  "The City Bank",
  "Eastern Bank (EBL)",
  "Sonali Bank",
  "Pubali Bank",
  "United Commercial Bank (UCB)",
  "Mutual Trust Bank (MTB)",
  "Prime Bank",
  "Southeast Bank",
  "National Bank (NBL)",
  "Mercantile Bank",
  "Trust Bank",
  "Bank Asia",
  "Standard Chartered Bangladesh",
  "HSBC",
] as const;

export interface CashCollectionModalProps {
  open: boolean;
  onClose: () => void;
  customers?: Customer[];
  orders?: Order[];
  editingCollection?: Collection | null;
  onSaved?: (col: Collection) => void;
}

export type AddCollectionModalProps = CashCollectionModalProps;

export function CashCollectionModal({
  open,
  onClose,
  customers: propCustomers,
  orders: propOrders,
  editingCollection = null,
  onSaved,
}: CashCollectionModalProps) {
  const { t } = useI18n();
  const { profile, user } = useAuth();
  const [saving, setSaving] = useState(false);

  const [customerId, setCustomerId] = useState("");
  const [orderId, setOrderId] = useState("");
  const [amount, setAmount] = useState<number | string>("");
  const [paymentMethod, setPaymentMethod] = useState<string>("Cash");
  const [collectionDate, setCollectionDate] = useState(() => getDhakaNowDateTimeLocal());
  const [notes, setNotes] = useState("");

  // Cheque Fields
  const [chequeNo, setChequeNo] = useState("");
  const [bankName, setBankName] = useState("");
  const [branchName, setBranchName] = useState("");
  const [chequeDate, setChequeDate] = useState("");

  // Strict centralized RBAC: Admin / Manager gate for settlement discounts
  const { isManagerOrAdmin: isUserAdmin } = resolveVerifiedRole(profile, user);

  const [enableSettlementDiscount, setEnableSettlementDiscount] = useState(false);
  const [settlementDiscount, setSettlementDiscount] = useState<number | string>("");
  const [settlementReason, setSettlementReason] = useState("");

  const [internalCustomers, setInternalCustomers] = useState<Customer[]>(() =>
    propCustomers || getLocalData<Customer[]>(STORAGE_KEYS.CUSTOMERS, [])
  );
  const [internalOrders, setInternalOrders] = useState<Order[]>(() =>
    propOrders || getOrders()
  );

  useEffect(() => {
    if (propCustomers) setInternalCustomers(propCustomers);
  }, [propCustomers]);

  useEffect(() => {
    if (propOrders) setInternalOrders(propOrders);
  }, [propOrders]);

  const [ledgerRevision, setLedgerRevision] = useState(0);

  // Deduplicated, debounced real-time synchronization only while modal is open
  useEffect(() => {
    if (!open) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handleUpdate = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        setInternalCustomers(getLocalData<Customer[]>(STORAGE_KEYS.CUSTOMERS, []));
        setInternalOrders(getOrders());
        setLedgerRevision((r) => r + 1);
      }, 300);
    };
    window.addEventListener("sales_erp_storage_update", handleUpdate);
    window.addEventListener("customer_ledger_updated", handleUpdate);
    window.addEventListener("storage", handleUpdate);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener("sales_erp_storage_update", handleUpdate);
      window.removeEventListener("customer_ledger_updated", handleUpdate);
      window.removeEventListener("storage", handleUpdate);
    };
  }, [open]);

  const customers: Customer[] = internalCustomers;
  const allOrders: Order[] = internalOrders;

  const isCheque = Boolean(
    paymentMethod && (
      paymentMethod === "Cheque" ||
      paymentMethod === "Bank Cheque" ||
      paymentMethod === "Cheque / Check" ||
      paymentMethod.toLowerCase().includes("cheque") ||
      paymentMethod.toLowerCase().includes("check")
    )
  );

  const isDirtyRef = useRef(false);
  const prevOpenRef = useRef(false);
  const prevCollectionIdRef = useRef<string | null | undefined>(undefined);
  const isSubmittingRef = useRef(false);
  const pendingColNumberRef = useRef<string | null>(null);
  const [handoverLockInfo, setHandoverLockInfo] = useState<{ locked: boolean; handoverNumber?: string }>({ locked: false });

  useEffect(() => {
    let isCancelled = false;
    if (!open) {
      prevOpenRef.current = false;
      isDirtyRef.current = false;
      pendingColNumberRef.current = null;
      setHandoverLockInfo({ locked: false });
      return;
    }

    const currentColId = editingCollection?.id || null;
    const isNewOpen = !prevOpenRef.current && open;
    const isDifferentCollection = currentColId !== prevCollectionIdRef.current;

    if (editingCollection?.id) {
      const localLocked = isCollectionLockedInLocalHandovers(editingCollection);
      setHandoverLockInfo({ locked: localLocked });
      void checkCollectionLockedInHandoverLive(editingCollection.id, editingCollection).then((res) => {
        if (!isCancelled && res.locked) {
          setHandoverLockInfo({ locked: true, handoverNumber: res.handoverNumber });
        }
      });
    } else {
      setHandoverLockInfo({ locked: false });
    }

    // Only re-initialize form state if the modal just opened OR if switching to a different collection ID while not dirty.
    if (isNewOpen || (isDifferentCollection && !isDirtyRef.current)) {
      prevOpenRef.current = true;
      prevCollectionIdRef.current = currentColId;
      isDirtyRef.current = false;

      if (editingCollection) {
        setCustomerId(editingCollection.customer_id || "");
        setOrderId(editingCollection.order_id || "");
        setAmount(editingCollection.amount || "");
        setPaymentMethod(editingCollection.payment_method || "Cash");
        setCollectionDate(
          editingCollection.collection_date
            ? toDhakaDateTimeLocal(editingCollection.collection_date)
            : getDhakaNowDateTimeLocal()
        );
        // Strip internal pre-migration settlement tag from editable notes UI if present
        const rawNotesStr = String(editingCollection.notes || "").replace(/\s*\[SETTLEMENT_DISCOUNT:[^\]]*\]/gi, "").trim();
        setNotes(rawNotesStr);
        setChequeNo(
          editingCollection.cheque_number ||
            (editingCollection as any).chequeNo ||
            (editingCollection as any).cheque_no ||
            ""
        );
        setBankName(editingCollection.bank_name || (editingCollection as any).bankName || "");
        setBranchName(editingCollection.branch_name || (editingCollection as any).branchName || "");
        setChequeDate(
          editingCollection.cheque_date
            ? getDhakaDateKey(editingCollection.cheque_date)
            : (editingCollection as any).chequeDate
            ? getDhakaDateKey((editingCollection as any).chequeDate)
            : ""
        );
        const existingDisc = getEffectiveSettlementDiscount(editingCollection);
        setEnableSettlementDiscount(existingDisc > 0);
        setSettlementDiscount(existingDisc > 0 ? existingDisc : "");
        setSettlementReason((editingCollection as any).settlement_reason || "");
      } else {
        setCustomerId("");
        setOrderId("");
        setAmount("");
        setPaymentMethod("Cash");
        setCollectionDate(getDhakaNowDateTimeLocal());
        setNotes("");
        setChequeNo("");
        setBankName("");
        setBranchName("");
        setChequeDate("");
        setEnableSettlementDiscount(false);
        setSettlementDiscount("");
        setSettlementReason("");
      }
    }
    return () => {
      isCancelled = true;
    };
  }, [open, editingCollection?.id]);

  const selectedCustomer: Customer | undefined = customers.find((c: Customer) => c.id === customerId);

  // Unified Signed Running Balance Calculation from Master Ledger
  // Positive = Current Due, Negative = Advance Deposit
  const selectedCustomerBalance = React.useMemo(() => {
    if (!customerId) return null;
    return getCustomerCurrentBalance(customerId, {
      orders: allOrders,
      excludeCollectionId: editingCollection?.id,
    });
  }, [customerId, selectedCustomer, allOrders, editingCollection?.id, ledgerRevision]);

  const selectedCustomerSignedBalance = selectedCustomerBalance?.balance ?? 0;
  const selectedCustomerDue = selectedCustomerBalance?.currentDue ?? 0;
  const selectedCustomerAdvance = selectedCustomerBalance?.advanceDeposit ?? 0;

  const numericAmount = Number(amount) || 0;
  const activeSettlementDisc = enableSettlementDiscount && isUserAdmin ? (Number(settlementDiscount) || 0) : 0;
  const projectedBalanceAfter = r2(selectedCustomerSignedBalance - numericAmount - activeSettlementDisc);
  const isOverCollection = Boolean(
    customerId &&
    numericAmount > 0 &&
    projectedBalanceAfter < 0
  );
  const resultingAdvanceAmount = projectedBalanceAfter < 0 ? Math.abs(projectedBalanceAfter) : 0;

  // PAY-03: Check over-collection strictly against a specifically linked invoice's remaining due
  const selectedLinkedOrder = React.useMemo(
    () => (orderId ? allOrders.find((o: Order) => String(o.id) === String(orderId)) : undefined),
    [orderId, allOrders]
  );
  const selectedOrderRemainingDue = React.useMemo(() => {
    if (!selectedLinkedOrder) return 0;
    const baseDue = Math.max(
      0,
      r2(
        Number(
          selectedLinkedOrder.due_amount ??
            Math.max(0, Number(selectedLinkedOrder.total_amount || 0) - Number(selectedLinkedOrder.paid_amount || 0))
        )
      )
    );
    if (editingCollection?.id && String(editingCollection.order_id || "") === String(selectedLinkedOrder.id)) {
      const priorSelfCredit = r2(Number(editingCollection.amount || 0) + getEffectiveSettlementDiscount(editingCollection));
      return r2(Math.min(Number(selectedLinkedOrder.total_amount || baseDue + priorSelfCredit), baseDue + priorSelfCredit));
    }
    return baseDue;
  }, [selectedLinkedOrder, editingCollection]);
  const isOrderOverCollection = Boolean(
    selectedLinkedOrder &&
      numericAmount + activeSettlementDisc > selectedOrderRemainingDue + 0.01
  );

  async function handleSave(e?: React.FormEvent | React.MouseEvent) {
    if (e && typeof e.preventDefault === "function") {
      e.preventDefault();
    }
    if (isSubmittingRef.current || saving) return;
    if (!customerId || !amount) {
      toast.error("Customer and amount are required");
      return;
    }
    const amt = r2(Number(amount));
    if (!Number.isFinite(amt) || amt <= 0) {
      toast.error("Amount must be greater than 0");
      return;
    }

    if (isCheque && !chequeNo.trim()) {
      toast.error("Cheque number is required for Cheque collections");
      return;
    }

    // BUG-015: Strictly gate any manual settlement discount / waiver to Admins with explicit validation
    const discAmt = enableSettlementDiscount && isUserAdmin ? r2(Number(settlementDiscount)) : 0;
    if (!Number.isFinite(discAmt) || discAmt < 0) {
      toast.error("Settlement discount cannot be negative");
      return;
    }
    if (discAmt > 0 && !settlementReason.trim()) {
      toast.error("Settlement discount requires an explicit approval reason / authorization note");
      return;
    }

    // PAY-03: Block over-collection against a specific invoice beyond its remaining due
    if (selectedLinkedOrder) {
      if (isExcludedOrderStatus(selectedLinkedOrder.status)) {
        toast.error(`Cannot record a payment against a ${selectedLinkedOrder.status} order.`);
        return;
      }
      if (r2(amt + discAmt) > selectedOrderRemainingDue + 0.01) {
        toast.error(
          `Collection (${formatBDT(r2(amt + discAmt))}) exceeds invoice ${selectedLinkedOrder.order_number} remaining due (${formatBDT(selectedOrderRemainingDue)}). Clear the order link to record as unallocated customer advance.`
        );
        return;
      }
    }

    // PAY-07: Rapid duplicate submission guard (10s window for identical customer/order/amount/method)
    if (!editingCollection?.id) {
      const normalizedCurMethod = normalizePaymentMethod(paymentMethod || "Cash");
      const recentStoredCols = getLocalData<Collection[]>(STORAGE_KEYS.COLLECTIONS, []);
      const nowMs = Date.now();
      const duplicateHit = recentStoredCols.find((c) => {
        if (!c || String(c.customer_id) !== String(customerId)) return false;
        if (String(c.order_id || "") !== String(orderId || "")) return false;
        if (Math.abs(r2(Number(c.amount || 0)) - amt) > 0.01) return false;
        if (normalizePaymentMethod(c.payment_method) !== normalizedCurMethod) return false;
        const createdMs = new Date(c.created_at || 0).getTime();
        return Number.isFinite(createdMs) && Math.abs(nowMs - createdMs) < 10_000;
      });
      if (duplicateHit) {
        toast.error(
          `Duplicate collection blocked: an identical payment (${formatBDT(amt)}) was already recorded seconds ago (${duplicateHit.collection_number || duplicateHit.id}).`
        );
        return;
      }
    }

    isSubmittingRef.current = true;
    setSaving(true);
    try {
      const isEditing = Boolean(editingCollection && editingCollection.id);
      if (isEditing && editingCollection?.id) {
        if (handoverLockInfo.locked || isCollectionLockedInLocalHandovers(editingCollection)) {
          toast.error("Cannot edit a collection that is locked in a submitted or verified cash handover.");
          return;
        }
        const liveLock = await checkCollectionLockedInHandoverLive(editingCollection.id, editingCollection);
        if (liveLock.locked) {
          setHandoverLockInfo({ locked: true, handoverNumber: liveLock.handoverNumber });
          toast.error(
            `Cannot edit collection${liveLock.handoverNumber ? ` (handover ${liveLock.handoverNumber})` : ""}: it is locked in a submitted or verified cash handover.`
          );
          return;
        }
      }
      if (!isEditing && !pendingColNumberRef.current) {
        pendingColNumberRef.current = generateCollectionNumber();
      }
      const colNum = editingCollection?.collection_number || pendingColNumberRef.current || generateCollectionNumber();
      const targetCustomer: Customer | undefined = customers.find((c: Customer) => c.id === customerId);
      const targetOrder: Order | undefined = allOrders.find((o: Order) => o.id === orderId);
      const colId = isEditing
        ? editingCollection!.id
        : generateUuid();

      const finalBank = isCheque ? bankName.trim() || null : null;
      const finalBranch = isCheque ? branchName.trim() || null : null;
      const finalChequeNo = isCheque ? chequeNo.trim() || null : null;
      const finalChequeDate = isCheque ? chequeDate || null : null;

      // Build readable note for customer statement & ledger: "Cheque No: #123456, City Bank"
      let chequeDesc = "";
      if (isCheque && finalChequeNo) {
        const bankDetails = [finalBank, finalBranch ? `${finalBranch} Br.` : ""].filter(Boolean).join(", ");
        chequeDesc = bankDetails ? `Cheque No: #${finalChequeNo}, ${bankDetails}` : `Cheque No: #${finalChequeNo}`;
      }

      let finalNote = notes.trim();
      if (chequeDesc) {
        finalNote = finalNote ? `${chequeDesc} · ${finalNote}` : chequeDesc;
      }
      if (discAmt > 0) {
        const discTag = `[Settlement Discount: ৳${discAmt} approved by ${profile?.full_name || "Admin"}: ${settlementReason.trim()}]`;
        finalNote = finalNote ? `${finalNote} · ${discTag}` : discTag;
      }

      // Calculate exact signed balance snapshot for receipt from master ledger (preserves negative Advance Deposits)
      let prevDueCalc = 0;
      let remDueCalc = 0;
      if (targetCustomer?.id) {
        const balanceBefore = getCustomerCurrentBalance(targetCustomer.id, {
          orders: allOrders,
          excludeCollectionId: isEditing ? editingCollection?.id : undefined,
        });
        prevDueCalc = balanceBefore.balance;

        if (discAmt > 0 && discAmt > Math.max(0, r2(prevDueCalc - amt))) {
          toast.error("Settlement discount cannot exceed the remaining balance");
          setSaving(false);
          return;
        }

        // Exact signed post-collection balance (negative = Advance Deposit, positive = Remaining Due)
        remDueCalc = r2(prevDueCalc - amt - discAmt);
      }

      const normalizedColIso = parseDhakaDateTimeToIso(collectionDate);
      const cleanBaseNote = String(finalNote || "").replace(/\s*\[SETTLEMENT_DISCOUNT:[^\]]*\]/gi, "").trim();
      const settlementReasonClean = discAmt > 0 && isUserAdmin ? settlementReason.trim() : "";
      const fallbackTaggedNote =
        discAmt > 0 && isUserAdmin
          ? `${cleanBaseNote ? `${cleanBaseNote} ` : ""}[SETTLEMENT_DISCOUNT:${discAmt}${settlementReasonClean ? `|${settlementReasonClean}` : ""}]`
          : cleanBaseNote;

      // 1. Persist collection to Supabase FIRST before mutating local caches, customer dues, or parent orders (CALC-07, CALC-08)
      //    Note: Settlement Discount is NEVER inserted into cash `expenses` (prevents Cash Book/Balance Sheet distortion & edit duplication).
      const cleanColPayload = sanitizeCollectionPayload(
        {
          id: colId,
          collection_number: colNum,
          customer_id: customerId,
          order_id: orderId || null,
          amount: amt,
          settlement_discount: discAmt > 0 && isUserAdmin ? discAmt : 0,
          settlement_reason: settlementReasonClean || null,
          payment_method: paymentMethod || "Cash",
          collection_date: normalizedColIso,
          collected_by: isValidUuid(profile?.id) ? profile?.id : null,
          notes: cleanBaseNote || null,
        },
        !isEditing
      );

      let savedColId = colId;
      let rpcHandledBalances = false;
      let rpcSignedDue: number | null = null;
      let rpcOldSignedDue: number | null = null;
      let rpcOrderPaid: number | null = null;
      let rpcOrderDue: number | null = null;
      let rpcOrderPayStatus: string | null = null;
      let saveErr: any = null;
      const normalizedMethod = normalizePaymentMethod(paymentMethod || "Cash");
      const colDateKey = getDhakaDateKey(normalizedColIso) || getDhakaTodayDateKey();

      if (isEditing) {
        // Prefer atomic Postgres RPC (updates collection + rebalances old/new orders & old/new customers in 1 transaction)
        const { data: rpcData, error: rpcErr } = await supabase.rpc("update_collection_atomic", {
          p_collection_id: colId,
          p_payload: {
            customer_id: customerId,
            order_id: orderId || null,
            amount: amt,
            settlement_discount: discAmt > 0 && isUserAdmin ? discAmt : 0,
            settlement_reason: settlementReasonClean || null,
            payment_method: normalizedMethod,
            collection_date: colDateKey,
            notes: cleanBaseNote || null,
          },
        });
        if (!rpcErr && rpcData) {
          rpcHandledBalances = true;
          savedColId = String((rpcData as any)?.collection?.id || colId);
          if ((rpcData as any)?.customer_signed_due != null) {
            rpcSignedDue = Number((rpcData as any).customer_signed_due);
          }
          if ((rpcData as any)?.old_customer_signed_due != null) {
            rpcOldSignedDue = Number((rpcData as any).old_customer_signed_due);
          }
          if ((rpcData as any)?.order_paid_amount != null) {
            rpcOrderPaid = Number((rpcData as any).order_paid_amount);
          }
          if ((rpcData as any)?.order_due_amount != null) {
            rpcOrderDue = Number((rpcData as any).order_due_amount);
          }
          if ((rpcData as any)?.order_payment_status) {
            rpcOrderPayStatus = String((rpcData as any).order_payment_status);
          }
        } else if (rpcErr && !isRpcMissingError(rpcErr)) {
          saveErr = rpcErr;
        } else {
          // Fallback only if RPC is not deployed on this DB
          const res = await supabase.from("collections").update(cleanColPayload).eq("id", colId).select("id");
          saveErr = res.error;
          let updatedRows = res.data;
          if (
            saveErr &&
            (saveErr.code === "PGRST204" ||
              String(saveErr.message || "").includes("settlement_discount") ||
              String(saveErr.message || "").includes("settlement_reason"))
          ) {
            const { settlement_discount: _sd, settlement_reason: _sr, ...legacyPayload } = cleanColPayload;
            const retry = await supabase
              .from("collections")
              .update({ ...legacyPayload, notes: fallbackTaggedNote || null })
              .eq("id", colId)
              .select("id");
            saveErr = retry.error;
            updatedRows = retry.data;
          }
          if (!saveErr && (!Array.isArray(updatedRows) || updatedRows.length === 0)) {
            saveErr = { message: "Update rejected by database permissions or record no longer exists (0 rows updated)." };
          }
        }
      } else {
        // PAY-04: Always prefer atomic `record_collection` RPC (including Admin settlement_discount!)
        let shouldDirectInsert = false;
        const { data: rpcData, error: rpcErr } = await supabase.rpc("record_collection", {
          p_collection_number: colNum,
          p_customer_id: customerId,
          p_order_id: orderId || null,
          p_amount: amt,
          p_payment_method: normalizedMethod,
          p_collection_date: colDateKey,
          p_collected_by: isValidUuid(profile?.id) ? profile?.id : null,
          p_notes: cleanBaseNote || "",
          p_settlement_discount: discAmt > 0 && isUserAdmin ? discAmt : 0,
          p_settlement_reason: settlementReasonClean || null,
        });
        const resolvedRpcId = (rpcData as any)?.collection?.id || (rpcData as any)?.id;
        if (!rpcErr && resolvedRpcId) {
          savedColId = String(resolvedRpcId);
          rpcHandledBalances = true;
          if ((rpcData as any)?.customer_signed_due != null) {
            rpcSignedDue = Number((rpcData as any).customer_signed_due);
          }
          if ((rpcData as any)?.order_paid_amount != null) {
            rpcOrderPaid = Number((rpcData as any).order_paid_amount);
          }
          if ((rpcData as any)?.order_due_amount != null) {
            rpcOrderDue = Number((rpcData as any).order_due_amount);
          }
          if ((rpcData as any)?.order_payment_status) {
            rpcOrderPayStatus = String((rpcData as any).order_payment_status);
          }
        } else if (rpcErr && isRpcMissingError(rpcErr)) {
          shouldDirectInsert = true;
        } else {
          // Do NOT fall back on network/timeout/permission errors (prevents duplicate inserts!)
          saveErr = rpcErr || { message: "No database confirmation returned from record_collection." };
        }

        if (shouldDirectInsert) {
          const res = await supabase.from("collections").insert(cleanColPayload).select("id").single();
          saveErr = res.error;
          let insertedId = (res.data as any)?.id;
          if (
            saveErr &&
            (saveErr.code === "PGRST204" ||
              String(saveErr.message || "").includes("settlement_discount") ||
              String(saveErr.message || "").includes("settlement_reason"))
          ) {
            const { settlement_discount: _sd, settlement_reason: _sr, ...legacyPayload } = cleanColPayload;
            const retry = await supabase
              .from("collections")
              .insert({ ...legacyPayload, notes: fallbackTaggedNote || null })
              .select("id")
              .single();
            saveErr = retry.error;
            insertedId = (retry.data as any)?.id;
          }
          if (!saveErr && insertedId) {
            savedColId = String(insertedId);
          }
        }
      }

      if (saveErr) {
        toast.error(
          (isEditing ? "Cloud collection update error: " : "Cloud collection record error: ") + saveErr.message
        );
        return;
      }

      // 2. Confirmed in Supabase: build synced local record (is_offline: false, _unsynced: false)
      const currentOfficerName = profile?.full_name || "Sales Officer";
      const collectionRecord: Collection = {
        id: savedColId,
        collection_number: colNum,
        customer_id: customerId,
        order_id: orderId || null,
        amount: amt,
        payment_method: (paymentMethod as any) || "Cash",
        collection_date: normalizedColIso,
        collected_by: profile?.id ?? null,
        collector_name: currentOfficerName,
        collected_by_name: currentOfficerName,
        collector: profile ? ({ id: profile.id, full_name: profile.full_name, email: profile.email } as any) : undefined,
        notes: cleanBaseNote || null,
        created_at: editingCollection?.created_at || new Date().toISOString(),
        bank_name: finalBank,
        branch_name: finalBranch,
        cheque_number: finalChequeNo,
        cheque_date: finalChequeDate,
        customer: targetCustomer,
        order: targetOrder,
        previous_due: prevDueCalc,
        remaining_due: remDueCalc,
        previousDue: prevDueCalc,
        remainingDue: remDueCalc,
        settlement_discount: discAmt > 0 && isUserAdmin ? discAmt : 0,
        ...(settlementReasonClean ? { settlement_reason: settlementReasonClean } : {}),
        ...(finalChequeNo ? { chequeNo: finalChequeNo, cheque_no: finalChequeNo } : {}),
        ...(finalBank ? { bankName: finalBank } : {}),
        ...(finalBranch ? { branchName: finalBranch } : {}),
        ...(finalChequeDate ? { chequeDate: finalChequeDate } : {}),
        _unsynced: false,
        _modifiedAt: Date.now(),
        is_offline: false,
      };

      const storedCols: Collection[] = getLocalData<Collection[]>(STORAGE_KEYS.COLLECTIONS, []);
      const existsInStoredCols = storedCols.some((c) => String(c.id) === String(savedColId));
      const nextCols: Collection[] =
        isEditing && existsInStoredCols
          ? storedCols.map((c) => (String(c.id) === String(savedColId) ? collectionRecord : c))
          : [collectionRecord, ...storedCols.filter((c) => String(c.id) !== String(savedColId))];
      saveCollections(nextCols);

      // 3. Apply authoritative RPC balance locally (never fire secondary client customers.update after RPC!)
      let updatedCustDue = 0;
      let updatedCustStatus: "Clear" | "Partial" | "Overdue" = "Clear";
      const secondaryErrors: string[] = [];
      if (targetCustomer?.id) {
        if (rpcHandledBalances && rpcSignedDue != null) {
          const applied = applyAuthoritativeCustomerBalance(targetCustomer.id, rpcSignedDue);
          updatedCustDue = applied.currentDue;
          updatedCustStatus = applied.dueStatus;
        } else {
          const syncRes = updateCustomerBalance(targetCustomer.id, allOrders, nextCols, { skipRemoteSync: true });
          updatedCustDue = syncRes.currentDue;
          updatedCustStatus = syncRes.dueStatus as any;
          if (!rpcHandledBalances) {
            const cleanCustUpdate = sanitizeCustomerPayload({
              current_due: updatedCustDue,
              due_status: updatedCustStatus,
              updated_at: new Date().toISOString(),
            });
            const { error: custUpdErr } = await supabase.from("customers").update(cleanCustUpdate).eq("id", targetCustomer.id);
            if (custUpdErr) secondaryErrors.push(`customer due sync: ${custUpdErr.message}`);
          }
        }
      }
      if (isEditing && editingCollection?.customer_id && editingCollection.customer_id !== targetCustomer?.id) {
        if (rpcHandledBalances && rpcOldSignedDue != null) {
          applyAuthoritativeCustomerBalance(editingCollection.customer_id, rpcOldSignedDue);
        } else {
          const oldCustSync = updateCustomerBalance(editingCollection.customer_id, allOrders, nextCols, { skipRemoteSync: true });
          if (!rpcHandledBalances) {
            const { error: oldCustErr } = await supabase
              .from("customers")
              .update(
                sanitizeCustomerPayload({
                  current_due: oldCustSync.currentDue,
                  due_status: oldCustSync.dueStatus,
                  updated_at: new Date().toISOString(),
                })
              )
              .eq("id", editingCollection.customer_id);
            if (oldCustErr) secondaryErrors.push(`previous customer sync: ${oldCustErr.message}`);
          }
        }
      }
      refreshCustomers();

      // 4. Update linked order paid/due/payment_status INCLUDING settlement discount credit (CALC-07)
      const storedOrds: Order[] = getOrders();
      const previousCredit = isEditing
        ? r2(Number(editingCollection?.amount || 0) + getEffectiveSettlementDiscount(editingCollection))
        : 0;
      const currentCredit = r2(Number(amt) + (discAmt > 0 && isUserAdmin ? discAmt : 0));
      const previousOrderId = isEditing ? String(editingCollection?.order_id || "").trim() : "";
      const currentOrderId = targetOrder ? String(targetOrder.id).trim() : "";

      let nextOrds: Order[] = [...storedOrds];

      // Revert previous order if order link was changed or removed
      if (previousOrderId && previousOrderId !== currentOrderId) {
        const oldOrder = storedOrds.find((o) => String(o.id) === previousOrderId);
        if (oldOrder) {
          const revertedPaid = Math.max(0, r2((Number(oldOrder.paid_amount) || 0) - previousCredit));
          const totalAmt = Number(oldOrder.total_amount || 0);
          const revertedDue = Math.max(0, r2(totalAmt - revertedPaid));
          const revertedStatus = revertedDue <= 0 && totalAmt > 0 ? "Paid" : revertedPaid > 0 ? "Partial" : "Unpaid";
          nextOrds = nextOrds.map((o) =>
            String(o.id) === previousOrderId
              ? { ...o, paid_amount: revertedPaid, due_amount: revertedDue, payment_status: revertedStatus as any }
              : o
          );
          if (!rpcHandledBalances) {
            const { error: oldOrdErr } = await supabase
              .from("orders")
              .update(
                sanitizeOrderPayload({
                  paid_amount: revertedPaid,
                  due_amount: revertedDue,
                  payment_status: revertedStatus,
                  updated_at: new Date().toISOString(),
                })
              )
              .eq("id", previousOrderId);
            if (oldOrdErr) secondaryErrors.push(`previous order sync: ${oldOrdErr.message}`);
          }
        }
      }

      if (targetOrder) {
        const previousCreditForThisOrder = isEditing && previousOrderId === currentOrderId ? previousCredit : 0;
        const difference = r2(currentCredit - previousCreditForThisOrder);
        const totalAmt = Number(targetOrder.total_amount || 0);
        const newPaid =
          rpcHandledBalances && rpcOrderPaid != null
            ? Math.max(0, r2(rpcOrderPaid))
            : Math.min(totalAmt > 0 ? totalAmt : Number.MAX_SAFE_INTEGER, Math.max(0, r2((Number(targetOrder.paid_amount) || 0) + difference)));
        const newDue =
          rpcHandledBalances && rpcOrderDue != null
            ? Math.max(0, r2(rpcOrderDue))
            : Math.max(0, r2(totalAmt - newPaid));
        const newStatus =
          rpcHandledBalances && rpcOrderPayStatus
            ? rpcOrderPayStatus
            : newDue <= 0.01 && totalAmt > 0
            ? "Paid"
            : newPaid > 0
            ? "Partial"
            : "Unpaid";

        const patchedTargetOrder: Order = {
          ...targetOrder,
          paid_amount: newPaid,
          paidAmount: newPaid,
          due_amount: newDue,
          dueAmount: newDue,
          payment_status: newStatus as any,
        };
        nextOrds = upsertOrderInList(nextOrds, patchedTargetOrder);

        if (!rpcHandledBalances) {
          const { error: ordErr } = await supabase
            .from("orders")
            .update(
              sanitizeOrderPayload({
                paid_amount: newPaid,
                due_amount: newDue,
                payment_status: newStatus,
                updated_at: new Date().toISOString(),
              })
            )
            .eq("id", targetOrder.id);
          if (ordErr) secondaryErrors.push(`order balance sync: ${ordErr.message}`);
        }
      }

      if (targetOrder || (previousOrderId && previousOrderId !== currentOrderId)) {
        saveOrders(nextOrds);
      }

      dispatchGlobalStateUpdate({ customerId: targetCustomer?.id, type: isEditing ? "collection_updated" : "collection_created" });

      if (secondaryErrors.length > 0) {
        toast.warning(`Collection saved, but background balance sync reported an issue (${secondaryErrors.join("; ")}). Refreshing data is recommended.`);
      } else {
        toast.success(isEditing ? (t("updated") || "Collection updated successfully") : (t("created") || "Collection recorded successfully"));
      }
      isDirtyRef.current = false;
      pendingColNumberRef.current = null;
      onSaved?.(collectionRecord);
      onClose();
    } catch (e: any) {
      toast.error(e.message || "Failed to record collection");
    } finally {
      isSubmittingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title={editingCollection ? "Edit Cash & Cheque Collection" : "Cash & Cheque Collection"} size="md">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          handleSave(e);
        }}
      >
        {/* Customer Select */}
        <div className="space-y-1.5">
          <Label>{t("selectCustomer")}</Label>
          <Select value={customerId} onChange={(e) => { isDirtyRef.current = true; setCustomerId(e.target.value); }}>
            <option value="">— Select Outlet / Customer —</option>
            {customers.map((c: Customer) => {
              const partyCode = (c.party_code || (c as any).partyCode || (c as any).code || "").trim();
              const outletName = (c.outlet_name || (c as any).outletName || c.name || "").trim();
              const area = (c.area || c.city || (c.territory as any)?.name || "").trim();
              const phone = (c.phone || "").trim();
              const details = [partyCode, area || phone].filter(Boolean).join(" - ");
              const label = details ? `${outletName} (${details})` : outletName;
              return (
                <option key={c.id} value={c.id}>
                  {label}
                </option>
              );
            })}
          </Select>

          {/* Live Signed Account Status (Current Due or Advance Deposit) from Master Ledger */}
          {selectedCustomer && (
            <div className="flex items-center justify-between rounded-md border border-border/60 bg-muted/40 px-3 py-1.5 text-xs">
              <span className="text-muted-foreground font-medium">
                {selectedCustomerSignedBalance < 0
                  ? (isBengaliMode() ? "বর্তমান অগ্রিম জমা" : "Current Advance Deposit")
                  : (t("currentDue" as string) || "Current Due")}
              </span>
              <Badge
                variant={
                  selectedCustomerSignedBalance > 0
                    ? "destructive"
                    : selectedCustomerSignedBalance < 0
                    ? "success"
                    : "secondary"
                }
                className="font-semibold text-xs px-2 py-0.5"
              >
                {selectedCustomerSignedBalance < 0
                  ? `Advance: ${formatBDT(selectedCustomerAdvance)}`
                  : formatBDT(selectedCustomerDue)}
              </Badge>
            </div>
          )}
        </div>

        {/* Order Select (optional) */}
        <div className="space-y-1.5">
          <Label>{t("orderNumber" as string) || "Order (optional)"}</Label>
          <Select value={orderId} onChange={(e) => { isDirtyRef.current = true; setOrderId(e.target.value); }}>
            <option value="">— Link to specific order (optional) —</option>
            {allOrders
              .filter(
                (o: Order) =>
                  o.customer_id === customerId &&
                  (!isExcludedOrderStatus(o.status) || String(o.id) === String(orderId))
              )
              .map((o: Order) => (
                <option key={o.id} value={o.id}>
                  {o.order_number} (Due: {formatBDT(o.due_amount)})
                </option>
              ))}
          </Select>
        </div>

        {/* PAY-03: Block over-collection against a specific linked order */}
        {isOrderOverCollection && selectedLinkedOrder && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive space-y-2 animate-in fade-in">
            <p className="font-medium">
              Amount + discount ({formatBDT(r2(numericAmount + activeSettlementDisc))}) exceeds invoice{" "}
              <span className="font-semibold">{selectedLinkedOrder.order_number}</span> remaining due (
              {formatBDT(selectedOrderRemainingDue)}).
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 text-xs border-destructive/40 text-destructive hover:bg-destructive/10"
              onClick={() => {
                isDirtyRef.current = true;
                setOrderId("");
              }}
            >
              Unlink Invoice & Record as Unallocated Customer Advance
            </Button>
          </div>
        )}

        {/* Amount and Payment Method */}
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label>{t("amount")}</Label>
            <Input
              type="number"
              value={amount}
              onChange={(e) => { isDirtyRef.current = true; setAmount(e.target.value); }}
              placeholder="0.00"
            />
          </div>
          <div className="space-y-1.5">
            <Label>{t("paymentMethod")}</Label>
            <Select
              value={paymentMethod}
              onChange={(e) => { isDirtyRef.current = true; setPaymentMethod(e.target.value); }}
            >
              {PAYMENT_METHODS.map((m: string) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </Select>
          </div>
        </div>

        {/* Real-time Advance Deposit Credit Notice */}
        {isOverCollection && (
          <div className="rounded-md border border-emerald-500/30 bg-emerald-50 dark:bg-emerald-950/20 p-2.5 text-xs text-emerald-800 dark:text-emerald-300 flex items-start gap-2 animate-in fade-in">
            <Info className="h-4 w-4 shrink-0 mt-0.5 text-emerald-600 dark:text-emerald-400" />
            <p>
              {selectedCustomerSignedBalance < 0
                ? isBengaliMode()
                  ? `বিজ্ঞপ্তি: গ্রাহকের ইতিমধ্যে ${formatBDT(selectedCustomerAdvance)} অগ্রিম জমা রয়েছে। এই আদায়ের পর মোট অগ্রিম জমা হবে ${formatBDT(resultingAdvanceAmount)}।`
                  : `Note: Customer already holds ${formatBDT(selectedCustomerAdvance)} Advance Deposit. Total Advance Deposit after this collection will be ${formatBDT(resultingAdvanceAmount)}.`
                : isBengaliMode()
                  ? `বিজ্ঞপ্তি: প্রবেশ করানো পরিমাণ মোট বকেয়ার (${formatBDT(selectedCustomerDue)}) চেয়ে বেশি। অবশিষ্ট ${formatBDT(resultingAdvanceAmount)} টাকা অগ্রিম জমা হিসেবে ক্রেডিট হবে।`
                  : `Note: Entered amount exceeds total due (${formatBDT(selectedCustomerDue)}). Remaining ${formatBDT(resultingAdvanceAmount)} will be credited as Advance Deposit.`}
            </p>
          </div>
        )}

        {/* Dynamic Cheque Details Sub-form */}
        {isCheque && (
          <div className="rounded-lg border border-primary/20 bg-primary/5 p-3.5 space-y-3 transition-all animate-in fade-in">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-primary">
              <CreditCard className="h-4 w-4" />
              <span>Cheque Information</span>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label className="text-xs font-medium">Cheque Number *</Label>
                <Input
                  value={chequeNo}
                  onChange={(e) => { isDirtyRef.current = true; setChequeNo(e.target.value); }}
                  placeholder="e.g. 123456"
                  required
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium">Bank Name</Label>
                <Input
                  list="modal-bank-options"
                  value={bankName}
                  onChange={(e) => { isDirtyRef.current = true; setBankName(e.target.value); }}
                  placeholder="e.g. City Bank, IBBL..."
                />
                <datalist id="modal-bank-options">
                  {BANGLADESH_BANKS.map((b: string) => (
                    <option key={b} value={b} />
                  ))}
                </datalist>
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium">Branch Name</Label>
                <Input
                  value={branchName}
                  onChange={(e) => { isDirtyRef.current = true; setBranchName(e.target.value); }}
                  placeholder="e.g. Motijheel Branch"
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-medium">Cheque Date</Label>
                <Input
                  type="date"
                  value={chequeDate}
                  onChange={(e) => { isDirtyRef.current = true; setChequeDate(e.target.value); }}
                />
              </div>
            </div>
          </div>
        )}

        {/* Admin-only Settlement Waiver / Discount Section (BUG-015) */}
        {isUserAdmin && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 space-y-2.5 transition-all">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-700 dark:text-amber-400">
                <ShieldCheck className="h-4 w-4" />
                <span>Authorized Settlement Discount / Waiver (Admin Only)</span>
              </div>
              <label className="flex items-center gap-1.5 text-xs font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={enableSettlementDiscount}
                  onChange={(e) => {
                    isDirtyRef.current = true;
                    setEnableSettlementDiscount(e.target.checked);
                    if (!e.target.checked) {
                      setSettlementDiscount("");
                      setSettlementReason("");
                    }
                  }}
                  className="rounded border-border"
                />
                <span className="text-muted-foreground">Enable</span>
              </label>
            </div>

            {enableSettlementDiscount && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1 animate-in fade-in">
                <div className="space-y-1">
                  <Label className="text-xs font-medium">Discount Amount (৳)</Label>
                  <Input
                    type="number"
                    value={settlementDiscount}
                    onChange={(e) => { isDirtyRef.current = true; setSettlementDiscount(e.target.value); }}
                    placeholder="0.00"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs font-medium">Approval Reason *</Label>
                  <Input
                    value={settlementReason}
                    onChange={(e) => { isDirtyRef.current = true; setSettlementReason(e.target.value); }}
                    placeholder="e.g. Prompt settlement waiver approved by Admin"
                    required
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Date */}
        <div className="space-y-1.5">
          <Label>{t("date")}</Label>
          <Input
            type="datetime-local"
            value={collectionDate}
            onChange={(e) => { isDirtyRef.current = true; setCollectionDate(e.target.value); }}
          />
        </div>

        {/* Notes */}
        <div className="space-y-1.5">
          <Label>{t("notes")}</Label>
          <Textarea
            value={notes}
            onChange={(e) => { isDirtyRef.current = true; setNotes(e.target.value); }}
            rows={2}
            placeholder="Remarks, money receipt number, deposit details, etc."
          />
        </div>

        {handoverLockInfo.locked && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
            This collection is locked in a submitted or verified cash handover
            {handoverLockInfo.handoverNumber ? ` (${handoverLockInfo.handoverNumber})` : ""} and cannot be edited.
          </div>
        )}

        <div className="sticky bottom-0 z-20 -mx-4 sm:-mx-6 -mb-4 sm:-mb-6 mt-6 px-4 sm:px-6 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-card/95 backdrop-blur-md border-t flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            {t("cancel")}
          </Button>
          <Button type="submit" disabled={saving || handoverLockInfo.locked || isOrderOverCollection}>
            {saving && <Loader2 className="h-4 w-4 animate-spin mr-1.5" />}
            {t("save")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export { CashCollectionModal as AddCollectionModal };
export default CashCollectionModal;
