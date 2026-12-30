# Google Stitch Design Reference Pipeline (`hamko-erp`)

This directory is the **reference-only intake folder** for UI mockups, exported HTML/CSS specs, and design tokens created in [Google Stitch](https://stitch.google.com).

> **Important:** Files inside `design/stitch/` are **never** imported directly into `src/`, `vite.config.ts`, or the production bundle. Treat them strictly as visual/token blueprints.

---

## Folder Structure

- `design/stitch/screens/` — Exported Stitch mobile screen screenshots (`.png`, `.webp`) named by screen & state (e.g., `orders-mobile-light.png`, `orders-mobile-dark.png`, `dashboard-apk.png`).
- `design/stitch/specs/` — Exported Stitch HTML/CSS snippets, layout annotations, or Markdown specs (e.g., `orders-card.html`, `bottom-nav-spec.md`).
- `design/stitch/tokens/` — Exported Stitch color, spacing, radius, or typography token sheets (`.json`, `.css`, `.md`).

---

## Safe Import Workflow

1. **Branch Isolation:** Always work on `feat/apk-ui-ref` (or a child branch off it). Never commit experimental Stitch polish directly to `main`.
2. **Drop Reference Assets:** Place exported Stitch screenshots into `screens/`, specs into `specs/`, and tokens into `tokens/` (keep filenames lowercase kebab-case).
3. **Translate — Never Raw-Copy:**
   - Map Stitch colors/surfaces onto existing semantic CSS variables (`--background`, `--card`, `--popover`, `--primary`, etc.) in `src/styles.css` rather than hardcoding hex values that break dark mode.
   - Reuse `<Select>` (`src/components/ui/select.tsx`) and `<SearchableSelect>` (`src/components/SearchableSelect.tsx`) — **never** paste raw HTML `<select>` tags from Stitch exports (which re-introduce OEM Android WebView `SelectPopupDialog` issues).
   - Keep every form contract (`id`, `name`, `value`, `onChange`, `disabled`, `required`) and existing business logic intact.
4. **Mobile / Capacitor-Only Styling Scope:**
   - Scope visual polish exclusively to mobile viewports (`@media (max-width: 767px)` / Tailwind base vs `md:`/`lg:` breakpoints) or Capacitor native runtime (`Capacitor.isNativePlatform()` / a dedicated native root class), so desktop web (`https://hamko-erp.vercel.app`) layout and `@media print` stay completely untouched.
5. **Protected Files (Do Not Alter During Stitch Polish):**
   - `supabase/` migrations and RLS policies (including `public.customers` policies)
   - `android/app/src/main/java/com/hamko/erp/BiometricAuthPlugin.java`
   - `src/components/OrderPrintInvoice.tsx` (single-page A4 invoice layout)
   - Commit `12a26b1` Android native dropdown/splash fixes (`android/app/src/main/res/values/styles.xml`, `values-night/styles.xml`, `values*/colors.xml`, `drawable/dialog_*.xml`, `drawable*/splash.png`, `MainActivity.java` SplashScreen setup)
6. **Verify Before Committing:**
   - Run `npx tsc --noEmit` and `npm run build` (0 errors).
   - If touching Capacitor assets, verify `npx cap sync android` leaves `values-night/styles.xml` and `12a26b1` native resources intact.

---

## Optional Live Antigravity Integration

- **Antigravity Marketplace Plugin:** Install **Stitch Design** (`antigravity-plugins-official/plugin/stitch`) from the Antigravity Plugins panel to iterate visually on a live Stitch canvas and pull references directly into sessions.
- **Custom MCP Config:** Antigravity reads user-level MCP servers from `~/.gemini/config/mcp_config.json` (Stdio or Streamable HTTP `url`). Keep this local `design/stitch/` pipeline as the versioned fallback even when live Stitch integration is enabled.
