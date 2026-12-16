package com.hamko.erp;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Native Capacitor Android plugin for in-app APK updates:
 * - Downloads signed APK directly into private app cache with real-time progress events
 * - Verifies HTTPS trusted hosts, GitHub release redirects, and APK ZIP header
 * - Handles Android 8+ REQUEST_INSTALL_PACKAGES ("Install unknown apps") settings flow
 * - Launches the native Android PackageInstaller dialog via FileProvider
 */
@CapacitorPlugin(name = "ApkInstaller")
public class ApkInstallerPlugin extends Plugin {

  private static final String UPDATES_SUBDIR = "updates";
  private static final String DEFAULT_APK_FILENAME = "Hamko-Erp-update.apk";
  private static final String EVENT_DOWNLOAD_PROGRESS = "downloadProgress";
  private static final int CONNECT_TIMEOUT_MS = 15_000;
  private static final int READ_TIMEOUT_MS = 30_000;
  private static final int MAX_REDIRECTS = 10;
  private static final int BUFFER_SIZE = 16 * 1024;
  private static final long MIN_VALID_APK_BYTES = 100 * 1024L;
  private static final long PROGRESS_THROTTLE_MS = 120L;

  private final ExecutorService downloadExecutor = Executors.newSingleThreadExecutor();
  private final AtomicBoolean isDownloading = new AtomicBoolean(false);
  private final AtomicBoolean cancelRequested = new AtomicBoolean(false);
  private final AtomicReference<HttpURLConnection> activeConnection = new AtomicReference<>(null);

  private boolean canInstallPackages() {
    Context context = getContext();
    if (context == null) return false;
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      return true;
    }
    return context.getPackageManager().canRequestPackageInstalls();
  }

  private File getUpdatesDir() {
    File dir = new File(getContext().getCacheDir(), UPDATES_SUBDIR);
    if (!dir.exists()) {
      dir.mkdirs();
    }
    return dir;
  }

  private String sanitizeFileName(String rawName) {
    if (rawName == null || rawName.trim().isEmpty()) {
      return DEFAULT_APK_FILENAME;
    }
    String cleaned = rawName.trim().replaceAll("[^A-Za-z0-9._-]", "-");
    while (cleaned.startsWith(".")) {
      cleaned = cleaned.substring(1);
    }
    if (cleaned.isEmpty()) {
      cleaned = DEFAULT_APK_FILENAME;
    }
    if (!cleaned.toLowerCase(Locale.US).endsWith(".apk")) {
      cleaned = cleaned + ".apk";
    }
    return cleaned;
  }

  private boolean isTrustedUrl(URL url) {
    if (url == null || !"https".equalsIgnoreCase(url.getProtocol())) {
      return false;
    }
    String host = url.getHost() != null ? url.getHost().toLowerCase(Locale.US) : "";
    String path = url.getPath() != null ? url.getPath().toLowerCase(Locale.US) : "";

    if ("github.com".equals(host) || "raw.githubusercontent.com".equals(host)) {
      return path.startsWith("/rabiulsabur-lab/hamko-erp/");
    }
    if ("hamko-erp.vercel.app".equals(host)) {
      return true;
    }
    return host.endsWith(".githubusercontent.com");
  }

  private boolean isValidApkZip(File file) {
    if (file == null || !file.exists() || !file.isFile() || file.length() < MIN_VALID_APK_BYTES) {
      return false;
    }
    byte[] header = new byte[4];
    try (FileInputStream fis = new FileInputStream(file)) {
      int read = fis.read(header);
      return read == 4
        && header[0] == 0x50
        && header[1] == 0x4B
        && header[2] == 0x03
        && header[3] == 0x04;
    } catch (IOException ignored) {
      return false;
    }
  }

  private void cleanupOldUpdates(File updatesDir) {
    File[] existing = updatesDir.listFiles();
    if (existing == null) return;
    for (File f : existing) {
      if (f != null && f.isFile()) {
        // Best-effort cleanup of stale update APKs and partial files
        f.delete();
      }
    }
  }

  private void emitProgress(int percent, long downloadedBytes, long totalBytes, boolean indeterminate) {
    JSObject data = new JSObject();
    data.put("percent", Math.max(0, Math.min(100, percent)));
    data.put("downloadedBytes", downloadedBytes);
    data.put("totalBytes", totalBytes);
    data.put("indeterminate", indeterminate);
    notifyListeners(EVENT_DOWNLOAD_PROGRESS, data);
  }

  private boolean isInsideUpdatesDir(File targetFile) {
    try {
      String updatesCanonical = getUpdatesDir().getCanonicalPath() + File.separator;
      String targetCanonical = targetFile.getCanonicalPath();
      return targetCanonical.startsWith(updatesCanonical);
    } catch (IOException ignored) {
      return false;
    }
  }

  private HttpURLConnection openFollowedConnection(String initialUrl) throws IOException {
    String currentUrlStr = initialUrl.trim().replace(" ", "%20");
    URI currentUri = URI.create(currentUrlStr);

    for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (cancelRequested.get()) {
        throw new IOException("DOWNLOAD_CANCELLED");
      }

      URL url = currentUri.toURL();
      if (!isTrustedUrl(url)) {
        throw new IOException("Untrusted APK download URL host: " + url.getHost());
      }

      HttpURLConnection conn = (HttpURLConnection) url.openConnection();
      conn.setInstanceFollowRedirects(false);
      conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
      conn.setReadTimeout(READ_TIMEOUT_MS);
      conn.setRequestMethod("GET");
      conn.setRequestProperty("User-Agent", "HamkoERP-Android-Updater/1.0");
      conn.setRequestProperty("Accept", "application/vnd.android.package-archive, application/octet-stream, */*");
      conn.setRequestProperty("Accept-Encoding", "identity");
      activeConnection.set(conn);

      int status = conn.getResponseCode();
      if (
        status == HttpURLConnection.HTTP_MOVED_PERM
          || status == HttpURLConnection.HTTP_MOVED_TEMP
          || status == HttpURLConnection.HTTP_SEE_OTHER
          || status == 307
          || status == 308
      ) {
        String location = conn.getHeaderField("Location");
        conn.disconnect();
        activeConnection.set(null);
        if (location == null || location.trim().isEmpty()) {
          throw new IOException("Redirect response missing Location header (HTTP " + status + ")");
        }
        String sanitizedLocation = location.trim().replace(" ", "%20");
        currentUri = currentUri.resolve(sanitizedLocation);
        continue;
      }

      if (status != HttpURLConnection.HTTP_OK) {
        conn.disconnect();
        activeConnection.set(null);
        throw new IOException("APK server returned HTTP " + status);
      }

      return conn;
    }

    throw new IOException("Too many redirects while downloading APK");
  }

  private void moveTempToTarget(File tempFile, File targetFile) throws IOException {
    if (targetFile.exists() && !targetFile.delete()) {
      throw new IOException("Unable to overwrite previous update file");
    }
    if (tempFile.renameTo(targetFile)) {
      return;
    }
    // Fallback copy if rename fails across filesystem boundaries
    try (
      InputStream in = new FileInputStream(tempFile);
      FileOutputStream out = new FileOutputStream(targetFile)
    ) {
      byte[] buf = new byte[BUFFER_SIZE];
      int len;
      while ((len = in.read(buf)) != -1) {
        out.write(buf, 0, len);
      }
      out.flush();
    } finally {
      tempFile.delete();
    }
  }

  @PluginMethod
  public void canRequestPackageInstalls(PluginCall call) {
    JSObject res = new JSObject();
    res.put("granted", canInstallPackages());
    call.resolve(res);
  }

  @PluginMethod
  public void openUnknownSourcesSettings(PluginCall call) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || canInstallPackages()) {
      JSObject res = new JSObject();
      res.put("granted", true);
      call.resolve(res);
      return;
    }

    try {
      Intent intent = new Intent(
        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
        Uri.parse("package:" + getContext().getPackageName())
      );
      startActivityForResult(call, intent, "handleUnknownSourcesResult");
    } catch (Exception ex) {
      call.reject("Unable to open unknown app sources settings: " + ex.getMessage(), ex);
    }
  }

  @ActivityCallback
  private void handleUnknownSourcesResult(PluginCall call, ActivityResult result) {
    if (call == null) return;
    JSObject res = new JSObject();
    res.put("granted", canInstallPackages());
    call.resolve(res);
  }

  @PluginMethod
  public void hasCachedApk(PluginCall call) {
    String filePath = call.getString("filePath");
    JSObject res = new JSObject();
    if (filePath == null || filePath.trim().isEmpty()) {
      res.put("exists", false);
      res.put("sizeBytes", 0);
      call.resolve(res);
      return;
    }
    File file = new File(filePath);
    boolean valid = isInsideUpdatesDir(file) && isValidApkZip(file);
    res.put("exists", valid);
    res.put("sizeBytes", valid ? file.length() : 0);
    call.resolve(res);
  }

  @PluginMethod
  public void cancelDownload(PluginCall call) {
    cancelRequested.set(true);
    HttpURLConnection conn = activeConnection.getAndSet(null);
    if (conn != null) {
      Thread closer = new Thread(() -> {
        try {
          conn.disconnect();
        } catch (Exception ignored) {
          // Ignore disconnect errors during cancellation
        }
      }, "hamko-apk-cancel");
      closer.setDaemon(true);
      closer.start();
    }
    JSObject res = new JSObject();
    res.put("cancelled", true);
    call.resolve(res);
  }

  @PluginMethod
  public void downloadApk(PluginCall call) {
    String url = call.getString("url");
    if (url == null || url.trim().isEmpty()) {
      call.reject("Missing required APK download URL");
      return;
    }

    if (!isDownloading.compareAndSet(false, true)) {
      call.reject("An APK download is already in progress", "DOWNLOAD_IN_PROGRESS");
      return;
    }

    cancelRequested.set(false);
    String safeFileName = sanitizeFileName(call.getString("fileName"));

    downloadExecutor.execute(() -> {
      File updatesDir = getUpdatesDir();
      File targetFile = new File(updatesDir, safeFileName);
      File tempFile = new File(updatesDir, safeFileName + ".part");
      HttpURLConnection conn = null;

      try {
        cleanupOldUpdates(updatesDir);
        emitProgress(0, 0L, -1L, true);

        conn = openFollowedConnection(url);
        long totalBytes = conn.getContentLengthLong();
        boolean indeterminate = totalBytes <= 0;
        emitProgress(0, 0L, totalBytes, indeterminate);

        long downloadedBytes = 0L;
        int lastPercent = -1;
        long lastEmitMs = 0L;

        try (
          InputStream rawIn = new BufferedInputStream(conn.getInputStream(), BUFFER_SIZE);
          FileOutputStream out = new FileOutputStream(tempFile)
        ) {
          byte[] buffer = new byte[BUFFER_SIZE];
          int bytesRead;
          while ((bytesRead = rawIn.read(buffer)) != -1) {
            if (cancelRequested.get()) {
              throw new IOException("DOWNLOAD_CANCELLED");
            }
            out.write(buffer, 0, bytesRead);
            downloadedBytes += bytesRead;

            long now = System.currentTimeMillis();
            int percent = indeterminate
              ? 0
              : (int) Math.min(99L, (downloadedBytes * 100L) / totalBytes);

            if (now - lastEmitMs >= PROGRESS_THROTTLE_MS || (!indeterminate && percent != lastPercent)) {
              lastEmitMs = now;
              lastPercent = percent;
              emitProgress(percent, downloadedBytes, totalBytes, indeterminate);
            }
          }
          out.flush();
        }

        if (cancelRequested.get()) {
          throw new IOException("DOWNLOAD_CANCELLED");
        }

        if (!isValidApkZip(tempFile)) {
          throw new IOException("Downloaded file is incomplete or not a valid Android APK");
        }

        moveTempToTarget(tempFile, targetFile);
        long finalSize = targetFile.length();
        emitProgress(100, finalSize, finalSize, false);

        JSObject result = new JSObject();
        result.put("filePath", targetFile.getAbsolutePath());
        result.put("sizeBytes", finalSize);
        call.resolve(result);
      } catch (Exception ex) {
        if (tempFile.exists()) {
          tempFile.delete();
        }
        String msg = ex.getMessage() != null ? ex.getMessage() : "APK download failed";
        if (cancelRequested.get() || "DOWNLOAD_CANCELLED".equals(msg)) {
          call.reject("Download cancelled", "DOWNLOAD_CANCELLED");
        } else {
          call.reject("Failed to download APK: " + msg, "DOWNLOAD_FAILED", ex);
        }
      } finally {
        HttpURLConnection current = activeConnection.getAndSet(null);
        if (current != null) {
          try {
            current.disconnect();
          } catch (Exception ignored) {
            // Ignore cleanup error
          }
        } else if (conn != null) {
          try {
            conn.disconnect();
          } catch (Exception ignored) {
            // Ignore cleanup error
          }
        }
        isDownloading.set(false);
      }
    });
  }

  @PluginMethod
  public void installApk(PluginCall call) {
    String filePath = call.getString("filePath");
    if (filePath == null || filePath.trim().isEmpty()) {
      call.reject("Missing downloaded APK filePath");
      return;
    }

    File apkFile = new File(filePath);
    if (!isInsideUpdatesDir(apkFile) || !isValidApkZip(apkFile)) {
      call.reject("Downloaded APK file is missing or corrupted", "INVALID_APK");
      return;
    }

    if (!canInstallPackages()) {
      JSObject res = new JSObject();
      res.put("started", false);
      res.put("needsPermission", true);
      res.put("filePath", apkFile.getAbsolutePath());
      call.resolve(res);
      return;
    }

    Context context = getContext();
    Uri apkUri;
    try {
      apkUri = FileProvider.getUriForFile(
        context,
        context.getPackageName() + ".fileprovider",
        apkFile
      );
    } catch (Exception ex) {
      call.reject("Failed to create FileProvider URI: " + ex.getMessage(), "FILE_PROVIDER_ERROR", ex);
      return;
    }

    Intent installIntent = new Intent(Intent.ACTION_VIEW);
    installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
    installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

    Runnable launchInstaller = () -> {
      try {
        AppCompatActivity activity = getActivity();
        if (activity != null && !activity.isFinishing()) {
          activity.startActivity(installIntent);
        } else {
          context.startActivity(installIntent);
        }
        JSObject res = new JSObject();
        res.put("started", true);
        res.put("needsPermission", false);
        res.put("filePath", apkFile.getAbsolutePath());
        call.resolve(res);
      } catch (ActivityNotFoundException | SecurityException | IllegalArgumentException ex) {
        call.reject("Unable to launch Android installer: " + ex.getMessage(), "INSTALL_INTENT_FAILED", ex);
      }
    };

    AppCompatActivity activity = getActivity();
    if (activity != null) {
      activity.runOnUiThread(launchInstaller);
    } else {
      launchInstaller.run();
    }
  }

  @Override
  protected void handleOnDestroy() {
    cancelRequested.set(true);
    HttpURLConnection conn = activeConnection.getAndSet(null);
    if (conn != null) {
      try {
        conn.disconnect();
      } catch (Exception ignored) {
        // Ignore cleanup error
      }
    }
    downloadExecutor.shutdownNow();
    super.handleOnDestroy();
  }
}
