package com.kotviccodes.phibo;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.database.Cursor;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.FrameLayout;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.concurrent.atomic.AtomicReference;

public final class MainActivity extends Activity {
    private static final int SAVE_FILE = 1;
    private static final int OPEN_FILE = 2;
    private static final int ALLOW_NOTIFICATIONS = 3;
    private static final String PENDING_REMINDER = "pendingReminder";
    // Far above any file Phibo makes.
    private static final int MAX_FILE_BYTES = 32 * 1024 * 1024;

    /** Kept until the page asks, even if Android recreates the activity meanwhile. */
    static final AtomicReference<String> FILE_RESULT = new AtomicReference<>("");

    static final AtomicReference<String> OPENED_FILE = new AtomicReference<>("");

    /** The activity on screen, which can change while a file is still being copied. */
    private static WeakReference<MainActivity> current = new WeakReference<>(null);

    private WebView page;
    private int pendingReminder = Reminder.OFF;

    @Override
    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    protected void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        current = new WeakReference<>(this);

        if (savedState != null) {
            pendingReminder = savedState.getInt(PENDING_REMINDER, Reminder.OFF);
        }

        // Stopping the app in Android's settings also drops its alarm.
        Reminder.schedule(this);
        WebView.setWebContentsDebuggingEnabled(
                (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);

        page = new PrivateWebView(this);
        page.setBackgroundColor(getColor(R.color.background));
        page.setWebViewClient(new PageClient(this));
        // Safe here: only the app's own files can load, in a single frame.
        page.addJavascriptInterface(new WebBridge(this), "phiboAndroid");

        WebSettings settings = page.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        darkenOldWebView();

        FrameLayout frame = new FrameLayout(this);
        frame.addView(page);
        frame.setOnApplyWindowInsetsListener(MainActivity::avoidSystemBars);
        setContentView(frame);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // Keeps tags out of the app switcher. Screenshots still work.
            setRecentsScreenshotEnabled(false);
        }

        page.loadUrl(PageClient.URL);
    }

    // The phone can turn dark while the app is open, and starting again would
    // drop typed text. The page follows by itself once the theme has changed.
    @Override
    public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        setTheme(R.style.Phibo);
        getTheme().applyStyle(R.style.Phibo, true);

        Window window = getWindow();
        int background = getColor(R.color.background);
        boolean isLight = getResources().getBoolean(R.bool.is_light);
        window.setBackgroundDrawableResource(R.color.background);
        window.setStatusBarColor(background);
        page.setBackgroundColor(background);
        darkenOldWebView();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            int darkIcons =
                    WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                            | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            window.setNavigationBarColor(background);
            window.getInsetsController().setSystemBarsAppearance(isLight ? darkIcons : 0, darkIcons);
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            window.setNavigationBarColor(background);
            window.getDecorView()
                    .setSystemUiVisibility(
                            isLight
                                    ? View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
                                            | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
                                    : 0);
        }
    }

    /** A WebView from before mid-2022 does not read the theme. Newer ones ignore this. */
    private void darkenOldWebView() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            page.getSettings()
                    .setForceDark(
                            getResources().getBoolean(R.bool.is_light)
                                    ? WebSettings.FORCE_DARK_OFF
                                    : WebSettings.FORCE_DARK_ON);
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putInt(PENDING_REMINDER, pendingReminder);
    }

    @Override
    protected void onDestroy() {
        page.destroy();
        super.onDestroy();
    }

    // Android's back gesture is kept on the older path in the manifest. The app
    // moves to the background instead of closing, as Android 12 and later do
    // anyway, so a note typed just before is still saved.
    @Override
    @SuppressLint("GestureBackNavigation")
    public void onBackPressed() {
        if (PageClient.SETTINGS_URL.equals(page.getUrl())) {
            page.evaluateJavascript("location.replace('#')", null);
        } else {
            moveTaskToBack(true);
        }
    }

    /** From Android 15 apps draw behind the system bars, and always behind the keyboard. */
    private static WindowInsets avoidSystemBars(View view, WindowInsets insets) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Insets used =
                    insets.getInsets(
                            WindowInsets.Type.systemBars()
                                    | WindowInsets.Type.displayCutout()
                                    | WindowInsets.Type.ime());
            view.setPadding(used.left, used.top, used.right, used.bottom);
            return WindowInsets.CONSUMED;
        }
        return view.onApplyWindowInsets(insets);
    }

    String getVersion() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (PackageManager.NameNotFoundException impossible) {
            return "";
        }
    }

    void setReminder(int minutes) {
        if (minutes != Reminder.OFF
                && !getSystemService(NotificationManager.class).areNotificationsEnabled()) {
            // Before Android 13 only the system's settings can allow them again.
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                tell("phibo-reminder", "denied");
                return;
            }

            pendingReminder = minutes;
            requestPermissions(
                    new String[] {Manifest.permission.POST_NOTIFICATIONS}, ALLOW_NOTIFICATIONS);
            return;
        }

        Reminder.set(this, minutes);
        tell("phibo-reminder", "changed");
    }

    private static void finishFile(String result) {
        FILE_RESULT.set(result);
        tell("phibo-file", "");
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        if (request == ALLOW_NOTIFICATIONS) {
            boolean allowed =
                    results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED;

            if (allowed) {
                Reminder.set(this, pendingReminder);
            }

            tell("phibo-reminder", allowed ? "changed" : "denied");
        }
    }

    /**
     * The text is already encrypted. It waits in a private file, because Android
     * may restart the app while the save dialog is open.
     */
    void saveFile(String name, String text) {
        byte[] content = text.getBytes(StandardCharsets.UTF_8);

        if (content.length > MAX_FILE_BYTES) {
            finishFile("too large");
            return;
        }

        try {
            Files.write(pendingFile().toPath(), content);
            startActivityForResult(
                    new Intent(Intent.ACTION_CREATE_DOCUMENT)
                            .addCategory(Intent.CATEGORY_OPENABLE)
                            .setType("application/octet-stream")
                            .putExtra(Intent.EXTRA_TITLE, name),
                    SAVE_FILE);
        } catch (IOException | ActivityNotFoundException error) {
            finishFile("failed");
        }
    }

    /**
     * Read here rather than by the page, which then needs no access to files, and
     * a slow cloud drive cannot freeze it.
     */
    void openFile() {
        try {
            startActivityForResult(
                    new Intent(Intent.ACTION_OPEN_DOCUMENT)
                            .addCategory(Intent.CATEGORY_OPENABLE)
                            .setType("*/*"),
                    OPEN_FILE);
        } catch (ActivityNotFoundException error) {
            finishFile("unreadable");
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        Uri target = result == RESULT_OK && data != null ? data.getData() : null;

        if (request != SAVE_FILE && request != OPEN_FILE) {
            return;
        }

        // Cloud drives can take a while, which must not freeze the app.
        new Thread(
                        () -> {
                            String outcome =
                                    target == null
                                            ? "cancelled"
                                            : request == SAVE_FILE
                                                    ? writePendingFile(target)
                                                    : readOpenedFile(target);

                            if (request == SAVE_FILE) {
                                // Best effort: it is encrypted and overwritten next time.
                                boolean ignored = pendingFile().delete();
                            }

                            runOnUiThread(() -> finishFile(outcome));
                        })
                .start();
    }

    private String readOpenedFile(Uri source) {
        byte[] content = readIfPossible(source);

        if (content == null) {
            return "unreadable";
        }

        OPENED_FILE.set(new String(content, StandardCharsets.UTF_8));
        return "opened";
    }

    private File pendingFile() {
        return new File(getCacheDir(), "transfer.phibo");
    }

    /**
     * The target may be an older backup. Android cannot swap files in one step,
     * so its content is kept to put back, and one that cannot be read is left alone.
     */
    private String writePendingFile(Uri target) {
        byte[] content;

        try {
            content = Files.readAllBytes(pendingFile().toPath());
        } catch (IOException error) {
            return "failed";
        }

        byte[] previous = readIfPossible(target);

        if (previous == null && !isKnownEmpty(target)) {
            return "failed";
        }

        try {
            write(target, content);
            return "saved";
        } catch (IOException | RuntimeException error) {
            return restoreDocument(target, previous) ? "failed" : "damaged";
        }
    }

    /** Some storage apps refuse to read a file that was only just made. */
    private boolean isKnownEmpty(Uri target) {
        try (Cursor row =
                getContentResolver()
                        .query(target, new String[] {OpenableColumns.SIZE}, null, null, null)) {
            return row != null && row.moveToFirst() && !row.isNull(0) && row.getLong(0) == 0;
        } catch (RuntimeException error) {
            return false;
        }
    }

    /** Null when it cannot be read. */
    private byte[] readIfPossible(Uri source) {
        try (InputStream input = getContentResolver().openInputStream(source)) {
            if (input == null) {
                return null;
            }

            ByteArrayOutputStream content = new ByteArrayOutputStream();
            byte[] buffer = new byte[64 * 1024];

            for (int count = input.read(buffer); count >= 0; count = input.read(buffer)) {
                content.write(buffer, 0, count);

                if (content.size() > MAX_FILE_BYTES) {
                    return null;
                }
            }

            return content.toByteArray();
        } catch (IOException | RuntimeException error) {
            return null;
        }
    }

    private void write(Uri target, byte[] content) throws IOException {
        // "wt" also clears a longer file the user chose to replace.
        try (OutputStream output = getContentResolver().openOutputStream(target, "wt")) {
            if (output == null) {
                throw new IOException("no output");
            }
            output.write(content);
        }
    }

    /** False when an older file could not be put back. */
    private boolean restoreDocument(Uri target, byte[] previous) {
        if (previous != null && previous.length > 0) {
            try {
                write(target, previous);
                return true;
            } catch (IOException | RuntimeException error) {
                return false;
            }
        }

        try {
            // New, so the dialog made it. Left there, it would look finished.
            DocumentsContract.deleteDocument(getContentResolver(), target);
        } catch (IOException | RuntimeException error) {
            // Not every storage app allows it. The page says that it failed.
        }
        return true;
    }

    /** Both arguments are fixed words from this class, never user data. */
    private static void tell(String event, String detail) {
        MainActivity activity = current.get();

        if (activity == null || activity.isDestroyed()) {
            return;
        }

        activity.page.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('"
                        + event
                        + "', { detail: '"
                        + detail
                        + "' }))",
                null);
    }

    /** Asks keyboards not to learn from tags and notes, and password apps to stay out. */
    private static final class PrivateWebView extends WebView {
        PrivateWebView(Context context) {
            super(context);
            setImportantForAutofill(IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo info) {
            InputConnection connection = super.onCreateInputConnection(info);
            info.imeOptions |= EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING;
            return connection;
        }
    }
}
