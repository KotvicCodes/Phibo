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
import java.security.SecureRandom;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * The tags on disk: one file, replaced in one step so a crash cannot leave half
 * of it. Every save encrypts it with a new key, stored in front of the tags and
 * itself encrypted with a key that never leaves the phone's keystore. Keystores
 * are slow, and this way they handle 32 bytes instead of years of tags.
 */
final class TagStore {
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "phibo-tags";
    private static final String CIPHER = "AES/GCM/NoPadding";
    private static final int IV_BYTES = 12;
    private static final int TAG_BYTES = 16;
    private static final int KEY_BYTES = 32;
    private static final int SEALED_KEY_BYTES = IV_BYTES + KEY_BYTES + TAG_BYTES;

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

        if (key == null || stored.length <= SEALED_KEY_BYTES + IV_BYTES) {
            throw new GeneralSecurityException("unreadable");
        }

        byte[] fileKey = open(key, Arrays.copyOf(stored, SEALED_KEY_BYTES));
        byte[] tags =
                open(
                        new SecretKeySpec(fileKey, "AES"),
                        Arrays.copyOfRange(stored, SEALED_KEY_BYTES, stored.length));

        return new String(tags, StandardCharsets.UTF_8);
    }

    synchronized void save(String state) throws GeneralSecurityException, IOException {
        SecretKey key = findKey();
        byte[] fileKey = new byte[KEY_BYTES];
        new SecureRandom().nextBytes(fileKey);
        byte[] sealedKey = seal(key == null ? createKey() : key, fileKey);
        byte[] sealedTags =
                seal(new SecretKeySpec(fileKey, "AES"), state.getBytes(StandardCharsets.UTF_8));
        byte[] content = Arrays.copyOf(sealedKey, sealedKey.length + sealedTags.length);
        System.arraycopy(sealedTags, 0, content, sealedKey.length, sealedTags.length);

        FileOutputStream output = file.startWrite();

        try {
            output.write(content);
            output.getFD().sync();
        } catch (IOException error) {
            file.failWrite(output);
            throw error;
        }

        file.finishWrite(output);

        // finishWrite only logs its failures, so check what is really there.
        if (!Arrays.equals(content, file.readFully())) {
            throw new IOException("not written");
        }
    }

    /** The random IV, picked by the cipher, followed by the encrypted content. */
    private static byte[] seal(SecretKey key, byte[] content) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance(CIPHER);
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] encrypted = cipher.doFinal(content);
        byte[] sealed = Arrays.copyOf(cipher.getIV(), IV_BYTES + encrypted.length);
        System.arraycopy(encrypted, 0, sealed, IV_BYTES, encrypted.length);
        return sealed;
    }

    private static byte[] open(SecretKey key, byte[] sealed) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance(CIPHER);
        cipher.init(
                Cipher.DECRYPT_MODE,
                key,
                new GCMParameterSpec(TAG_BYTES * 8, sealed, 0, IV_BYTES));
        return cipher.doFinal(sealed, IV_BYTES, sealed.length - IV_BYTES);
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
