---
description: Guardrails for consuming Google Stitch design exports inside design/stitch/ for hamko-erp
---

# Stitch Design Reference Rules (`design/stitch/`)

When reading, analyzing, or implementing designs from `design/stitch/`:

1. **Reference-Only Folder:** Never import files from `design/stitch/` into `src/`, `index.html`, or Vite/TypeScript configs. Translate visual patterns into clean React + Tailwind components using existing UI primitives.
2. **Branch Discipline:** Apply all visual polish on branch `feat/apk-ui-ref` (never directly on `main` without explicit user approval).
3. **Desktop Non-Regression:** Scope Stitch UI polish strictly to mobile/Capacitor contexts (`Capacitor.isNativePlatform()` or mobile-only responsive rules `< 768px`) so desktop web (`hamko-erp.vercel.app`) and `@media print` layouts remain unchanged.
4. **Preserve Dropdown & Theme Architecture:**
   - Never introduce raw HTML `<select>` elements from Stitch HTML exports; always use `Select` (`src/components/ui/select.tsx`) or `SearchableSelect` (`src/components/SearchableSelect.tsx`).
   - Preserve light/dark CSS variables (`--popover`, `--card`, `--background`, `--foreground`) and dynamic `<meta name="color-scheme">` syncing.
5. **Protected Modules (Do Not Modify):**
   - `supabase/` migrations and RLS policies
   - `android/app/src/main/java/com/hamko/erp/BiometricAuthPlugin.java`
   - `src/components/OrderPrintInvoice.tsx`
   - Android native `SelectPopupDialog` / splash leak fixes from commit `12a26b1` (`values/styles.xml`, `values-night/styles.xml`, `values*/colors.xml`, `drawable/dialog_*.xml`, `drawable*/splash.png`, `MainActivity.java`)
6. **Mandatory Checks:** Run `npx tsc --noEmit` and `npm run build` after any UI translation before committing on `feat/apk-ui-ref`.
