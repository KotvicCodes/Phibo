package com.kotviccodes.phibo;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * The tags on disk: one file, encrypted with a key that never leaves the
 * phone's keystore, and replaced in one step so a crash cannot leave half of it.
 */
final class TagStore {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "phibo-tags";
    private static final String CIPHER = "AES/GCM/NoPadding";
    private static final int IV_BYTES = 12;
    private static final int TAG_BITS = 128;

    private final AtomicFile file;

    TagStore(Context context) {
        file = new AtomicFile(new File(context.getFilesDir(), "tags.bin"));
    }

    /** Null before the first save. Throws when a stored file cannot be read. */
    synchronized String load() throws GeneralSecurityException, IOException {
        final byte[] stored;

        try {
            stored = file.readFully();
        } catch (java.io.FileNotFoundException missing) {
            if (file.getBaseFile().exists()) {
                throw missing;
            }
            return null;
        }

        SecretKey key = findKey();

        if (key == null || stored.length <= IV_BYTES) {
            throw new GeneralSecurityException("unreadable");
        }

        Cipher cipher = Cipher.getInstance(CIPHER);
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, stored, 0, IV_BYTES));

        return new String(
                cipher.doFinal(stored, IV_BYTES, stored.length - IV_BYTES),
                StandardCharsets.UTF_8);
    }

    synchronized void save(String state) throws GeneralSecurityException, IOException {
        SecretKey key = findKey();
        Cipher cipher = Cipher.getInstance(CIPHER);
        // The keystore picks a new random IV for every save.
        cipher.init(Cipher.ENCRYPT_MODE, key == null ? createKey() : key);
        byte[] encrypted = cipher.doFinal(state.getBytes(StandardCharsets.UTF_8));
        byte[] content = Arrays.copyOf(cipher.getIV(), IV_BYTES + encrypted.length);
        System.arraycopy(encrypted, 0, content, IV_BYTES, encrypted.length);

        FileOutputStream output = file.startWrite();

        try {
            output.write(content);
            file.finishWrite(output);
        } catch (IOException error) {
            file.failWrite(output);
            throw error;
        }
    }

    /** Deleting the key first makes any leftover copy of the file useless. */
    synchronized void erase() throws GeneralSecurityException, IOException {
        openKeyStore().deleteEntry(KEY_ALIAS);
        file.delete();

        if (file.getBaseFile().exists()) {
            throw new IOException("not deleted");
        }
    }

    private static KeyStore openKeyStore() throws GeneralSecurityException, IOException {
        KeyStore keyStore = KeyStore.getInstance(KEYSTORE);
        keyStore.load(null);
        return keyStore;
    }

    private static SecretKey findKey() throws GeneralSecurityException, IOException {
        return (SecretKey) openKeyStore().getKey(KEY_ALIAS, null);
    }

    private static SecretKey createKey() throws GeneralSecurityException {
        KeyGenerator generator =
                KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(
                new KeyGenParameterSpec.Builder(
                                KEY_ALIAS,
                                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(256)
                        .build());
        return generator.generateKey();
    }
}
