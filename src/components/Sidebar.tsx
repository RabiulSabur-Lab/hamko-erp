import { type FC } from "react";
import {
  LayoutDashboard, Users, Package, ShoppingCart, Truck, Warehouse,
  Wallet, MapPin, BarChart3, UserCog, Bell, BookOpen, X,
} from "lucide-react";
import { useAuth, resolveVerifiedRole } from "@/lib/auth";
import { useI18n } from "@/lib/i18n";
import { useRouter } from "@/router";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";

export interface NavItem {
  key: string;
  icon: any;
  path: string;
}

export const navItems: NavItem[] = [
  { key: "dashboard", icon: LayoutDashboard, path: "dashboard" },
  { key: "crm", icon: Users, path: "customers" },
  { key: "products", icon: Package, path: "products" },
  { key: "orders", icon: ShoppingCart, path: "orders" },
  { key: "procurement", icon: Truck, path: "procurement" },
  { key: "inventory", icon: Warehouse, path: "inventory" },
  { key: "accounts", icon: Wallet, path: "accounts" },
  { key: "sfa", icon: MapPin, path: "sfa" },
  { key: "reports", icon: BarChart3, path: "reports" },
  { key: "users", icon: UserCog, path: "users" },
  { key: "notifications", icon: Bell, path: "notifications" },
  { key: "manual", icon: BookOpen, path: "manual" },
];

// Secondary & administrative modules featured prominently in the mobile (< 1024px) Menu card grid
const MOBILE_SECONDARY_ADMIN_KEYS = new Set([
  "procurement",
  "inventory",
  "reports",
  "users",
  "notifications",
  "manual",
]);

const MOBILE_MODULE_META: Record<
  string,
  { iconStyle: string; subEn: string; subBn: string; labelEn?: string; labelBn?: string }
> = {
  procurement: {
    iconStyle: "bg-cyan-50 text-cyan-700 dark:bg-cyan-500/15 dark:text-cyan-300 border-cyan-200/80 dark:border-cyan-500/25",
    labelEn: "Procurement & Supplier",
    labelBn: "পারচেজ ও সাপ্লায়ার",
    subEn: "Chalan & supplier ledger",
    subBn: "ফ্যাক্টরি চালান ও লেজার",
  },
  inventory: {
    iconStyle: "bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300 border-sky-200/80 dark:border-sky-500/25",
    labelEn: "Inventory",
    labelBn: "গোডাউন ও ইনভেন্টরি",
    subEn: "Live stock & adjustments",
    subBn: "মজুদ ও স্টক এডজাস্ট",
  },
  reports: {
    iconStyle: "bg-violet-50 text-violet-700 dark:bg-violet-500/15 dark:text-violet-300 border-violet-200/80 dark:border-violet-500/25",
    labelEn: "Financial Reports",
    labelBn: "আর্থিক রিপোর্ট",
    subEn: "Sales, profit & due aging",
    subBn: "বিক্রয় ও লাভ-ক্ষতি",
  },
  users: {
    iconStyle: "bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300 border-indigo-200/80 dark:border-indigo-500/25",
    labelEn: "User Management",
    labelBn: "ইউজার ম্যানেজমেন্ট",
    subEn: "Staff roles & access",
    subBn: "স্টাফ, রোল ও পারমিশন",
  },
  notifications: {
    iconStyle: "bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-300 border-rose-200/80 dark:border-rose-500/25",
    labelEn: "Notifications",
    labelBn: "নোটিফিকেশন",
    subEn: "Alerts & approvals",
    subBn: "সকল অ্যালার্ট ও আপডেট",
  },
  manual: {
    iconStyle: "bg-blue-50 text-blue-800 dark:bg-blue-400/15 dark:text-blue-300 border-blue-200/80 dark:border-blue-400/25",
    labelEn: "User Manual (A-Z)",
    labelBn: "ব্যবহার নির্দেশিকা (A-Z)",
    subEn: "Step-by-step ERP guide",
    subBn: "সচিত্র ব্যবহার ম্যানুয়াল",
  },
  dashboard: {
    iconStyle: "bg-sky-50 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300 border-sky-200/80 dark:border-sky-500/25",
    labelEn: "Dashboard",
    labelBn: "ড্যাশবোর্ড",
    subEn: "Home overview",
    subBn: "মূল ড্যাশবোর্ড",
  },
  crm: {
    iconStyle: "bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300 border-indigo-200/80 dark:border-indigo-500/25",
    labelEn: "CRM Dealers",
    labelBn: "ডিলার তালিকা",
    subEn: "Outlets & due",
    subBn: "কাস্টমার ও বকেয়া",
  },
  products: {
    iconStyle: "bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300 border-blue-200/80 dark:border-blue-500/25",
    labelEn: "Products",
    labelBn: "পণ্য ও দর",
    subEn: "Catalog & prices",
    subBn: "ক্যাটালগ ও রেট",
  },
  orders: {
    iconStyle: "bg-slate-100 text-slate-700 dark:bg-slate-500/15 dark:text-slate-300 border-slate-200 dark:border-slate-500/25",
    labelEn: "Orders",
    labelBn: "অর্ডার লিস্ট",
    subEn: "Sales invoices",
    subBn: "সেলস ইনভয়েস",
  },
  accounts: {
    iconStyle: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300 border-emerald-200/80 dark:border-emerald-500/25",
    labelEn: "Accounts",
    labelBn: "কালেকশন ও হিসাব",
    subEn: "Collections & cashbook",
    subBn: "আদায় ও ক্যাশবুক",
  },
  sfa: {
    iconStyle: "bg-teal-50 text-teal-700 dark:bg-teal-500/15 dark:text-teal-300 border-teal-200/80 dark:border-teal-500/25",
    labelEn: "Field Sales",
    labelBn: "ফিল্ড সেলস (SFA)",
    subEn: "Visits & routes",
    subBn: "ভিজিট ও রুট",
  },
};

export interface SidebarProps {
  open: boolean;
  onClose: () => void;
  unreadCount?: number;
}

export const Sidebar: FC<SidebarProps> = ({ open, onClose, unreadCount = 0 }) => {
  const { profile, user } = useAuth();
  const { t, lang } = useI18n();
  const { path, navigate } = useRouter();

  const { normalizedRole, isSuperAdmin, isFinancialAuditor, isSalesOfficer } = resolveVerifiedRole(profile, user);

  const visibleNavItems = navItems.filter((item) => {
    const itemPath = String(item.path).toLowerCase();
    const itemKey = String(item.key).toLowerCase();
    if (!isFinancialAuditor && (itemPath === "procurement" || itemKey === "procurement")) {
      return false;
    }
    // Accounts & Finance / Cash Collections is accessible to Super Admin, Sales Officers, Accountants, and Managers
    if (itemPath === "accounts" || itemKey === "accounts") {
      return isSuperAdmin || isSalesOfficer || normalizedRole.includes("accountant") || normalizedRole.includes("manager");
    }
    if (
      (itemPath === "reports" || itemKey === "reports" || itemPath === "users" || itemKey === "users" || itemKey === "usermanagement") &&
      !isSuperAdmin
    ) {
      return false;
    }
    return true;
  });

  const activeRoute = path === "/" ? "dashboard" : path.replace(/^\//, "").split("/")[0];

  // Partition role-permitted items for mobile (< 1024px) Menu fintech card grid
  const mobileSecondaryItems = visibleNavItems.filter((item) => MOBILE_SECONDARY_ADMIN_KEYS.has(item.key));
  const mobileQuickItems = visibleNavItems.filter((item) => !MOBILE_SECONDARY_ADMIN_KEYS.has(item.key));

  return (
    <>
      {/* Desktop-Only Fixed Enterprise Sidebar (>= 1024px — 100% unchanged) */}
      <aside
        className="hidden lg:block fixed inset-y-0 left-0 z-40 w-56 xl:w-60 transform border-r border-white/75 dark:border-white/12 bg-white/45 dark:bg-slate-950/50 backdrop-blur-2xl backdrop-saturate-200 text-sidebar-foreground transition-transform duration-300 ease-in-out lg:translate-x-0 shadow-[4px_0_32px_0_rgba(31,38,135,0.06)] dark:shadow-[4px_0_32px_0_rgba(0,0,0,0.35)]"
      >
        <div className="flex h-14 items-center justify-between px-5 border-b select-none">
          <img src="/Hamko.png" alt="Hamko Cookware" className="h-9 w-auto object-contain shrink-0" />
        </div>

        <nav className="flex flex-col gap-1 p-2.5 overflow-y-auto h-[calc(100vh-3.5rem)]">
          {visibleNavItems.map((item) => {
            const Icon = item.icon;
            const active = String(activeRoute) === String(item.path);
            return (
              <button
                key={item.key}
                onClick={() => {
                  navigate(item.path);
                  onClose();
                }}
                className={cn(
                  "flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors",
                  active
                    ? "bg-primary text-primary-foreground"
                    : "text-sidebar-foreground hover:bg-sidebar-accent",
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate flex-1 text-left">{t(item.key)}</span>
                {item.key === "notifications" && unreadCount > 0 && (
                  <Badge variant="destructive" className="ml-auto text-[10px] px-1.5 py-0 h-4">
                    {unreadCount}
                  </Badge>
                )}
              </button>
            );
          })}
        </nav>
      </aside>

      {/* Mobile & Tablet (< 1024px) Dedicated Fintech Card-Grid Menu Sheet */}
      {open && (
        <div
          data-apk-menu-sheet=""
          role="dialog"
          aria-modal="true"
          aria-label={lang === "bn" ? "মেনু ও মডিউলসমূহ" : "Modules & Menu"}
          className="fixed inset-x-0 bottom-0 z-50 lg:hidden max-h-[86dvh] flex flex-col rounded-t-3xl bg-[#F4F6FA] dark:bg-[#070D19] border-t border-slate-200 dark:border-slate-800 shadow-[0_-12px_40px_rgba(15,23,42,0.22)] dark:shadow-[0_-14px_44px_rgba(0,0,0,0.68)] animate-in slide-in-from-bottom-4 duration-200 print:hidden"
        >
          {/* Sticky Sheet Header */}
          <div className="flex items-center justify-between gap-3 px-4 pt-3.5 pb-3 border-b border-slate-200/80 dark:border-slate-800/80 bg-white/95 dark:bg-[#0F1829]/95 rounded-t-3xl shrink-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <img src="/Hamko.png" alt="Hamko Cookware" className="h-8 w-auto object-contain shrink-0" />
              <div className="min-w-0">
                <h2 className="text-sm font-bold text-foreground leading-tight truncate">
                  {lang === "bn" ? "মেনু ও মডিউলসমূহ" : "All Modules & Menu"}
                </h2>
                <p className="text-[11px] text-muted-foreground leading-tight truncate">
                  {lang === "bn" ? "পরিচালনা ও অ্যাডমিন টুলস" : "Operations & admin modules"}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label={lang === "bn" ? "মেনু বন্ধ করুন" : "Close menu"}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 text-muted-foreground hover:text-foreground active:scale-95 transition-transform"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* Scrollable Card-Grid Content */}
          <div className="overflow-y-auto overscroll-contain px-4 pt-3.5 pb-[max(1.5rem,calc(env(safe-area-inset-bottom)+1rem))] space-y-4">
            {/* Section 1: Featured Secondary & Administrative Modules (2-Column Fintech Cards) */}
            {mobileSecondaryItems.length > 0 && (
              <section className="space-y-2.5">
                <div className="flex items-center justify-between px-0.5">
                  <h3 className="text-xs font-bold text-foreground tracking-wide">
                    {lang === "bn" ? "পরিচালনা ও অ্যাডমিন" : "Operations & Admin"}
                  </h3>
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {lang === "bn" ? "ট্যাপ করে খুলুন" : "Tap to open"}
                  </span>
                </div>

                <div data-apk-menu-grid="" className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  {mobileSecondaryItems.map((item) => {
                    const Icon = item.icon;
                    const active = String(activeRoute) === String(item.path);
                    const meta = MOBILE_MODULE_META[item.key];
                    const label =
                      lang === "bn"
                        ? meta?.labelBn || t(item.key)
                        : meta?.labelEn || t(item.key);
                    const sub = lang === "bn" ? meta?.subBn : meta?.subEn;

                    return (
                      <button
                        key={item.key}
                        type="button"
                        data-apk-menu-card=""
                        data-apk-menu-active={active ? "true" : "false"}
                        onClick={() => {
                          navigate(item.path);
                          onClose();
                        }}
                        className={cn(
                          "relative flex flex-col items-start justify-between gap-2 rounded-2xl border p-3.5 text-left transition-all active:scale-[0.98] min-w-0 min-h-[108px]",
                          active
                            ? "bg-sky-600 border-sky-600 text-white shadow-md shadow-sky-600/25 dark:bg-sky-500 dark:border-sky-500 dark:text-slate-950"
                            : "bg-white dark:bg-[#0F1829] border-slate-200/90 dark:border-slate-800 text-foreground shadow-2xs hover:border-sky-400/60",
                        )}
                      >
                        <div className="flex w-full items-start justify-between gap-2">
                          <span
                            className={cn(
                              "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border",
                              active
                                ? "bg-white/20 text-white border-white/30 dark:bg-slate-950/15 dark:text-slate-950 dark:border-slate-950/20"
                                : meta?.iconStyle || "bg-sky-50 text-sky-700 border-sky-200/80 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/25",
                            )}
                          >
                            <Icon className="h-5 w-5" />
                          </span>

                          {item.key === "notifications" && unreadCount > 0 && (
                            <span className="inline-flex min-w-[20px] h-5 items-center justify-center rounded-full bg-rose-600 px-1.5 text-[10px] font-bold text-white tabular-nums">
                              {unreadCount > 99 ? "99+" : unreadCount}
                            </span>
                          )}
                        </div>

                        <div className="min-w-0 w-full">
                          <p
                            className={cn(
                              "text-[13px] font-bold leading-[1.28] break-words line-clamp-2",
                              active ? "text-white dark:text-slate-950" : "text-foreground",
                            )}
                          >
                            {label}
                          </p>
                          {sub && (
                            <p
                              className={cn(
                                "mt-0.5 text-[11px] leading-[1.28] break-words line-clamp-2",
                                active ? "text-white/85 dark:text-slate-950/80" : "text-muted-foreground",
                              )}
                            >
                              {sub}
                            </p>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Section 2: Quick Access to Role-Permitted Daily Field Modules (3/4-Column Compact Tiles) */}
            {mobileQuickItems.length > 0 && (
              <section className="space-y-2">
                <div className="flex items-center justify-between px-0.5">
                  <h3 className="text-xs font-bold text-muted-foreground tracking-wide">
                    {lang === "bn" ? "দৈনিক ফিল্ড শর্টকাট" : "Field Shortcuts"}
                  </h3>
                </div>

                <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                  {mobileQuickItems.map((item) => {
                    const Icon = item.icon;
                    const active = String(activeRoute) === String(item.path);
                    const meta = MOBILE_MODULE_META[item.key];
                    const label =
                      lang === "bn"
                        ? meta?.labelBn || t(item.key)
                        : meta?.labelEn || t(item.key);

                    return (
                      <button
                        key={item.key}
                        type="button"
                        data-apk-module-tile=""
                        onClick={() => {
                          navigate(item.path);
                          onClose();
                        }}
                        className={cn(
                          "flex flex-col items-center justify-start rounded-2xl border px-1.5 py-2.5 text-center transition-all active:scale-95 min-w-0",
                          active
                            ? "bg-sky-50 dark:bg-sky-950/60 border-sky-400/70 text-sky-800 dark:text-sky-200"
                            : "bg-white dark:bg-[#0F1829] border-slate-200/90 dark:border-slate-800 text-foreground hover:border-sky-400/50",
                        )}
                      >
                        <span
                          className={cn(
                            "flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border",
                            meta?.iconStyle || "bg-sky-50 text-sky-700 border-sky-200/80 dark:bg-sky-500/15 dark:text-sky-300 dark:border-sky-500/25",
                          )}
                        >
                          <Icon className="h-[18px] w-[18px]" />
                        </span>
                        <span className="mt-1.5 text-[11px] font-semibold leading-[1.24] text-center break-words line-clamp-2 w-full">
                          {label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        </div>
      )}
    </>
  );
};

export default Sidebar;
