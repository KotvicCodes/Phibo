package com.kotviccodes.phibo;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.DocumentsContract;
import android.view.View;
import android.view.WindowInsets;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.FrameLayout;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

public final class MainActivity extends Activity {
    private static final int SAVE_FILE = 1;
    private static final int OPEN_FILE = 2;
    private static final int ALLOW_NOTIFICATIONS = 3;

    private WebView page;
    private ValueCallback<Uri[]> openedFile;
    private int pendingReminder = Reminder.OFF;

    @Override
    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    protected void onCreate(Bundle savedState) {
        super.onCreate(savedState);
        WebView.setWebContentsDebuggingEnabled(
                (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);

        page = new PrivateWebView(this);
        page.setBackgroundColor(getColor(R.color.background));
        page.setWebViewClient(new PageClient(this));
        page.setWebChromeClient(new FilePicker());
        // Safe here: only the app's own files can load, in a single frame.
        page.addJavascriptInterface(new WebBridge(this), "phiboAndroid");

        WebSettings settings = page.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);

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

    @Override
    protected void onDestroy() {
        page.destroy();
        super.onDestroy();
    }

    // Android's back gesture is kept on the older path in the manifest.
    @Override
    @SuppressLint("GestureBackNavigation")
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (page.canGoBack()) {
            page.goBack();
        } else {
            super.onBackPressed();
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
                && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            pendingReminder = minutes;
            requestPermissions(
                    new String[] {Manifest.permission.POST_NOTIFICATIONS}, ALLOW_NOTIFICATIONS);
            return;
        }

        Reminder.set(this, minutes);
        tell("phibo-reminder", "changed");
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
        try {
            Files.write(pendingFile().toPath(), text.getBytes(StandardCharsets.UTF_8));
            startActivityForResult(
                    new Intent(Intent.ACTION_CREATE_DOCUMENT)
                            .addCategory(Intent.CATEGORY_OPENABLE)
                            .setType("application/octet-stream")
                            .putExtra(Intent.EXTRA_TITLE, name),
                    SAVE_FILE);
        } catch (IOException | ActivityNotFoundException error) {
            tell("phibo-file", "failed");
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        Uri target = result == RESULT_OK && data != null ? data.getData() : null;

        if (request == SAVE_FILE) {
            tell("phibo-file", target == null ? "cancelled" : writePendingFile(target));
            // Best effort: the content is encrypted and overwritten next time.
            boolean ignored = pendingFile().delete();
        } else if (request == OPEN_FILE && openedFile != null) {
            openedFile.onReceiveValue(target == null ? null : new Uri[] {target});
            openedFile = null;
        }
    }

    private File pendingFile() {
        return new File(getCacheDir(), "transfer.phibo");
    }

    private String writePendingFile(Uri target) {
        // "wt" also clears a longer file the user chose to replace.
        try (OutputStream output = getContentResolver().openOutputStream(target, "wt")) {
            if (output == null) {
                throw new IOException("no output");
            }
            Files.copy(pendingFile().toPath(), output);
            return "saved";
        } catch (IOException | RuntimeException error) {
            deleteDocument(target);
            return "failed";
        }
    }

    /** An empty file left behind would look like a finished one. */
    private void deleteDocument(Uri target) {
        try {
            DocumentsContract.deleteDocument(getContentResolver(), target);
        } catch (FileNotFoundException | RuntimeException error) {
            // Not every storage app allows it. The page already says it failed.
        }
    }

    /** Both arguments are fixed words from this class, never user data. */
    private void tell(String event, String detail) {
        page.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('"
                        + event
                        + "', { detail: '"
                        + detail
                        + "' }))",
                null);
    }

    private final class FilePicker extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(
                WebView view, ValueCallback<Uri[]> callback, FileChooserParams parameters) {
            if (openedFile != null) {
                openedFile.onReceiveValue(null);
            }

            openedFile = callback;

            try {
                startActivityForResult(
                        new Intent(Intent.ACTION_OPEN_DOCUMENT)
                                .addCategory(Intent.CATEGORY_OPENABLE)
                                .setType("*/*"),
                        OPEN_FILE);
                return true;
            } catch (ActivityNotFoundException error) {
                openedFile = null;
                return false;
            }
        }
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
