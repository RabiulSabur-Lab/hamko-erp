import { type FC } from "react";
import {
  LayoutDashboard, Users, Package, ShoppingCart, Truck, Warehouse,
  Wallet, MapPin, BarChart3, UserCog, Bell, BookOpen, X, ChevronRight,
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

export interface SidebarProps {
  open: boolean;
  onClose: () => void;
  unreadCount?: number;
}

export const Sidebar: FC<SidebarProps> = ({ open, onClose, unreadCount = 0 }) => {
  const { profile, user } = useAuth();
  const { t } = useI18n();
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

  return (
    <aside
      data-apk-sidebar=""
      className={cn(
        "fixed inset-y-0 left-0 z-40 w-56 xl:w-60 transform border-r border-white/75 dark:border-white/12 bg-white/45 dark:bg-slate-950/50 backdrop-blur-2xl backdrop-saturate-200 text-sidebar-foreground transition-transform duration-300 ease-in-out lg:translate-x-0 shadow-[4px_0_32px_0_rgba(31,38,135,0.06)] dark:shadow-[4px_0_32px_0_rgba(0,0,0,0.35)]",
        open ? "translate-x-0" : "-translate-x-full",
      )}
    >
      <div data-apk-sidebar-header="" className="flex h-14 items-center justify-between px-5 border-b select-none">
        <img src="/Hamko.png" alt="Hamko Cookware" className="h-9 w-auto object-contain shrink-0" />
        <button
          type="button"
          onClick={onClose}
          className="lg:hidden p-1.5 rounded-lg text-sidebar-foreground/70 hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors"
          aria-label="Close sidebar"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      <nav data-apk-sidebar-nav="" className="flex flex-col gap-1 p-2.5 overflow-y-auto h-[calc(100vh-3.5rem)]">
        {visibleNavItems.map((item) => {
          const Icon = item.icon;
          const active = String(activeRoute) === String(item.path);
          return (
            <button
              key={item.key}
              data-apk-sidebar-item=""
              data-apk-sidebar-active={active ? "true" : "false"}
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
              <span data-apk-sidebar-icon="" className="contents">
                <Icon className="h-4 w-4 shrink-0" />
              </span>
              <span className="truncate flex-1 text-left">{t(item.key)}</span>
              {item.key === "notifications" && unreadCount > 0 && (
                <Badge variant="destructive" className="ml-auto text-[10px] px-1.5 py-0 h-4">
                  {unreadCount}
                </Badge>
              )}
              <ChevronRight
                className={cn(
                  "h-4 w-4 shrink-0 lg:hidden",
                  active ? "text-white/80" : "text-muted-foreground/60",
                )}
              />
            </button>
          );
        })}
      </nav>
    </aside>
  );
};

export default Sidebar;
