import { useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import { supabase } from "@/lib/supabase";
import { sanitizeSupplierPayload, executeWithSchemaResilience, validateUploadFile } from "@/lib/payloadSanitizer";
import { getDhakaTodayDateKey } from "@/lib/utils";
import {
  exportProcurementBackupData,
  restoreProcurementBackupData,
  getSuppliers,
  getPurchaseInvoices,
  getSupplierPayments,
  getProcurementAuditLogs,
} from "@/utils/localStore";
import {
  Download,
  Upload,
  Database,
  CheckCircle2,
  AlertTriangle,
  FileJson,
  Building2,
  Receipt,
  DollarSign,
  History,
  Loader2,
} from "lucide-react";
import { toast } from "sonner";
import { exportJsonBackup } from "@/lib/export";

const MAX_BACKUP_FILE_BYTES = 5 * 1024 * 1024; // [API-08] 5 MB strict upload safety limit
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * [FILE-05] Validates required columns, duplicate IDs, and finite numeric fields across
 * suppliers, purchase_invoices, and supplier_payments before any restore is permitted.
 */
function validateProcurementBackupPayload(parsed: Record<string, any>): string | null {
  const missingTables: string[] = [];
  if (!Array.isArray(parsed.suppliers)) missingTables.push("suppliers");
  if (!Array.isArray(parsed.purchase_invoices)) missingTables.push("purchase_invoices");
  if (!Array.isArray(parsed.supplier_payments)) missingTables.push("supplier_payments");
  if (missingTables.length > 0) {
    return `Incomplete procurement backup snapshot. Required tables missing: ${missingTables.join(", ")}. Please upload a complete backup export.`;
  }

  const checkUniqueIds = (rows: any[], tableLabel: string): string | null => {
    const seen = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        return `${tableLabel} row #${i + 1} is malformed.`;
      }
      const id = String(row.id || "").trim();
      if (!id) {
        return `${tableLabel} row #${i + 1} is missing required column "id".`;
      }
      if (seen.has(id)) {
        return `Duplicate ID "${id}" detected in ${tableLabel} (row #${i + 1}).`;
      }
      seen.add(id);
    }
    return null;
  };

  const dupErr =
    checkUniqueIds(parsed.suppliers, "suppliers") ||
    checkUniqueIds(parsed.purchase_invoices, "purchase_invoices") ||
    checkUniqueIds(parsed.supplier_payments, "supplier_payments");
  if (dupErr) return dupErr;

  // Validate required columns & numeric fields on suppliers
  for (let i = 0; i < parsed.suppliers.length; i++) {
    const s = parsed.suppliers[i];
    if (!String(s.name || "").trim()) {
      return `Supplier row #${i + 1} is missing required column "name".`;
    }
    if (s.opening_balance !== undefined && s.opening_balance !== null && !Number.isFinite(Number(s.opening_balance))) {
      return `Supplier "${s.name}" has an invalid numeric opening_balance.`;
    }
  }

  // Validate required columns & numeric fields on purchase_invoices
  for (let i = 0; i < parsed.purchase_invoices.length; i++) {
    const inv = parsed.purchase_invoices[i];
    const invNo = String(inv.invoice_number || inv.chalan_number || "").trim();
    if (!invNo || !String(inv.supplier_id || "").trim()) {
      return `Purchase invoice row #${i + 1} is missing required invoice_number or supplier_id.`;
    }
    const total = Number(inv.total_amount);
    const paid = Number(inv.paid_amount ?? 0);
    if (!Number.isFinite(total) || total < 0 || !Number.isFinite(paid) || paid < 0) {
      return `Purchase invoice "${invNo}" contains invalid numeric amounts.`;
    }
    if (Array.isArray(inv.items)) {
      for (let j = 0; j < inv.items.length; j++) {
        const it = inv.items[j];
        const qty = Number(it?.quantity);
        const rate = Number(it?.purchase_rate ?? it?.unit_price ?? 0);
        if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(rate) || rate < 0) {
          return `Purchase invoice "${invNo}" line #${j + 1} has invalid quantity or rate.`;
        }
      }
    }
  }

  // Validate required columns & numeric fields on supplier_payments
  for (let i = 0; i < parsed.supplier_payments.length; i++) {
    const pay = parsed.supplier_payments[i];
    if (!String(pay.supplier_id || "").trim()) {
      return `Supplier payment row #${i + 1} is missing required column "supplier_id".`;
    }
    const amt = Number(pay.amount);
    if (!Number.isFinite(amt) || amt < 0) {
      return `Supplier payment row #${i + 1} contains an invalid numeric amount.`;
    }
  }

  return null;
}

function sanitizeParsedJsonValue(val: unknown, depth = 0): unknown {
  if (depth > 20 || val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeParsedJsonValue(item, depth + 1));
  }
  const cleanObj: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(val as Record<string, unknown>)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) continue;
    cleanObj[key] = sanitizeParsedJsonValue(v, depth + 1);
  }
  return cleanObj;
}

export interface ProcurementBackupModalProps {
  open: boolean;
  onClose: () => void;
  onRestoreSuccess?: () => void;
}

export function ProcurementBackupModal({
  open,
  onClose,
  onRestoreSuccess,
}: ProcurementBackupModalProps) {
  const { profile, user } = useAuth();
  const { isFinancialAuditor } = resolveVerifiedRole(profile, user);
  const authenticatedActor =
    String(profile?.full_name || profile?.email || user?.email || "").trim() || "Authenticated User";

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [parsedBackup, setParsedBackup] = useState<any | null>(null);
  const [fileError, setFileError] = useState<string>("");
  const [restoring, setRestoring] = useState<boolean>(false);

  // Current system stats
  const suppliers = getSuppliers();
  const invoices = getPurchaseInvoices();
  const payments = getSupplierPayments();
  const auditLogs = getProcurementAuditLogs();

  async function handleDownloadBackup() {
    try {
      const data = exportProcurementBackupData();
      const jsonStr = JSON.stringify(data, null, 2);
      const dateStr = getDhakaTodayDateKey();
      await exportJsonBackup(`procurement_backup_${dateStr}.json`, jsonStr);

      toast.success("Procurement dataset backup (JSON) prepared successfully.");
    } catch (err: any) {
      toast.error(err?.message || "Failed to generate backup file");
    }
  }

  function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    setFileError("");
    setParsedBackup(null);

    if (!file) {
      setSelectedFile(null);
      return;
    }

    // [API-08] Validate MIME type, extension, non-empty content, and <= 5 MB file size
    const uploadCheck = validateUploadFile(file, {
      maxBytes: MAX_BACKUP_FILE_BYTES,
      allowedExtensions: ["json"],
      allowedMimeTypes: ["application/json", "text/json", "text/plain"],
    });
    if (!uploadCheck.valid) {
      setFileError(uploadCheck.error || "Please select a valid JSON backup file (<= 5 MB).");
      return;
    }

    setSelectedFile(file);

    const reader = new FileReader();
    reader.onerror = () => {
      setFileError("Failed to read the selected backup file. Please try again.");
      setParsedBackup(null);
    };
    reader.onload = (event) => {
      try {
        const text = event.target?.result as string;
        const rawParsed = JSON.parse(text);
        const parsed = sanitizeParsedJsonValue(rawParsed) as Record<string, any>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Invalid backup structure: expected a JSON object.");
        }

        // [FILE-01 & FILE-05] Require complete snapshot, required columns, unique IDs, and valid numeric types
        const validationError = validateProcurementBackupPayload(parsed);
        if (validationError) {
          throw new Error(validationError);
        }
        setParsedBackup(parsed);
      } catch (err: any) {
        setFileError(err?.message || "Failed to parse JSON file. The file may be corrupt.");
      }
    };
    reader.readAsText(file);
  }

  /**
   * Reconciles genuinely missing suppliers, chalans, and payments to Supabase via atomic RPCs
   * (`create_purchase_invoice_atomic` / `record_supplier_payment_atomic`) instead of raw unguarded
   * table upserts that would desynchronize warehouse stock and cash-flow expenses.
   */
  async function syncMissingRestoredRecordsAtomically(backupData: any): Promise<number> {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return 0;
    }
    let syncedCount = 0;

    // 1. Upsert missing suppliers first so FK references resolve cleanly
    const [remoteSupRes, remoteInvRes, remotePayRes] = await Promise.all([
      supabase.from("suppliers").select("id"),
      supabase.from("purchase_invoices").select("id"),
      supabase.from("supplier_payments").select("id"),
    ]);

    if (remoteSupRes.error || remoteInvRes.error || remotePayRes.error) {
      return 0;
    }

    const remoteSupIds = new Set((remoteSupRes.data || []).map((r: any) => String(r.id)));
    const remoteInvIds = new Set((remoteInvRes.data || []).map((r: any) => String(r.id)));
    const remotePayIds = new Set((remotePayRes.data || []).map((r: any) => String(r.id)));

    for (const sup of Array.isArray(backupData.suppliers) ? backupData.suppliers : []) {
      if (!sup?.id || remoteSupIds.has(String(sup.id))) continue;
      const cleanSup = sanitizeSupplierPayload(sup, true);
      const { error } = await executeWithSchemaResilience("suppliers", cleanSup, (p) =>
        supabase.from("suppliers").upsert(p, { onConflict: "id" }),
      );
      if (!error) {
        remoteSupIds.add(String(sup.id));
        syncedCount++;
      }
    }

    // 2. Restore missing purchase invoices via `create_purchase_invoice_atomic` (updates warehouse stock + stock_transactions atomically)
    for (const inv of Array.isArray(backupData.purchase_invoices) ? backupData.purchase_invoices : []) {
      if (!inv?.id || remoteInvIds.has(String(inv.id))) continue;
      if (!Array.isArray(inv.items) || inv.items.length === 0) continue;
      const { error } = await supabase.rpc("create_purchase_invoice_atomic", {
        p_invoice: {
          id: inv.id,
          invoice_number: inv.invoice_number,
          chalan_number: inv.chalan_number || inv.invoice_number,
          supplier_id: inv.supplier_id,
          supplier_name: inv.supplier_name,
          invoice_date: inv.invoice_date,
          warehouse: inv.warehouse || "Main",
          total_amount: inv.total_amount,
          paid_amount: 0, // Payments are reconciled explicitly in step 3 to prevent double-recording
          items: inv.items,
          notes: inv.notes || null,
        },
      });
      if (!error) {
        remoteInvIds.add(String(inv.id));
        syncedCount++;
      }
    }

    // 3. Restore missing supplier payments via `record_supplier_payment_atomic` (creates linked cash-flow expense atomically)
    for (const pay of Array.isArray(backupData.supplier_payments) ? backupData.supplier_payments : []) {
      if (!pay?.id || remotePayIds.has(String(pay.id))) continue;
      const { error } = await supabase.rpc("record_supplier_payment_atomic", {
        p_payment: {
          id: pay.id,
          payment_number: pay.payment_number,
          reference_no: pay.reference_no || pay.payment_number,
          supplier_id: pay.supplier_id,
          supplier_name: pay.supplier_name,
          payment_date: pay.payment_date,
          amount: pay.amount,
          payment_method: pay.payment_method || pay.payment_mode || "cash",
          payment_type: pay.payment_type || "Payment",
          payment_mode: pay.payment_mode || "Cash",
          invoice_id: pay.invoice_id || pay.chalan_id || null,
          bank_name: pay.bank_name || null,
          cheque_no: pay.cheque_no || null,
          cheque_date: pay.cheque_date || null,
          transaction_id: pay.transaction_id || null,
          reason: pay.reason || null,
          notes: pay.notes || null,
        },
      });
      if (!error) {
        remotePayIds.add(String(pay.id));
        syncedCount++;
      }
    }

    return syncedCount;
  }

  async function handleConfirmRestore() {
    if (!parsedBackup || restoring) return;

    if (!isFinancialAuditor) {
      toast.error("Access Denied: Only Managers, Accountants, or Super Admins can restore procurement backups.");
      return;
    }

    if (!window.confirm("Restore dataset from this backup file? Existing balances, warehouse stock, and supplier payment expenses will be reconciled atomically.")) {
      return;
    }

    setRestoring(true);
    try {
      const result = restoreProcurementBackupData(parsedBackup, {
        actorName: authenticatedActor,
        requireCompleteSnapshot: true,
      });
      if (!result.success) {
        toast.error(result.message);
        return;
      }

      // Best-effort atomic RPC reconciliation for any records missing from Supabase cloud
      let cloudSynced = 0;
      try {
        cloudSynced = await syncMissingRestoredRecordsAtomically(parsedBackup);
      } catch (syncErr) {
        console.warn("[ProcurementBackup] Cloud atomic reconciliation notice:", syncErr);
      }

      toast.success(
        cloudSynced > 0
          ? `${result.message} (${cloudSynced} missing record(s) reconciled atomically with cloud).`
          : result.message,
      );
      onRestoreSuccess?.();
      onClose();
    } catch (err: any) {
      toast.error(err?.message || "Restore operation failed");
    } finally {
      setRestoring(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} title="Procurement Data Backup & Restore" size="md">
      <div className="space-y-4">
        {/* Current Dataset Overview */}
        <div className="bg-muted/40 p-3 rounded-lg border">
          <div className="text-xs font-semibold text-muted-foreground mb-2 flex items-center gap-1.5">
            <Database className="h-3.5 w-3.5 text-primary" />
            Current Live Procurement Dataset
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-xs">
            <div className="bg-background p-2 rounded border">
              <div className="text-muted-foreground flex items-center justify-center gap-1">
                <Building2 className="h-3 w-3" /> Suppliers
              </div>
              <div className="font-mono font-bold text-foreground text-sm mt-0.5">{suppliers.length}</div>
            </div>
            <div className="bg-background p-2 rounded border">
              <div className="text-muted-foreground flex items-center justify-center gap-1">
                <Receipt className="h-3 w-3" /> Chalans
              </div>
              <div className="font-mono font-bold text-foreground text-sm mt-0.5">{invoices.length}</div>
            </div>
            <div className="bg-background p-2 rounded border">
              <div className="text-muted-foreground flex items-center justify-center gap-1">
                <DollarSign className="h-3 w-3" /> Payments/DN
              </div>
              <div className="font-mono font-bold text-foreground text-sm mt-0.5">{payments.length}</div>
            </div>
            <div className="bg-background p-2 rounded border">
              <div className="text-muted-foreground flex items-center justify-center gap-1">
                <History className="h-3 w-3" /> Audit Logs
              </div>
              <div className="font-mono font-bold text-foreground text-sm mt-0.5">{auditLogs.length}</div>
            </div>
          </div>
        </div>

        {/* SECTION 1: DOWNLOAD BACKUP */}
        <Card className="border">
          <CardContent className="p-4 space-y-2">
            <div className="flex items-center justify-between">
              <div>
                <h4 className="font-semibold text-sm flex items-center gap-1.5 text-foreground">
                  <Download className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  Backup Data (JSON)
                </h4>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Export an offline JSON snapshot of all procurement suppliers, chalans, payments, and audit history.
                </p>
              </div>
              <Button
                size="sm"
                onClick={handleDownloadBackup}
                className="gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white shrink-0 ml-3"
              >
                <Download className="h-4 w-4" /> Download JSON
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* SECTION 2: RESTORE DATA */}
        <Card className="border">
          <CardContent className="p-4 space-y-3">
            <div>
              <h4 className="font-semibold text-sm flex items-center gap-1.5 text-foreground">
                <Upload className="h-4 w-4 text-primary" />
                Restore Data from Backup
              </h4>
              <p className="text-xs text-muted-foreground mt-0.5">
                Upload a complete JSON backup snapshot (suppliers, chalans, and payments) to atomically restore records, warehouse stock, and expenses.
              </p>
            </div>

            {!isFinancialAuditor ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 dark:bg-amber-950/30 p-3 text-xs text-amber-800 dark:text-amber-200 flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                Only Managers, Accountants, or Super Admins can restore procurement backups.
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2">
                  <label className="flex-1 cursor-pointer">
                    <div className="border border-dashed rounded-lg p-3 text-center hover:bg-muted/30 transition-colors flex items-center justify-center gap-2 text-xs">
                      <FileJson className="h-4 w-4 text-primary" />
                      <span className="font-medium text-foreground">
                        {selectedFile ? selectedFile.name : "Select or drag complete .json backup file here"}
                      </span>
                    </div>
                    <input
                      type="file"
                      accept=".json,application/json"
                      onChange={handleFileChange}
                      className="hidden"
                    />
                  </label>
                </div>

                {fileError && (
                  <p className="text-xs text-destructive font-medium flex items-center gap-1">
                    <AlertTriangle className="h-3.5 w-3.5" /> {fileError}
                  </p>
                )}

                {/* Backup Preview Info */}
                {parsedBackup && (
                  <div className="p-3 bg-muted/30 rounded-lg border space-y-2 text-xs">
                    <div className="flex items-center justify-between text-muted-foreground font-medium">
                      <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="h-3.5 w-3.5" /> Valid Complete Backup Archive
                      </span>
                      <span>
                        {parsedBackup.exported_at ? new Date(parsedBackup.exported_at).toLocaleString() : "Unknown date"}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-2 text-center">
                      <div className="bg-background p-1.5 rounded border">
                        <span className="text-[11px] text-muted-foreground block">Suppliers:</span>
                        <span className="font-mono font-bold">{parsedBackup.suppliers?.length || 0}</span>
                      </div>
                      <div className="bg-background p-1.5 rounded border">
                        <span className="text-[11px] text-muted-foreground block">Chalans:</span>
                        <span className="font-mono font-bold">{parsedBackup.purchase_invoices?.length || 0}</span>
                      </div>
                      <div className="bg-background p-1.5 rounded border">
                        <span className="text-[11px] text-muted-foreground block">Payments:</span>
                        <span className="font-mono font-bold">{parsedBackup.supplier_payments?.length || 0}</span>
                      </div>
                    </div>

                    <div className="flex justify-end pt-1">
                      <Button
                        size="sm"
                        onClick={handleConfirmRestore}
                        disabled={restoring}
                        className="gap-1.5 text-xs bg-primary hover:bg-primary/90"
                      >
                        {restoring ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                        Confirm &amp; Restore Dataset
                      </Button>
                    </div>
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>

        {/* Action Buttons */}
        <div className="flex justify-end pt-2 border-t">
          <Button variant="outline" size="sm" onClick={onClose} className="text-xs">
            Close
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

export default ProcurementBackupModal;
