import { useState, useEffect, useMemo, useRef } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { SearchableSelect, type SearchableOption } from "@/components/SearchableSelect";
import { formatBDT, getDhakaTodayDateKey } from "@/lib/utils";
import { firstPositivePrice, filterActiveProducts } from "@/utils/productUtils";
import { useRouter } from "@/router";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { fetchAllPaginated } from "@/lib/supabaseQuery";
import { generateUuid, sanitizeSupplierPayload, executeWithSchemaResilience } from "@/lib/payloadSanitizer";
import {
  getSuppliers,
  saveSupplier,
  savePurchaseInvoice,
  getProducts,
  getDeletedIds,
  setLocalData,
  STORAGE_KEYS,
  r2,
  isRpcMissingError,
  type Supplier,
  type Product,
  type PurchaseInvoiceItem,
  generatePurchaseInvoiceNumber,
} from "@/utils/localStore";
import { pullFreshCloudStateToLocalStore } from "@/utils/cloudSync";
import {
  ArrowLeft,
  Plus,
  Trash2,
  Building2,
  Calendar,
  FileText,
  Warehouse,
  Loader2,
  CheckCircle2,
  TrendingDown,
  Info,
} from "lucide-react";

interface PurchaseItemRow {
  product_id: string;
  quantity: number | string;
  purchase_rate: number | string;
  subtotal: number;
}

export function PurchaseInvoice() {
  const { navigate } = useRouter();

  const [suppliers, setSuppliers] = useState<Supplier[]>(() => getSuppliers());
  const [products, setProducts] = useState<Product[]>(() =>
    filterActiveProducts(getProducts(), getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS))
  );

  // Form Header State
  const [supplierId, setSupplierId] = useState<string>(() => {
    const supList = getSuppliers();
    const hamko = supList.find((s) => s.name.toLowerCase().includes("hamko")) || supList[0];
    return hamko?.id || "";
  });
  const [invoiceNumber, setInvoiceNumber] = useState<string>(() =>
    generatePurchaseInvoiceNumber()
  );
  const [invoiceDate, setInvoiceDate] = useState<string>(() =>
    getDhakaTodayDateKey()
  );
  const [warehouse, setWarehouse] = useState<string>("Main Warehouse");
  const [notes, setNotes] = useState<string>("");
  const [paidAmount, setPaidAmount] = useState<number | string>(0);
  const [saving, setSaving] = useState<boolean>(false);

  // New Supplier Quick Modal State
  const [addSupplierModal, setAddSupplierModal] = useState<boolean>(false);
  const [newSupplierName, setNewSupplierName] = useState<string>("");
  const [newSupplierPhone, setNewSupplierPhone] = useState<string>("");
  const [newSupplierAddress, setNewSupplierAddress] = useState<string>("");
  const [creatingSupplier, setCreatingSupplier] = useState<boolean>(false);
  const fetchVersionRef = useRef(0);
  const isSubmittingRef = useRef(false);
  const pendingInvoiceIdRef = useRef<string | null>(null);

  // Line Items State
  const [items, setItems] = useState<PurchaseItemRow[]>([
    {
      product_id: "",
      quantity: 1,
      purchase_rate: 0,
      subtotal: 0,
    },
  ]);

  useEffect(() => {
    let mounted = true;
    let storageTimer: ReturnType<typeof setTimeout> | null = null;

    const fetchLive = async () => {
      const myVersion = ++fetchVersionRef.current;
      try {
        const [supRes, prodRes] = await Promise.all([
          fetchAllPaginated<any>(
            (from, to) => supabase.from("suppliers").select("*").order("name").range(from, to),
            { label: "PurchaseInvoice suppliers" },
          ),
          fetchAllPaginated<any>(
            (from, to) => supabase.from("products").select("*").order("name").range(from, to),
            { label: "PurchaseInvoice products" },
          ),
        ]);
        if (!mounted || myVersion !== fetchVersionRef.current) return;
        const deletedSupIds = getDeletedIds(STORAGE_KEYS.DELETED_SUPPLIERS);
        const deletedProdIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);

        if (!supRes.error && Array.isArray(supRes.data)) {
          const filteredSups = (supRes.data as Supplier[]).filter((s) => !deletedSupIds.has(String(s.id)));
          setSuppliers(filteredSups.length > 0 ? filteredSups : getSuppliers());
          const hamko = filteredSups.find((s) => s.name.toLowerCase().includes("hamko")) || filteredSups[0];
          if (hamko) {
            setSupplierId((prev) => prev || hamko.id);
          }
        } else {
          setSuppliers(getSuppliers());
        }
        if (!prodRes.error && Array.isArray(prodRes.data)) {
          const filteredProds = filterActiveProducts(prodRes.data as Product[], deletedProdIds);
          setProducts(filteredProds);
        } else {
          setProducts(filterActiveProducts(getProducts(), deletedProdIds));
        }
      } catch {
        if (mounted && myVersion === fetchVersionRef.current) {
          setSuppliers(getSuppliers());
          setProducts(filterActiveProducts(getProducts(), getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS)));
        }
      }
    };

    void fetchLive();

    const handleStorage = () => {
      if (storageTimer) clearTimeout(storageTimer);
      storageTimer = setTimeout(() => {
        if (!mounted) return;
        setSuppliers(getSuppliers());
        setProducts(filterActiveProducts(getProducts(), getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS)));
      }, 450);
    };

    window.addEventListener("storage", handleStorage);
    window.addEventListener("sales_erp_storage_update", handleStorage);

    return () => {
      mounted = false;
      if (storageTimer) clearTimeout(storageTimer);
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("sales_erp_storage_update", handleStorage);
    };
  }, []);

  const selectedSupplier = useMemo(() => {
    return suppliers.find((s) => s.id === supplierId);
  }, [suppliers, supplierId]);

  // Searchable Product Options (INV-04: strictly exclude soft-deleted / inactive products)
  const productOptions: SearchableOption[] = useMemo(() => {
    const deletedProdIds = getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS);
    return filterActiveProducts(products, deletedProdIds)
      .sort((a, b) => (a.name || "").localeCompare(b.name || ""))
      .map((p) => {
        const catName = p.category?.name || "";
        // CALC-17: Never fall back to customer selling price (unit_price) when purchase cost is absent
        const defaultRate = firstPositivePrice(
          (p as any).purchase_cost,
          p.distributor_price,
          (p as any).purchase_price,
          (p as any).cost_price,
        );
        return {
          value: p.id,
          label: catName ? `[${catName}] ${p.name}` : p.name,
          sublabel: `${p.sku_code} · Stock: ${p.stock_quantity}`,
          badge: defaultRate > 0 ? `Cost: ${formatBDT(defaultRate)}` : "Set Cost",
        };
      });
  }, [products]);

  // Add Item Row
  const addItem = () => {
    setItems((prev) => [
      ...prev,
      {
        product_id: "",
        quantity: 1,
        purchase_rate: 0,
        subtotal: 0,
      },
    ]);
  };

  // Remove Item Row
  const removeItem = (index: number) => {
    setItems((prev) => prev.filter((_, i) => i !== index));
  };

  // Update Item Row
  const updateItem = (index: number, field: keyof PurchaseItemRow, value: any) => {
    setItems((prev) => {
      const next = [...prev];
      const current = { ...next[index] };

      if (field === "product_id") {
        current.product_id = value;
        const prod = products.find((p) => p.id === value);
        if (prod) {
          // CALC-17: Default purchase rate strictly from purchase cost (never customer selling unit_price)
          const defaultRate = firstPositivePrice(
            (prod as any).purchase_cost,
            prod.distributor_price,
            (prod as any).purchase_price,
            (prod as any).cost_price,
          );
          current.purchase_rate = defaultRate;
        }
      } else if (field === "quantity") {
        current.quantity = value === "" ? "" : Math.max(1, Math.round(Number(value) || 1));
      } else if (field === "purchase_rate") {
        current.purchase_rate = value === "" ? "" : Math.max(0, r2(Number(value) || 0));
      }

      const qty = Number(current.quantity) || 0;
      const rate = Number(current.purchase_rate) || 0;
      current.subtotal = r2(qty * rate);

      next[index] = current;
      return next;
    });
  };

  // Calculations
  const totalQuantity = useMemo(() => {
    return items.reduce((sum, it) => sum + (Number(it.quantity) || 0), 0);
  }, [items]);

  const totalAmount = useMemo(() => {
    return r2(items.reduce((sum, it) => sum + (Number(it.subtotal) || 0), 0));
  }, [items]);

  const immediatePaid = useMemo(() => {
    const paid = Number(paidAmount) || 0;
    return r2(Math.min(totalAmount, Math.max(0, paid)));
  }, [paidAmount, totalAmount]);

  const netPayableAdded = useMemo(() => {
    return r2(Math.max(0, totalAmount - immediatePaid));
  }, [totalAmount, immediatePaid]);

  // Handle Quick Add Supplier (await authoritative Supabase insert FIRST)
  async function handleCreateSupplier(e: React.FormEvent) {
    e.preventDefault();
    if (creatingSupplier) return;
    const trimmedName = newSupplierName.trim();
    if (!trimmedName) {
      toast.error("Supplier name is required");
      return;
    }
    setCreatingSupplier(true);
    try {
      const supId = generateUuid();
      const nowIso = new Date().toISOString();
      const cleanSup = sanitizeSupplierPayload(
        {
          id: supId,
          name: trimmedName,
          phone: newSupplierPhone.trim() || null,
          address: newSupplierAddress.trim() || null,
          opening_balance: 0,
          current_payable: 0,
          created_at: nowIso,
          updated_at: nowIso,
        },
        true
      );
      const { data: savedRow, error: supErr } = await executeWithSchemaResilience("suppliers", cleanSup, (p) =>
        supabase.from("suppliers").insert(p).select().single()
      );
      if (supErr || !savedRow) {
        toast.error(`Failed to create supplier in database: ${supErr?.message || "Database confirmation failed"}`);
        return;
      }

      const created = saveSupplier(
        {
          id: (savedRow as any).id || supId,
          name: trimmedName,
          phone: newSupplierPhone.trim() || null,
          address: newSupplierAddress.trim() || null,
        },
        { skipCloudSync: true, synced: true }
      );
      const refreshed = getSuppliers();
      setSuppliers(refreshed);
      setSupplierId(created.id);
      setAddSupplierModal(false);
      setNewSupplierName("");
      setNewSupplierPhone("");
      setNewSupplierAddress("");
      toast.success(`Supplier "${created.name}" created and selected`);
    } catch (err: any) {
      toast.error(err?.message || "Failed to create supplier");
    } finally {
      setCreatingSupplier(false);
    }
  }

  // Handle Save Purchase Invoice
  async function handleSaveInvoice() {
    if (isSubmittingRef.current || saving) return;
    if (!supplierId || !selectedSupplier) {
      toast.error("Please select a supplier");
      return;
    }

    if (!invoiceNumber.trim()) {
      toast.error("Please enter a Chalan / Invoice number");
      return;
    }

    if (!invoiceDate || isNaN(Date.parse(invoiceDate))) {
      toast.error("Please select a valid receiving date");
      return;
    }

    const activeProdIds = new Set(
      filterActiveProducts(products, getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS)).map((p) => String(p.id))
    );
    const validItems = items.filter((it) => it.product_id && activeProdIds.has(String(it.product_id)));
    if (validItems.length === 0) {
      toast.error("Please add at least one active product with quantity and rate");
      return;
    }

    // Strict input validation (CRUD-05): reject <= 0 or NaN quantities & negative rates
    for (const it of validItems) {
      const qty = Number(it.quantity);
      const rate = Number(it.purchase_rate);
      if (!Number.isFinite(qty) || qty <= 0) {
        toast.error("Every product row must have a quantity greater than 0");
        return;
      }
      if (!Number.isFinite(rate) || rate < 0) {
        toast.error("Purchase rate cannot be negative");
        return;
      }
    }

    const rawPaid = Number(paidAmount || 0);
    if (!Number.isFinite(rawPaid) || rawPaid < 0) {
      toast.error("Immediate paid amount cannot be negative");
      return;
    }

    isSubmittingRef.current = true;
    setSaving(true);
    try {
      // PROC-01: Keep stable UUID per creation attempt so retries hit server-side idempotency without duplicating stock
      if (!pendingInvoiceIdRef.current) {
        pendingInvoiceIdRef.current = generateUuid();
      }
      const invoiceId = pendingInvoiceIdRef.current;
      const lineItems: PurchaseInvoiceItem[] = validItems.map((it) => {
        const prod = products.find((p) => p.id === it.product_id);
        const qty = Math.round(Number(it.quantity));
        const rate = Math.max(0, r2(Number(it.purchase_rate) || 0));
        return {
          id: generateUuid(),
          invoice_id: invoiceId,
          product_id: it.product_id,
          product_name: prod?.name || "Product",
          sku_code: prod?.sku_code || "SKU",
          quantity: qty,
          purchase_rate: rate,
          subtotal: r2(qty * rate),
        };
      });

      // Derive header totals directly from freshly rounded line items
      const computedTotal = r2(lineItems.reduce((s, li) => r2(s + li.subtotal), 0));
      const computedPaid = r2(Math.min(computedTotal, Math.max(0, Number(paidAmount) || 0)));
      const computedDue = r2(Math.max(0, computedTotal - computedPaid));

      // 1. Prefer atomic Postgres RPC (inserts invoice + multi-WH stock in + stock_transactions + immediate payment + expense + supplier payable in 1 tx)
      const cleanChalan = {
        id: invoiceId,
        invoice_number: invoiceNumber.trim(),
        supplier_id: selectedSupplier.id,
        supplier_name: selectedSupplier.name,
        chalan_number: invoiceNumber.trim(),
        invoice_date: invoiceDate,
        warehouse: warehouse.trim() || "Main",
        status: "Received",
        total_amount: computedTotal,
        paid_amount: computedPaid,
        due_amount: computedDue,
        payment_status: computedDue <= 0 && computedTotal > 0 ? "paid" : computedPaid > 0 ? "partial" : "unpaid",
        items: lineItems.map((li) => ({ ...li, unit_cost: li.purchase_rate })),
        notes: notes.trim() || null,
      };

      let confirmedInvoiceId = invoiceId;
      let serverPayment: any = null;
      let rpcHandled = false;

      const { data: rpcData, error: rpcErr } = await supabase.rpc("create_purchase_invoice_atomic", {
        p_invoice: cleanChalan,
      });

      if (!rpcErr && rpcData) {
        rpcHandled = true;
        confirmedInvoiceId = String((rpcData as any)?.invoice?.id || invoiceId);
        serverPayment = (rpcData as any)?.payment || null;
      } else if (rpcErr && !isRpcMissingError(rpcErr)) {
        toast.error(`Database procurement chalan error: ${rpcErr.message}`);
        return;
      } else {
        const { error: piErr } = await supabase.from("purchase_invoices").insert(cleanChalan);
        const isMissingTable = piErr && (piErr.code === "PGRST205" || piErr.code === "42P01");
        if (piErr && !isMissingTable) {
          toast.error(`Database procurement chalan error: ${piErr.message}`);
          return;
        }
      }

      // 2. Mirror confirmed purchase invoice chalan and ledger/audit trail locally
      savePurchaseInvoice(
        {
          id: confirmedInvoiceId,
          invoice_number: invoiceNumber.trim(),
          supplier_id: selectedSupplier.id,
          supplier_name: selectedSupplier.name,
          invoice_date: invoiceDate,
          warehouse: warehouse.trim() || "Main Warehouse",
          total_amount: computedTotal,
          paid_amount: computedPaid,
          due_amount: computedDue,
          status: computedDue <= 0 ? "Paid" : computedPaid > 0 ? "Partial" : "Received",
          notes: notes.trim() || null,
          items: lineItems,
        },
        {
          skipCloudSync: rpcHandled,
          synced: true,
          serverPayment,
        }
      );

      // 3. Refresh local products state from single source of truth
      pendingInvoiceIdRef.current = null;
      setProducts(filterActiveProducts(getProducts(), getDeletedIds(STORAGE_KEYS.DELETED_PRODUCTS)));

      toast.success(
        `Procurement Chalan ${invoiceNumber} saved! Inventory stock increased by ${totalQuantity} pcs and ${formatBDT(computedDue)} added to ${selectedSupplier.name} payable.`
      );

      navigate(`/procurement?supplier=${selectedSupplier.id}`);
    } catch (err: any) {
      toast.error(err?.message || "Failed to save purchase invoice");
    } finally {
      isSubmittingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6 max-w-6xl mx-auto pb-16">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b pb-4">
        <div className="flex items-center gap-3">
          <Button
            variant="outline"
            size="icon"
            onClick={() => navigate("/procurement")}
            className="h-9 w-9 shrink-0"
            title="Back to Supplier Ledger"
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div>
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-foreground flex items-center gap-2">
              <Building2 className="h-6 w-6 text-primary" />
              New Procurement / Purchase Entry
            </h1>
            <p className="text-xs sm:text-sm text-muted-foreground mt-0.5">
              Record incoming stock from suppliers (e.g. HAMKO). Increases warehouse stock and updates supplier payable balance.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => navigate("/procurement")}>
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={handleSaveInvoice}
            disabled={saving || !supplierId || items.filter((it) => it.product_id).length === 0}
            className="gap-2"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
            Save & Update Stock
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Main Entry Form (Left 2 cols) */}
        <div className="lg:col-span-2 space-y-6">
          {/* Supplier & Chalan Header Information */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base font-semibold">1. Supplier & Chalan Details</CardTitle>
              <CardDescription>
                Select supplier and enter official chalan or voucher tracking number.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Supplier Selector */}
                <div className="space-y-1.5 sm:col-span-2">
                  <div className="flex items-center justify-between">
                    <Label className="font-semibold text-xs text-foreground">Supplier / Manufacturer</Label>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setAddSupplierModal(true)}
                      className="h-6 px-2 text-xs text-primary hover:underline"
                    >
                      <Plus className="h-3 w-3 mr-1" /> Add New Supplier
                    </Button>
                  </div>
                  <Select
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    className="w-full font-medium"
                  >
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </Select>
                  {selectedSupplier && (
                    <div className="text-xs text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 mt-1 bg-muted/30 p-2 rounded border">
                      <span><strong>Contact:</strong> {selectedSupplier.contact_person || "—"}</span>
                      <span><strong>Phone:</strong> {selectedSupplier.phone || "—"}</span>
                      <span><strong>Address:</strong> {selectedSupplier.address || "—"}</span>
                    </div>
                  )}
                </div>

                {/* Chalan / Invoice No */}
                <div className="space-y-1.5">
                  <Label className="text-xs font-semibold">Chalan / Invoice No</Label>
                  <Input
                    value={invoiceNumber}
                    onChange={(e) => setInvoiceNumber(e.target.value)}
                    placeholder="e.g. CHALAN-2026-001"
                    className="font-mono font-medium"
                    required
                  />
                </div>

                {/* Date */}
                <div className="space-y-1.5">
                  <Label className="text-xs font-semibold">Receiving Date</Label>
                  <Input
                    type="date"
                    value={invoiceDate}
                    onChange={(e) => setInvoiceDate(e.target.value)}
                    className="font-medium"
                    required
                  />
                </div>

                {/* Warehouse */}
                <div className="space-y-1.5">
                  <Label className="text-xs font-semibold">Receiving Warehouse</Label>
                  <Input
                    value={warehouse}
                    onChange={(e) => setWarehouse(e.target.value)}
                    placeholder="Main Warehouse"
                  />
                </div>

                {/* Remarks / Notes */}
                <div className="space-y-1.5">
                  <Label className="text-xs font-semibold">Transport / Note</Label>
                  <Input
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="e.g. Delivery via SA Paribahan / Truck #402"
                  />
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Line Items Table */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-3">
              <div>
                <CardTitle className="text-base font-semibold">2. Procured Product Items</CardTitle>
                <CardDescription>
                  Purchase rates default to Master Purchase Price but can be edited per line item.
                </CardDescription>
              </div>
              <Button variant="outline" size="sm" onClick={addItem} className="gap-1.5 text-xs">
                <Plus className="h-4 w-4" /> Add Line Item
              </Button>
            </CardHeader>
            <CardContent className="p-0 overflow-visible">
              {/* Mobile & Tablet Stacked Editable Line Item Cards (< 1024px) */}
              <div data-mobile-card-stack="" className="block lg:hidden">
                {items.length === 0 ? (
                  <div className="text-center py-8 text-muted-foreground text-sm">
                    No items added. Click "Add Line Item" to select products received.
                  </div>
                ) : (
                  items.map((it, idx) => (
                    <div key={idx} className="space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                          Item #{idx + 1}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => removeItem(idx)}
                          className="h-8 w-8 text-muted-foreground hover:text-destructive"
                          disabled={items.length === 1}
                          title="Remove item"
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                      <div className="space-y-1">
                        <Label className="text-xs text-muted-foreground">Product</Label>
                        <SearchableSelect
                          options={productOptions}
                          value={it.product_id}
                          onChange={(val) => updateItem(idx, "product_id", val)}
                          placeholder="Select received product..."
                          searchPlaceholder="Search product by name or SKU..."
                          className="w-full"
                          maxHeight={300}
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-2.5">
                        <div className="space-y-1">
                          <Label className="text-xs text-muted-foreground">Qty (Pcs)</Label>
                          <Input
                            type="number"
                            min="1"
                            value={it.quantity}
                            onChange={(e) => updateItem(idx, "quantity", e.target.value)}
                            className="h-9 text-center font-mono font-medium"
                          />
                        </div>
                        <div className="space-y-1">
                          <Label className="text-xs text-muted-foreground">Purchase Rate (৳)</Label>
                          <Input
                            type="number"
                            step="0.01"
                            min="0"
                            value={it.purchase_rate}
                            onChange={(e) => updateItem(idx, "purchase_rate", e.target.value)}
                            className="h-9 font-mono text-right font-medium"
                            title="Editable purchase rate for this invoice"
                          />
                        </div>
                      </div>
                      <div className="flex items-center justify-between pt-2 border-t border-border/50 text-sm">
                        <span className="text-xs text-muted-foreground font-medium">Subtotal</span>
                        <span className="font-mono font-bold text-primary">{formatBDT(it.subtotal || 0)}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Desktop Line Items Table (>= 1024px) */}
              <div className="hidden lg:block min-h-[350px] pb-10">
                <Table containerClassName="max-h-[55vh]">
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="min-w-[360px] sm:min-w-[420px]">Product</TableHead>
                      <TableHead className="w-24 text-center">Qty (Pcs)</TableHead>
                      <TableHead className="w-32 text-right">Purchase Rate (৳)</TableHead>
                      <TableHead className="w-32 text-right">Subtotal (৳)</TableHead>
                      <TableHead className="w-12 text-center"></TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {items.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={5} className="text-center py-8 text-muted-foreground text-sm">
                          No items added. Click "Add Line Item" to select products received.
                        </TableCell>
                      </TableRow>
                    ) : (
                      items.map((it, idx) => {
                        const prod = products.find((p) => p.id === it.product_id);
                        return (
                          <TableRow key={idx}>
                            {/* Product Search */}
                            <TableCell className="p-2 min-w-[360px] sm:min-w-[420px]">
                              <SearchableSelect
                                options={productOptions}
                                value={it.product_id}
                                onChange={(val) => updateItem(idx, "product_id", val)}
                                placeholder="Select received product..."
                                searchPlaceholder="Search product by name or SKU..."
                                className="w-full min-w-[350px]"
                                minWidth={400}
                                maxHeight={350}
                              />
                            </TableCell>

                            {/* Quantity */}
                            <TableCell className="p-2">
                              <Input
                                type="number"
                                min="1"
                                value={it.quantity}
                                onChange={(e) => updateItem(idx, "quantity", e.target.value)}
                                className="h-9 text-center font-mono font-medium"
                              />
                            </TableCell>

                            {/* Purchase Rate (Editable, defaults to distributor_price) */}
                            <TableCell className="p-2">
                              <Input
                                type="number"
                                step="0.01"
                                min="0"
                                value={it.purchase_rate}
                                onChange={(e) => updateItem(idx, "purchase_rate", e.target.value)}
                                className="h-9 font-mono text-right font-medium"
                                title="Editable purchase rate for this invoice"
                              />
                            </TableCell>

                            {/* Subtotal */}
                            <TableCell className="p-2 text-right font-mono font-semibold">
                              {formatBDT(it.subtotal || 0)}
                            </TableCell>

                            {/* Remove Row */}
                            <TableCell className="p-2 text-center">
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => removeItem(idx)}
                                className="h-8 w-8 text-muted-foreground hover:text-destructive"
                                disabled={items.length === 1}
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </TableCell>
                          </TableRow>
                        );
                      })
                    )}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Sidebar Summary (Right 1 col) */}
        <div className="space-y-6">
          <Card className="border-primary/30 bg-gradient-to-br from-white/50 via-white/35 to-sky-100/45 dark:from-slate-900/50 dark:via-slate-900/40 dark:to-sky-950/40 sticky top-4">
            <CardHeader className="pb-3 border-b">
              <CardTitle className="text-base font-semibold">Procurement Summary</CardTitle>
              <CardDescription>Financial impact on Supplier Ledger</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4 pt-4">
              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">Total Line Items:</span>
                <span className="font-semibold font-mono">{items.filter((it) => it.product_id).length}</span>
              </div>

              <div className="flex justify-between text-sm">
                <span className="text-muted-foreground">Total Quantity Received:</span>
                <span className="font-semibold font-mono">{totalQuantity} pcs</span>
              </div>

              <div className="flex justify-between font-bold border-t pt-3 text-lg">
                <span>Total Invoice Value:</span>
                <span className="text-primary font-mono">{formatBDT(totalAmount)}</span>
              </div>

              {/* Immediate Advance / Paid upon delivery */}
              <div className="pt-2 border-t space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <Label className="font-semibold text-muted-foreground">Immediate Cash/Advance Paid (৳):</Label>
                </div>
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  max={totalAmount}
                  value={paidAmount === 0 ? "" : paidAmount}
                  placeholder="0.00"
                  onChange={(e) => setPaidAmount(e.target.value === "" ? 0 : Number(e.target.value))}
                  className="font-mono text-right"
                />
              </div>

              {/* Net Balance Added to Payable */}
              <div className="bg-amber-500/10 border border-amber-500/20 p-3 rounded-lg flex items-center justify-between">
                <div>
                  <p className="text-xs font-semibold text-amber-800 dark:text-amber-300">
                    Net Added to Supplier Payable
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    Increases liability on Supplier Ledger
                  </p>
                </div>
                <span className="font-mono text-base font-bold text-amber-700 dark:text-amber-400">
                  +{formatBDT(netPayableAdded)}
                </span>
              </div>

              {/* Notice */}
              <div className="text-xs text-muted-foreground bg-muted/40 p-3 rounded-md border flex items-start gap-2">
                <Info className="h-4 w-4 shrink-0 text-primary mt-0.5" />
                <p>
                  Saving this invoice will automatically add <strong>{totalQuantity} pcs</strong> to warehouse inventory and record full line-item purchase costs on the Supplier Ledger.
                </p>
              </div>

            </CardContent>
          </Card>
        </div>
      </div>

      {/* Quick Add Supplier Modal */}
      <Dialog
        open={addSupplierModal}
        onClose={() => setAddSupplierModal(false)}
        title="Add New Supplier / Vendor"
        size="md"
      >
        <form onSubmit={handleCreateSupplier} className="space-y-4">
          <div className="space-y-1.5">
            <Label>Supplier Name *</Label>
            <Input
              value={newSupplierName}
              onChange={(e) => setNewSupplierName(e.target.value)}
              placeholder="e.g. HAMKO Industries Ltd."
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label>Phone / Contact Number</Label>
            <Input
              value={newSupplierPhone}
              onChange={(e) => setNewSupplierPhone(e.target.value)}
              placeholder="e.g. 01711-xxxxxx"
            />
          </div>
          <div className="space-y-1.5">
            <Label>Address / Factory Location</Label>
            <Textarea
              value={newSupplierAddress}
              onChange={(e) => setNewSupplierAddress(e.target.value)}
              placeholder="e.g. Banglamotor, Dhaka"
              rows={2}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t">
            <Button type="button" variant="outline" onClick={() => setAddSupplierModal(false)}>
              Cancel
            </Button>
            <Button type="submit">Create Supplier</Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

export default PurchaseInvoice;
