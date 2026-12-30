---
trigger: model_decision
description: Rules for Google Stitch visual design imports and mobile/Capacitor UI polish in hamko-erp
---

# Hamko ERP — Google Stitch Design-Reference Pipeline

Apply these rules whenever importing or translating designs from Google Stitch (`https://stitch.google.com`), the Antigravity Stitch Design plugin, or `design/stitch/`:

- **Branch Scope:** Keep all Stitch-driven UI changes on `feat/apk-ui-ref` (never modify `main` directly).
- **Mobile / Capacitor-Only Scope:** Restrict visual styling changes to mobile breakpoints (`< 768px`) or Capacitor native runtime guards (`Capacitor.isNativePlatform()`), keeping desktop (`hamko-erp.vercel.app`) and A4 print output unchanged.
- **No Raw Stitch HTML/Select Imports:** Translate Stitch screenshots/specs/tokens into existing Tailwind semantic tokens (`hsl(var(--...))`) and opaque portal dropdown components (`Select` / `SearchableSelect`); never paste raw `<select>` tags or inline `<script>` blocks.
- **Protected Areas (Do Not Alter):**
  - `supabase/` migrations and RLS policies (including `public.customers` policies)
  - `android/app/src/main/java/com/hamko/erp/BiometricAuthPlugin.java`
  - `src/components/OrderPrintInvoice.tsx`
  - Commit `12a26b1` Android native theme, `values-night/styles.xml`, dialog drawables, and unified `splash.png` fixes
- **Verification:** Confirm `npx tsc --noEmit` and `npm run build` exit 0 before committing on `feat/apk-ui-ref`.
