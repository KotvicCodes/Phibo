package com.kotviccodes.phibo;

import android.content.res.AssetManager;
import android.net.Uri;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Map;

/** Serves the page from the APK and refuses every other request. */
final class PageClient extends WebViewClient {
    // ".invalid" never resolves, so nothing outside can answer for it.
    private static final String HOST = "phibo.invalid";
    static final String URL = "https://" + HOST + "/index.html";
    static final String SETTINGS_URL = URL + "#settings";

    private static final String POLICY =
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; "
                    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    private static final Map<String, String> TYPES =
            Map.of("html", "text/html", "js", "text/javascript", "css", "text/css");

    private final MainActivity activity;

    PageClient(MainActivity activity) {
        this.activity = activity;
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        return true;
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri url = request.getUrl();
        String path = url.getPath();

        if (!"https".equals(url.getScheme()) || !HOST.equals(url.getAuthority()) || path == null) {
            return refuse();
        }

        String type = TYPES.get(path.substring(path.lastIndexOf('.') + 1));

        if (type == null || path.contains("..")) {
            return refuse();
        }

        try {
            InputStream content =
                    activity.getAssets().open("web" + path, AssetManager.ACCESS_STREAMING);
            return new WebResourceResponse(
                    type,
                    "utf-8",
                    200,
                    "OK",
                    Map.of(
                            "Content-Security-Policy", POLICY,
                            "X-Content-Type-Options", "nosniff",
                            "Cache-Control", "no-store"),
                    content);
        } catch (IOException missing) {
            return refuse();
        }
    }

    private static WebResourceResponse refuse() {
        return new WebResourceResponse(
                "text/plain",
                "utf-8",
                403,
                "Forbidden",
                Map.of(),
                new ByteArrayInputStream(new byte[0]));
    }

    /** Android may end the page's process for memory. Tags are already saved. */
    @Override
    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        activity.recreate();
        return true;
    }
}
