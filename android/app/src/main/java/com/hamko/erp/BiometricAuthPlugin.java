package com.hamko.erp;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import androidx.annotation.NonNull;
import androidx.appcompat.app.AppCompatActivity;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.spec.MGF1ParameterSpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.OAEPParameterSpec;
import javax.crypto.spec.PSource;
import javax.crypto.spec.SecretKeySpec;

/**
 * Hardware-backed Android Biometric Vault Plugin for Hamko ERP:
 * - Generates an AndroidKeyStore RSA-2048 keypair bound to BIOMETRIC_STRONG hardware auth
 *   and invalidated automatically if new biometrics are enrolled on the OS.
 * - Uses hybrid envelope encryption (random ephemeral AES-256-GCM DEK wrapped by the
 *   AndroidKeyStore RSA PublicKey) so rotated Supabase refresh tokens can be re-encrypted
 *   silently in the background while decryption strictly requires Android BiometricPrompt
 *   hardware verification via CryptoObject.
 * - Stores ONLY ciphertext inside MODE_PRIVATE SharedPreferences (with allowBackup="false").
 */
@CapacitorPlugin(name = "BiometricAuth")
public class BiometricAuthPlugin extends Plugin {

  private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
  private static final String KEY_ALIAS = "hamko_erp_biometric_rsa_v1";
  private static final String PREFS_NAME = "hamko_erp_biometric_vault_v1";
  private static final String PREF_WRAPPED_KEY = "wrapped_dek";
  private static final String PREF_IV = "aes_iv";
  private static final String PREF_CIPHERTEXT = "ciphertext";

  private static final String RSA_TRANSFORMATION = "RSA/ECB/OAEPWithSHA-256AndMGF1Padding";
  private static final String AES_TRANSFORMATION = "AES/GCM/NoPadding";
  private static final int GCM_TAG_BITS = 128;
  private static final int GCM_IV_BYTES = 12;

  // Class-level lock preventing duplicate/overlapping Android BiometricPrompt sheets on rapid launch/resume
  private final AtomicBoolean promptInFlight = new AtomicBoolean(false);

  private SharedPreferences getVaultPrefs() {
    return getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
  }

  private OAEPParameterSpec createOaepSpec() {
    return new OAEPParameterSpec(
      "SHA-256",
      "MGF1",
      MGF1ParameterSpec.SHA1,
      PSource.PSpecified.DEFAULT
    );
  }

  private boolean hasStoredCiphertext() {
    SharedPreferences prefs = getVaultPrefs();
    String wrapped = prefs.getString(PREF_WRAPPED_KEY, null);
    String iv = prefs.getString(PREF_IV, null);
    String ct = prefs.getString(PREF_CIPHERTEXT, null);
    return wrapped != null && !wrapped.isEmpty()
      && iv != null && !iv.isEmpty()
      && ct != null && !ct.isEmpty();
  }

  private boolean hasKeystoreEntry() {
    try {
      KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
      ks.load(null);
      return ks.containsAlias(KEY_ALIAS);
    } catch (Exception ignored) {
      return false;
    }
  }

  private void deleteKeystoreAndVault() {
    try {
      getVaultPrefs().edit().clear().commit();
    } catch (Exception ignored) {
      // ignore
    }
    try {
      KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
      ks.load(null);
      if (ks.containsAlias(KEY_ALIAS)) {
        ks.deleteEntry(KEY_ALIAS);
      }
    } catch (Exception ignored) {
      // ignore
    }
  }

  @SuppressWarnings("deprecation")
  private void generateHardwareBiometricKeyPair() throws Exception {
    KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
    ks.load(null);
    if (ks.containsAlias(KEY_ALIAS)) {
      ks.deleteEntry(KEY_ALIAS);
    }

    KeyPairGenerator kpg = KeyPairGenerator.getInstance(
      KeyProperties.KEY_ALGORITHM_RSA,
      ANDROID_KEYSTORE
    );

    KeyGenParameterSpec.Builder specBuilder = new KeyGenParameterSpec.Builder(
      KEY_ALIAS,
      KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
    )
      .setKeySize(2048)
      .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA1)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_OAEP)
      .setUserAuthenticationRequired(true)
      .setInvalidatedByBiometricEnrollment(true);

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      specBuilder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG);
    } else {
      specBuilder.setUserAuthenticationValidityDurationSeconds(-1);
    }

    kpg.initialize(specBuilder.build());
    kpg.generateKeyPair();
  }

  private Cipher initRsaDecryptCipher() throws Exception {
    KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
    ks.load(null);
    PrivateKey privateKey = (PrivateKey) ks.getKey(KEY_ALIAS, null);
    if (privateKey == null) {
      throw new IllegalStateException("Biometric keystore private key not found");
    }
    Cipher cipher = Cipher.getInstance(RSA_TRANSFORMATION);
    cipher.init(Cipher.DECRYPT_MODE, privateKey, createOaepSpec());
    return cipher;
  }

  private void encryptAndPersistWithPublicKey(String plaintext) throws Exception {
    KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
    ks.load(null);
    java.security.cert.Certificate cert = ks.getCertificate(KEY_ALIAS);
    if (cert == null || cert.getPublicKey() == null) {
      throw new IllegalStateException("Biometric keystore public key not found");
    }

    // Extract standard X.509 PublicKey so encrypting rotated refresh tokens works without user prompt
    PublicKey unrestrictedPubKey = KeyFactory.getInstance("RSA")
      .generatePublic(new X509EncodedKeySpec(cert.getPublicKey().getEncoded()));

    // 1. Generate ephemeral 256-bit AES key + 96-bit GCM IV
    KeyGenerator aesGen = KeyGenerator.getInstance("AES");
    aesGen.init(256);
    SecretKey ephemeralDek = aesGen.generateKey();

    byte[] iv = new byte[GCM_IV_BYTES];
    new SecureRandom().nextBytes(iv);

    // 2. Encrypt payload with AES-256-GCM
    Cipher aesCipher = Cipher.getInstance(AES_TRANSFORMATION);
    aesCipher.init(Cipher.ENCRYPT_MODE, ephemeralDek, new GCMParameterSpec(GCM_TAG_BITS, iv));
    byte[] ciphertext = aesCipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8));

    // 3. Wrap ephemeral AES key with hardware-bound AndroidKeyStore RSA PublicKey
    Cipher rsaCipher = Cipher.getInstance(RSA_TRANSFORMATION);
    rsaCipher.init(Cipher.ENCRYPT_MODE, unrestrictedPubKey, createOaepSpec());
    byte[] wrappedDek = rsaCipher.doFinal(ephemeralDek.getEncoded());

    // 4. Persist ONLY ciphertext + wrapped DEK + IV in private SharedPreferences
    boolean committed = getVaultPrefs()
      .edit()
      .putString(PREF_WRAPPED_KEY, Base64.encodeToString(wrappedDek, Base64.NO_WRAP))
      .putString(PREF_IV, Base64.encodeToString(iv, Base64.NO_WRAP))
      .putString(PREF_CIPHERTEXT, Base64.encodeToString(ciphertext, Base64.NO_WRAP))
      .commit();

    if (!committed) {
      throw new IllegalStateException("Failed to persist encrypted biometric vault");
    }
  }

  private String decryptVaultWithAuthenticatedCipher(Cipher authenticatedRsaCipher) throws Exception {
    SharedPreferences prefs = getVaultPrefs();
    String wrappedB64 = prefs.getString(PREF_WRAPPED_KEY, null);
    String ivB64 = prefs.getString(PREF_IV, null);
    String ctB64 = prefs.getString(PREF_CIPHERTEXT, null);
    if (wrappedB64 == null || ivB64 == null || ctB64 == null) {
      throw new IllegalStateException("Biometric vault is empty");
    }

    byte[] wrappedDek = Base64.decode(wrappedB64, Base64.NO_WRAP);
    byte[] iv = Base64.decode(ivB64, Base64.NO_WRAP);
    byte[] ciphertext = Base64.decode(ctB64, Base64.NO_WRAP);

    byte[] rawDek = authenticatedRsaCipher.doFinal(wrappedDek);
    SecretKeySpec dekSpec = new SecretKeySpec(rawDek, "AES");

    Cipher aesCipher = Cipher.getInstance(AES_TRANSFORMATION);
    aesCipher.init(Cipher.DECRYPT_MODE, dekSpec, new GCMParameterSpec(GCM_TAG_BITS, iv));
    byte[] plainBytes = aesCipher.doFinal(ciphertext);
    return new String(plainBytes, StandardCharsets.UTF_8);
  }

  private boolean isCancelErrorCode(int errorCode) {
    return errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON
      || errorCode == BiometricPrompt.ERROR_USER_CANCELED
      || errorCode == BiometricPrompt.ERROR_CANCELED;
  }

  private boolean isLockoutErrorCode(int errorCode) {
    return errorCode == BiometricPrompt.ERROR_LOCKOUT
      || errorCode == BiometricPrompt.ERROR_LOCKOUT_PERMANENT;
  }

  @PluginMethod
  public void isAvailable(PluginCall call) {
    try {
      BiometricManager bm = BiometricManager.from(getContext());
      int canAuth = bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG);
      boolean available = (canAuth == BiometricManager.BIOMETRIC_SUCCESS);
      boolean hasSecret = hasKeystoreEntry() && hasStoredCiphertext();

      String statusStr;
      switch (canAuth) {
        case BiometricManager.BIOMETRIC_SUCCESS:
          statusStr = "AVAILABLE";
          break;
        case BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED:
          statusStr = "NONE_ENROLLED";
          break;
        case BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE:
          statusStr = "NO_HARDWARE";
          break;
        case BiometricManager.BIOMETRIC_ERROR_HW_UNAVAILABLE:
          statusStr = "HW_UNAVAILABLE";
          break;
        default:
          statusStr = "UNAVAILABLE";
          break;
      }

      JSObject ret = new JSObject();
      ret.put("available", available);
      ret.put("status", statusStr);
      ret.put("hasSecret", available && hasSecret);
      ret.put("biometryType", "fingerprint");
      call.resolve(ret);
    } catch (Exception e) {
      JSObject ret = new JSObject();
      ret.put("available", false);
      ret.put("status", "ERROR");
      ret.put("hasSecret", false);
      ret.put("error", e.getMessage());
      call.resolve(ret);
    }
  }

  @PluginMethod
  public void enrollSecret(PluginCall call) {
    final String secret = call.getString("secret", "");
    final String title = call.getString("title", "Enable Fingerprint Login");
    final String subtitle = call.getString("subtitle", "Touch the fingerprint sensor to enable quick sign-in");
    final String negativeButtonText = call.getString("negativeButtonText", "Cancel");

    if (secret == null || secret.trim().isEmpty()) {
      call.reject("Secret payload is required for biometric enrollment", "INVALID_SECRET");
      return;
    }

    BiometricManager bm = BiometricManager.from(getContext());
    if (bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) != BiometricManager.BIOMETRIC_SUCCESS) {
      JSObject ret = new JSObject();
      ret.put("enrolled", false);
      ret.put("code", "BIOMETRIC_UNAVAILABLE");
      ret.put("message", "Biometric authentication is not set up on this device.");
      call.resolve(ret);
      return;
    }

    final AppCompatActivity activity = getActivity();
    if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
      call.reject("Activity unavailable for biometric prompt", "ACTIVITY_UNAVAILABLE");
      return;
    }

    if (!promptInFlight.compareAndSet(false, true)) {
      JSObject ret = new JSObject();
      ret.put("enrolled", false);
      ret.put("cancelled", true);
      ret.put("code", "ALREADY_IN_PROGRESS");
      call.resolve(ret);
      return;
    }

    activity.runOnUiThread(() -> {
      final AtomicBoolean settled = new AtomicBoolean(false);
      try {
        generateHardwareBiometricKeyPair();
        Cipher verifyCipher = initRsaDecryptCipher();
        BiometricPrompt.CryptoObject cryptoObject = new BiometricPrompt.CryptoObject(verifyCipher);

        Executor executor = ContextCompat.getMainExecutor(activity);
        BiometricPrompt prompt = new BiometricPrompt(
          activity,
          executor,
          new BiometricPrompt.AuthenticationCallback() {
            @Override
            public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
              if (!settled.compareAndSet(false, true)) return;
              promptInFlight.set(false);
              try {
                encryptAndPersistWithPublicKey(secret);
                JSObject ret = new JSObject();
                ret.put("enrolled", true);
                call.resolve(ret);
              } catch (Exception ex) {
                deleteKeystoreAndVault();
                JSObject ret = new JSObject();
                ret.put("enrolled", false);
                ret.put("code", "ENCRYPT_FAILED");
                ret.put("message", ex.getMessage() != null ? ex.getMessage() : "Failed to secure biometric session");
                call.resolve(ret);
              }
            }

            @Override
            public void onAuthenticationError(int errorCode, @NonNull CharSequence errString) {
              if (!settled.compareAndSet(false, true)) return;
              promptInFlight.set(false);
              deleteKeystoreAndVault();
              JSObject ret = new JSObject();
              ret.put("enrolled", false);
              ret.put("cancelled", isCancelErrorCode(errorCode));
              ret.put("code", isLockoutErrorCode(errorCode) ? "LOCKOUT" : (isCancelErrorCode(errorCode) ? "CANCELLED" : "AUTH_ERROR"));
              ret.put("message", errString.toString());
              call.resolve(ret);
            }

            @Override
            public void onAuthenticationFailed() {
              // Keep prompt open for retry until user cancels or OS locks out
            }
          }
        );

        BiometricPrompt.PromptInfo promptInfo = new BiometricPrompt.PromptInfo.Builder()
          .setTitle(title)
          .setSubtitle(subtitle)
          .setNegativeButtonText(negativeButtonText)
          .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
          .setConfirmationRequired(false)
          .build();

        prompt.authenticate(promptInfo, cryptoObject);
      } catch (Exception e) {
        if (!settled.compareAndSet(false, true)) return;
        promptInFlight.set(false);
        deleteKeystoreAndVault();
        JSObject ret = new JSObject();
        ret.put("enrolled", false);
        ret.put("code", "KEYSTORE_ERROR");
        ret.put("message", e.getMessage() != null ? e.getMessage() : "Unable to initialize biometric keystore");
        call.resolve(ret);
      }
    });
  }

  /**
   * Silently re-encrypts a rotated Supabase refresh token using the hardware-bound RSA PublicKey
   * without prompting the user again. Fails safely if no enrolled keypair exists.
   */
  @PluginMethod
  public void updateSecret(PluginCall call) {
    final String secret = call.getString("secret", "");
    if (secret == null || secret.trim().isEmpty()) {
      JSObject ret = new JSObject();
      ret.put("updated", false);
      ret.put("code", "INVALID_SECRET");
      call.resolve(ret);
      return;
    }

    if (!hasKeystoreEntry() || !hasStoredCiphertext()) {
      JSObject ret = new JSObject();
      ret.put("updated", false);
      ret.put("code", "NOT_ENROLLED");
      call.resolve(ret);
      return;
    }

    try {
      encryptAndPersistWithPublicKey(secret);
      JSObject ret = new JSObject();
      ret.put("updated", true);
      call.resolve(ret);
    } catch (Exception e) {
      JSObject ret = new JSObject();
      ret.put("updated", false);
      ret.put("code", "UPDATE_FAILED");
      ret.put("message", e.getMessage() != null ? e.getMessage() : "Failed to rotate biometric token");
      call.resolve(ret);
    }
  }

  @PluginMethod
  public void unlockSecret(PluginCall call) {
    final String title = call.getString("title", "Sign in to Hamko ERP");
    final String subtitle = call.getString("subtitle", "Touch the fingerprint sensor to unlock");
    final String negativeButtonText = call.getString("negativeButtonText", "Use Password");

    if (!hasKeystoreEntry() || !hasStoredCiphertext()) {
      JSObject ret = new JSObject();
      ret.put("unlocked", false);
      ret.put("code", "NOT_ENROLLED");
      ret.put("message", "Fingerprint login is not enabled on this device.");
      call.resolve(ret);
      return;
    }

    BiometricManager bm = BiometricManager.from(getContext());
    if (bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) != BiometricManager.BIOMETRIC_SUCCESS) {
      JSObject ret = new JSObject();
      ret.put("unlocked", false);
      ret.put("code", "BIOMETRIC_UNAVAILABLE");
      ret.put("message", "Biometric authentication is currently unavailable.");
      call.resolve(ret);
      return;
    }

    final AppCompatActivity activity = getActivity();
    if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
      call.reject("Activity unavailable for biometric prompt", "ACTIVITY_UNAVAILABLE");
      return;
    }

    if (!promptInFlight.compareAndSet(false, true)) {
      JSObject ret = new JSObject();
      ret.put("unlocked", false);
      ret.put("cancelled", true);
      ret.put("code", "ALREADY_IN_PROGRESS");
      call.resolve(ret);
      return;
    }

    activity.runOnUiThread(() -> {
      final AtomicBoolean settled = new AtomicBoolean(false);
      try {
        Cipher decryptCipher = initRsaDecryptCipher();
        BiometricPrompt.CryptoObject cryptoObject = new BiometricPrompt.CryptoObject(decryptCipher);

        Executor executor = ContextCompat.getMainExecutor(activity);
        BiometricPrompt prompt = new BiometricPrompt(
          activity,
          executor,
          new BiometricPrompt.AuthenticationCallback() {
            @Override
            public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
              if (!settled.compareAndSet(false, true)) return;
              promptInFlight.set(false);
              try {
                BiometricPrompt.CryptoObject authCrypto = result.getCryptoObject();
                if (authCrypto == null || authCrypto.getCipher() == null) {
                  throw new IllegalStateException("Hardware CryptoObject cipher unavailable");
                }
                String decrypted = decryptVaultWithAuthenticatedCipher(authCrypto.getCipher());
                JSObject ret = new JSObject();
                ret.put("unlocked", true);
                ret.put("secret", decrypted);
                call.resolve(ret);
              } catch (Exception ex) {
                deleteKeystoreAndVault();
                JSObject ret = new JSObject();
                ret.put("unlocked", false);
                ret.put("code", "DECRYPT_FAILED");
                ret.put("message", "Saved biometric session could not be decrypted. Please sign in with your password.");
                call.resolve(ret);
              }
            }

            @Override
            public void onAuthenticationError(int errorCode, @NonNull CharSequence errString) {
              if (!settled.compareAndSet(false, true)) return;
              promptInFlight.set(false);
              JSObject ret = new JSObject();
              ret.put("unlocked", false);
              ret.put("cancelled", isCancelErrorCode(errorCode));
              ret.put("code", isLockoutErrorCode(errorCode) ? "LOCKOUT" : (isCancelErrorCode(errorCode) ? "CANCELLED" : "AUTH_ERROR"));
              ret.put("message", errString.toString());
              call.resolve(ret);
            }

            @Override
            public void onAuthenticationFailed() {
              // Prompt stays visible for user retry
            }
          }
        );

        BiometricPrompt.PromptInfo promptInfo = new BiometricPrompt.PromptInfo.Builder()
          .setTitle(title)
          .setSubtitle(subtitle)
          .setNegativeButtonText(negativeButtonText)
          .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
          .setConfirmationRequired(false)
          .build();

        prompt.authenticate(promptInfo, cryptoObject);
      } catch (KeyPermanentlyInvalidatedException invEx) {
        if (!settled.compareAndSet(false, true)) return;
        promptInFlight.set(false);
        // OS fingerprint enrollment changed — auto-wipe stale binding
        deleteKeystoreAndVault();
        JSObject ret = new JSObject();
        ret.put("unlocked", false);
        ret.put("code", "KEY_INVALIDATED");
        ret.put("message", "Device biometrics changed. Please sign in with your password to re-enable fingerprint login.");
        call.resolve(ret);
      } catch (Exception e) {
        if (!settled.compareAndSet(false, true)) return;
        promptInFlight.set(false);
        JSObject ret = new JSObject();
        ret.put("unlocked", false);
        ret.put("code", "KEYSTORE_ERROR");
        ret.put("message", e.getMessage() != null ? e.getMessage() : "Unable to start biometric authentication");
        call.resolve(ret);
      }
    });
  }

  @PluginMethod
  public void clearSecret(PluginCall call) {
    deleteKeystoreAndVault();
    JSObject ret = new JSObject();
    ret.put("cleared", true);
    call.resolve(ret);
  }
}
