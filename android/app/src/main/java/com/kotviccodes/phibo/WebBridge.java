package com.kotviccodes.phibo;

import android.webkit.JavascriptInterface;

import java.io.IOException;
import java.security.GeneralSecurityException;

/**
 * Everything the page can ask for, described in src/mobile/bridge.ts. These
 * run on a WebView thread, never on the main one.
 */
final class WebBridge {
    private final MainActivity activity;
    private final TagStore store;

    WebBridge(MainActivity activity) {
        this.activity = activity;
        store = new TagStore(activity);
    }

    @JavascriptInterface
    public String load() throws GeneralSecurityException, IOException {
        String state = store.load();
        return state == null ? "" : state;
    }

    @JavascriptInterface
    public boolean save(String state) {
        try {
            store.save(state);
            return true;
        } catch (GeneralSecurityException | IOException | RuntimeException error) {
            return false;
        }
    }

    @JavascriptInterface
    public boolean erase() {
        try {
            store.erase();
            return true;
        } catch (GeneralSecurityException | IOException | RuntimeException error) {
            return false;
        }
    }

    @JavascriptInterface
    public void saveFile(String name, String text) {
        activity.runOnUiThread(() -> activity.saveFile(name, text));
    }

    @JavascriptInterface
    public void openFile() {
        activity.runOnUiThread(activity::openFile);
    }

    @JavascriptInterface
    public String takeFileResult() {
        return MainActivity.FILE_RESULT.getAndSet("");
    }

    @JavascriptInterface
    public String takeOpenedFile() {
        return MainActivity.OPENED_FILE.getAndSet("");
    }

    @JavascriptInterface
    public int getReminder() {
        return Reminder.get(activity);
    }

    @JavascriptInterface
    public void setReminder(int minutes) {
        activity.runOnUiThread(() -> activity.setReminder(minutes));
    }

    @JavascriptInterface
    public String getVersion() {
        return activity.getVersion();
    }
}
