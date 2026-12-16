package com.hamko.erp;

import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Native Capacitor Android plugin for printing & saving PDFs cleanly without WebView window.print() issues:
 * - printHtml: loads standalone pure-Hex HTML into an off-screen WebView and launches Android PrintManager
 *   (supports physical Wi-Fi/Bluetooth printers and native "Save as PDF")
 * - savePdfToDownloads: saves PDF bytes directly to MediaStore.Downloads (Downloads/HamkoERP) on Android 10+
 *   plus a FileProvider-backed cache copy for instant Open/Share
 * - openPdf: launches Android's native PDF viewer for a saved PDF URI
 */
@CapacitorPlugin(name = "NativePrint")
public class NativePrintPlugin extends Plugin {

  private static final String EXPORTS_SUBDIR = "exports";
  private static final String DEFAULT_JOB_NAME = "Hamko_ERP_Document";
  private static final String DEFAULT_PDF_MIME = "application/pdf";

  private final ExecutorService ioExecutor = Executors.newSingleThreadExecutor();
  private WebView activePrintWebView;

  private String sanitizeFileName(String rawName, String fallbackBase, String requiredExt) {
    String base = (rawName == null || rawName.trim().isEmpty()) ? fallbackBase : rawName.trim();
    String cleaned = base.replaceAll("[^A-Za-z0-9._-]", "_").replaceAll("_+", "_");
    while (cleaned.startsWith(".") || cleaned.startsWith("_")) {
      cleaned = cleaned.substring(1);
    }
    if (cleaned.isEmpty()) {
      cleaned = fallbackBase;
    }
    if (requiredExt != null && !requiredExt.isEmpty()) {
      String ext = requiredExt.startsWith(".") ? requiredExt : "." + requiredExt;
      if (!cleaned.toLowerCase(Locale.US).endsWith(ext.toLowerCase(Locale.US))) {
        cleaned = cleaned + ext;
      }
    }
    return cleaned;
  }

  private File getExportsCacheDir() {
    File dir = new File(getContext().getCacheDir(), EXPORTS_SUBDIR);
    if (!dir.exists()) {
      dir.mkdirs();
    }
    return dir;
  }

  private boolean isInsideExportsCacheDir(File targetFile) {
    try {
      String rootCanonical = getExportsCacheDir().getCanonicalPath() + File.separator;
      String targetCanonical = targetFile.getCanonicalPath();
      return targetCanonical.startsWith(rootCanonical);
    } catch (IOException ignored) {
      return false;
    }
  }

  private void cleanupPreviousPrintWebView() {
    if (activePrintWebView != null) {
      try {
        activePrintWebView.stopLoading();
        activePrintWebView.destroy();
      } catch (Exception ignored) {
        // Ignore cleanup exceptions on stale WebView
      }
      activePrintWebView = null;
    }
  }

  @SuppressWarnings("deprecation")
  private void configurePrintWebViewSettings(WebView webView) {
    WebSettings settings = webView.getSettings();
    settings.setJavaScriptEnabled(false);
    settings.setAllowFileAccess(false);
    settings.setAllowContentAccess(false);
    settings.setLoadWithOverviewMode(true);
    settings.setUseWideViewPort(true);
    settings.setBuiltInZoomControls(false);
    settings.setDisplayZoomControls(false);
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      settings.setAlgorithmicDarkeningAllowed(false);
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      settings.setForceDark(WebSettings.FORCE_DARK_OFF);
    }
  }

  @PluginMethod
  public void printHtml(PluginCall call) {
    String html = call.getString("html");
    if (html == null || html.trim().isEmpty()) {
      call.reject("Missing HTML content to print", "MISSING_HTML");
      return;
    }

    String rawJobName = call.getString("jobName", DEFAULT_JOB_NAME);
    String cleanJobName = sanitizeFileName(rawJobName, DEFAULT_JOB_NAME, null);
    String orientation = call.getString("orientation", "portrait");
    String baseUrl = call.getString("baseUrl", "https://localhost/");
    if (baseUrl == null || baseUrl.trim().isEmpty()) {
      baseUrl = "https://localhost/";
    }
    final String resolvedBaseUrl = baseUrl;

    AppCompatActivity activity = getActivity();
    if (activity == null || activity.isFinishing()) {
      call.reject("Android activity is not available for printing", "NO_ACTIVITY");
      return;
    }

    activity.runOnUiThread(() -> {
      try {
        cleanupPreviousPrintWebView();

        WebView printWebView = new WebView(activity);
        configurePrintWebViewSettings(printWebView);
        activePrintWebView = printWebView;

        AtomicBoolean settled = new AtomicBoolean(false);

        printWebView.setWebViewClient(
          new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
              if (!settled.compareAndSet(false, true)) {
                return;
              }
              try {
                PrintManager printManager = (PrintManager) activity.getSystemService(Context.PRINT_SERVICE);
                if (printManager == null) {
                  call.reject("Android PrintManager service is unavailable on this device", "PRINT_UNAVAILABLE");
                  return;
                }

                PrintDocumentAdapter printAdapter = view.createPrintDocumentAdapter(cleanJobName);
                PrintAttributes.MediaSize mediaSize = "landscape".equalsIgnoreCase(orientation)
                  ? PrintAttributes.MediaSize.ISO_A4.asLandscape()
                  : PrintAttributes.MediaSize.ISO_A4.asPortrait();

                PrintAttributes attributes = new PrintAttributes.Builder()
                  .setMediaSize(mediaSize)
                  .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
                  .setColorMode(PrintAttributes.COLOR_MODE_COLOR)
                  .build();

                printManager.print(cleanJobName, printAdapter, attributes);

                JSObject result = new JSObject();
                result.put("started", true);
                result.put("jobName", cleanJobName);
                call.resolve(result);
              } catch (Exception ex) {
                call.reject("Unable to launch Android print dialog: " + ex.getMessage(), "PRINT_FAILED", ex);
              }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
              if (request != null && request.isForMainFrame() && settled.compareAndSet(false, true)) {
                CharSequence desc = error != null ? error.getDescription() : "Unknown render error";
                call.reject("Failed to render printable document: " + desc, "PRINT_RENDER_FAILED");
              }
            }
          }
        );

        printWebView.loadDataWithBaseURL(
          resolvedBaseUrl,
          html,
          "text/html; charset=UTF-8",
          "UTF-8",
          null
        );
      } catch (Exception ex) {
        call.reject("Failed to initialize Android WebView printer: " + ex.getMessage(), "PRINT_INIT_FAILED", ex);
      }
    });
  }

  @PluginMethod
  public void savePdfToDownloads(PluginCall call) {
    String rawFilename = call.getString("filename");
    String base64Data = call.getString("base64Data");
    String mimeType = call.getString("mimeType", DEFAULT_PDF_MIME);

    if (base64Data == null || base64Data.trim().isEmpty()) {
      call.reject("Missing PDF data", "MISSING_DATA");
      return;
    }

    String safeFilename = sanitizeFileName(rawFilename, "Hamko_ERP_Document", ".pdf");
    String resolvedMime = (mimeType == null || mimeType.trim().isEmpty()) ? DEFAULT_PDF_MIME : mimeType.trim();

    ioExecutor.execute(() -> {
      try {
        byte[] pdfBytes = Base64.decode(base64Data, Base64.DEFAULT);
        if (pdfBytes == null || pdfBytes.length == 0) {
          call.reject("Decoded PDF file is empty", "EMPTY_DATA");
          return;
        }

        Context context = getContext();
        if (context == null) {
          call.reject("Android context unavailable", "NO_CONTEXT");
          return;
        }

        // 1. Always write a shareable cache copy inside cacheDir/exports for Share & FileProvider fallback
        File exportsDir = getExportsCacheDir();
        File cacheFile = new File(exportsDir, safeFilename);
        try (FileOutputStream fos = new FileOutputStream(cacheFile)) {
          fos.write(pdfBytes);
          fos.flush();
        }
        String cacheFileUri = Uri.fromFile(cacheFile).toString();

        String contentUriStr = "";
        String displayPath = safeFilename;
        boolean savedToDownloads = false;

        // 2. Save to public Downloads/HamkoERP via MediaStore.Downloads on Android 10+ (API 29+)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          ContentResolver resolver = context.getContentResolver();
          Uri insertedUri = null;
          try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeFilename);
            values.put(MediaStore.MediaColumns.MIME_TYPE, resolvedMime);
            values.put(
              MediaStore.MediaColumns.RELATIVE_PATH,
              Environment.DIRECTORY_DOWNLOADS + File.separator + "HamkoERP"
            );
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);

            insertedUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (insertedUri != null) {
              try (OutputStream out = resolver.openOutputStream(insertedUri)) {
                if (out == null) {
                  throw new IOException("MediaStore returned null OutputStream");
                }
                out.write(pdfBytes);
                out.flush();
              }
              ContentValues publishValues = new ContentValues();
              publishValues.put(MediaStore.MediaColumns.IS_PENDING, 0);
              resolver.update(insertedUri, publishValues, null, null);

              savedToDownloads = true;
              contentUriStr = insertedUri.toString();
              displayPath = "Downloads/HamkoERP/" + safeFilename;
            }
          } catch (Exception mediaEx) {
            if (insertedUri != null) {
              try {
                resolver.delete(insertedUri, null, null);
              } catch (Exception ignored) {
                // Ignore cleanup failure
              }
            }
            // Fall back cleanly to cache FileProvider URI below
          }
        } else {
          // Android 7–9 (API 24–28): save into app-scoped external Downloads folder (no runtime permission needed)
          try {
            File extDownloads = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
            if (extDownloads != null) {
              File hamkoDir = new File(extDownloads, "HamkoERP");
              if (!hamkoDir.exists()) {
                hamkoDir.mkdirs();
              }
              File outFile = new File(hamkoDir, safeFilename);
              try (FileOutputStream fos = new FileOutputStream(outFile)) {
                fos.write(pdfBytes);
                fos.flush();
              }
              savedToDownloads = true;
              displayPath = "Downloads/HamkoERP/" + safeFilename;
            }
          } catch (Exception ignored) {
            // Fall back to cache FileProvider URI
          }
        }

        if (contentUriStr.isEmpty()) {
          Uri fpUri = FileProvider.getUriForFile(
            context,
            context.getPackageName() + ".fileprovider",
            cacheFile
          );
          contentUriStr = fpUri.toString();
        }

        JSObject result = new JSObject();
        result.put("savedToDownloads", savedToDownloads);
        result.put("contentUri", contentUriStr);
        result.put("cacheFileUri", cacheFileUri);
        result.put("displayPath", displayPath);
        result.put("filename", safeFilename);
        result.put("sizeBytes", pdfBytes.length);
        call.resolve(result);
      } catch (Exception ex) {
        call.reject("Failed to save PDF file: " + ex.getMessage(), "SAVE_PDF_FAILED", ex);
      }
    });
  }

  @PluginMethod
  public void openPdf(PluginCall call) {
    String contentUriStr = call.getString("contentUri");
    String cacheFileUriStr = call.getString("cacheFileUri");
    String mimeType = call.getString("mimeType", DEFAULT_PDF_MIME);
    String resolvedMime = (mimeType == null || mimeType.trim().isEmpty()) ? DEFAULT_PDF_MIME : mimeType.trim();

    Context context = getContext();
    if (context == null) {
      call.reject("Android context unavailable", "NO_CONTEXT");
      return;
    }

    Uri primaryUri = null;
    Uri fallbackCacheUri = null;

    if (cacheFileUriStr != null && cacheFileUriStr.startsWith("file://")) {
      String filePath = Uri.parse(cacheFileUriStr).getPath();
      if (filePath != null) {
        File cacheFile = new File(filePath);
        if (isInsideExportsCacheDir(cacheFile) && cacheFile.exists()) {
          fallbackCacheUri = FileProvider.getUriForFile(
            context,
            context.getPackageName() + ".fileprovider",
            cacheFile
          );
        }
      }
    }

    if (contentUriStr != null && contentUriStr.startsWith("content://")) {
      primaryUri = Uri.parse(contentUriStr);
    } else {
      primaryUri = fallbackCacheUri;
    }

    if (primaryUri == null) {
      call.reject("No valid PDF URI available to open", "INVALID_URI");
      return;
    }

    final Uri resolvedPrimary = primaryUri;
    final Uri resolvedFallback = fallbackCacheUri;

    Runnable launchViewer = () -> {
      try {
        Intent viewIntent = new Intent(Intent.ACTION_VIEW);
        viewIntent.setDataAndType(resolvedPrimary, resolvedMime);
        viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        viewIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

        AppCompatActivity activity = getActivity();
        if (activity != null && !activity.isFinishing()) {
          activity.startActivity(viewIntent);
        } else {
          context.startActivity(viewIntent);
        }
        JSObject res = new JSObject();
        res.put("opened", true);
        call.resolve(res);
      } catch (SecurityException secEx) {
        if (resolvedFallback != null && !resolvedFallback.equals(resolvedPrimary)) {
          try {
            Intent fallbackIntent = new Intent(Intent.ACTION_VIEW);
            fallbackIntent.setDataAndType(resolvedFallback, resolvedMime);
            fallbackIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            fallbackIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            AppCompatActivity activity = getActivity();
            if (activity != null && !activity.isFinishing()) {
              activity.startActivity(fallbackIntent);
            } else {
              context.startActivity(fallbackIntent);
            }
            JSObject res = new JSObject();
            res.put("opened", true);
            call.resolve(res);
            return;
          } catch (Exception ignored) {
            // Fall through to reject
          }
        }
        call.reject("Unable to open PDF viewer: " + secEx.getMessage(), "OPEN_PDF_FAILED", secEx);
      } catch (ActivityNotFoundException ex) {
        call.reject("No PDF viewer app found on this device", "NO_PDF_VIEWER", ex);
      } catch (IllegalArgumentException ex) {
        call.reject("Unable to open PDF viewer: " + ex.getMessage(), "OPEN_PDF_FAILED", ex);
      }
    };

    AppCompatActivity activity = getActivity();
    if (activity != null) {
      activity.runOnUiThread(launchViewer);
    } else {
      launchViewer.run();
    }
  }

  @Override
  protected void handleOnDestroy() {
    AppCompatActivity activity = getActivity();
    if (activity != null) {
      activity.runOnUiThread(this::cleanupPreviousPrintWebView);
    } else {
      cleanupPreviousPrintWebView();
    }
    ioExecutor.shutdownNow();
    super.handleOnDestroy();
  }
}
