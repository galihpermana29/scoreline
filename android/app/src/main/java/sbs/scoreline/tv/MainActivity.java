package sbs.scoreline.tv;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Log;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Shows scoreline.sbs full screen in a WebView, so the remote's D-pad moves focus through the page
 * instead of steering a browser's pointer.
 */
public class MainActivity extends Activity {

    private static final String HOME_URL = "http://192.168.1.32:5188/";
    private static final String TAG = "ScorelineTV";
    /** The TV only suspends on power-off, so a page left open would otherwise never pick up a new deploy. */
    private static final long RELOAD_AFTER_MS = 60 * 60 * 1000L;
    /**
     * Offers the remote's Back to the page as an Escape keydown and reports whether the page used it
     * (defaultPrevented), so the site's own order - close a menu or dialog, then leave the match -
     * runs before the app falls back to history.
     */
    private static final String OFFER_BACK_TO_PAGE =
            "(function(){var e=new KeyboardEvent('keydown',{key:'Escape',code:'Escape',keyCode:27,"
                    + "bubbles:true,cancelable:true});(document.activeElement||document.body).dispatchEvent(e);"
                    + "return e.defaultPrevented;})()";

    private FrameLayout root;
    private WebView webView;
    private TextView offlineView;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private long pausedAt;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        webView = createWebView();
        offlineView = createOfflineView();
        root.addView(webView, matchParent());
        root.addView(offlineView, matchParent());
        setContentView(root);

        webView.loadUrl(HOME_URL);
        webView.requestFocus();
    }

    private WebView createWebView() {
        WebView view = new WebView(this);
        view.setBackgroundColor(Color.BLACK);
        view.setFocusable(true);
        view.setFocusableInTouchMode(true);

        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setSupportMultipleWindows(false);
        settings.setUserAgentString(settings.getUserAgentString() + " ScorelineTV/1.0");
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true);

        view.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest request) {
                return rewriteExternalPlayer(request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                // Keep web pages in this app; drop intent:, market: and other links that would leave it.
                String scheme = request.getUrl().getScheme();
                return !"https".equals(scheme) && !"http".equals(scheme);
            }

            @Override
            public void onPageStarted(WebView v, String url, android.graphics.Bitmap favicon) {
                offlineView.setVisibility(View.GONE);
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    offlineView.setVisibility(View.VISIBLE);
                    offlineView.requestFocus();
                }
            }
        });

        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View customView, CustomViewCallback callback) {
                exitFullscreen();
                fullscreenView = customView;
                fullscreenCallback = callback;
                root.addView(customView, matchParent());
                webView.setVisibility(View.GONE);
            }

            @Override
            public void onHideCustomView() {
                exitFullscreen();
            }
        });
        return view;
    }

    /**
     * Asks their player to start, repeatedly, until it leaves the idle state.
     * autostart alone is not enough: the page still paints a play button the
     * remote cannot press. Runs inside their own document.
     */
    private static final String PLAY_NUDGE =
            "<script>(function(){var n=0;var t=setInterval(function(){n++;try{var p=window.jwplayer&&window.jwplayer();"
                    + "if(!p||!p.getState)return;var s=p.getState();"
                    + "if(s==='idle'||s==='paused')p.play();"
                    + "if(s==='playing'||s==='buffering')clearInterval(t);"
                    + "}catch(e){}if(n>30)clearInterval(t);},400);})();</script>";

    /**
     * External channels load a player page that waits for a click. The iframe
     * address itself is a short link; the WebView follows its redirect to the
     * play page without asking us, so that short link is answered with a
     * one-line page that navigates to the play address. That request is
     * fetched here, autostart is turned on, and the bytes go back as their
     * response so the document stays on their address. A 3xx response is not
     * available: WebResourceResponse rejects it. Any other request, and any
     * page we do not recognise, is left to the WebView.
     */

    /** One path segment, the shape of their channel link (the play page is /play/...). */
    private static boolean streamSlug(String path) {
        return path != null && path.length() >= 2 && path.length() <= 64 && path.indexOf('/', 1) < 0;
    }

    private WebResourceResponse rewriteExternalPlayer(WebResourceRequest request) {
        if (request.isForMainFrame() || !"GET".equals(request.getMethod())) return null;
        Uri uri = request.getUrl();
        String path = uri.getPath();
        if (!"https".equals(uri.getScheme()) || path == null) return null;
        if (path.startsWith("/play/")) return fetchPlay(request, uri.toString());
        if (!streamSlug(path)) return null;
        String accept = requestHeader(request, "Accept");
        if (accept == null || !accept.contains("text/html")) return null;
        String play = findPlayUrl(request, uri.toString());
        if (play == null) return null;
        // WebResourceResponse rejects 3xx, so this document sends the WebView
        // on to the play page, which is intercepted and rewritten below.
        String html = "<!doctype html><meta charset=utf-8><script>location.replace("
                + org.json.JSONObject.quote(play) + ")</script>";
        Map<String, String> headers = new HashMap<>();
        headers.put("Content-Type", "text/html; charset=utf-8");
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
                "text/html", "utf-8", 200, "OK", headers,
                new ByteArrayInputStream(html.getBytes(StandardCharsets.UTF_8)));
    }

    /** Follows the channel link, without reading a body, until it points at /play/. */
    private String findPlayUrl(WebResourceRequest request, String start) {
        String current = start;
        for (int hop = 0; hop < 4; hop++) {
            HttpURLConnection conn = null;
            try {
                conn = open(request, current);
                conn.setInstanceFollowRedirects(false);
                int status = conn.getResponseCode();
                if (status < 300 || status > 399) return null;
                String location = conn.getHeaderField("Location");
                if (location == null) return null;
                URL next = new URL(new URL(current), location);
                storeCookies(next.toString(), conn);
                if (!"https".equals(next.getProtocol())) return null;
                String nextPath = next.getPath();
                if (nextPath != null && nextPath.startsWith("/play/")) return next.toString();
                current = next.toString();
            } catch (Exception error) {
                Log.i(TAG, "slug failed " + error.getClass().getSimpleName());
                return null;
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
        return null;
    }

    private WebResourceResponse fetchPlay(WebResourceRequest request, String url) {
        HttpURLConnection conn = null;
        try {
            conn = open(request, url);
            conn.setInstanceFollowRedirects(true);
            int status = conn.getResponseCode();
            if (status != 200) return null;
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            byte[] chunk = new byte[8192];
            try (InputStream in = conn.getInputStream()) {
                int read;
                while ((read = in.read(chunk)) >= 0) buf.write(chunk, 0, read);
            }
            storeCookies(conn.getURL().toString(), conn);
            String html = buf.toString(StandardCharsets.UTF_8.name());
            String patched = TimAutostart.enable(html);
            if (patched != null) patched = injectNudge(patched);
            byte[] body = (patched != null ? patched : html).getBytes(StandardCharsets.UTF_8);
            Map<String, String> headers = new HashMap<>();
            headers.put("Content-Type", "text/html; charset=utf-8");
            headers.put("Cache-Control", "no-store");
            return new WebResourceResponse("text/html", "utf-8", 200, "OK", headers, new ByteArrayInputStream(body));
        } catch (Exception error) {
            Log.i(TAG, "play failed " + error.getClass().getSimpleName());
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private static String injectNudge(String html) {
        int head = html.indexOf("<head>");
        if (head < 0) head = html.indexOf("<HEAD>");
        if (head < 0) return PLAY_NUDGE + html;
        return html.substring(0, head + 6) + PLAY_NUDGE + html.substring(head + 6);
    }

    private HttpURLConnection open(WebResourceRequest request, String url) throws java.io.IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(10_000);
        conn.setReadTimeout(10_000);
        String agent = requestHeader(request, "User-Agent");
        if (agent != null) conn.setRequestProperty("User-Agent", agent);
        String referer = requestHeader(request, "Referer");
        if (referer != null) conn.setRequestProperty("Referer", referer);
        String cookie = CookieManager.getInstance().getCookie(url);
        if (cookie != null) conn.setRequestProperty("Cookie", cookie);
        conn.setRequestProperty("Accept", "text/html");
        return conn;
    }

    private static void storeCookies(String url, HttpURLConnection conn) {
        List<String> setCookies = conn.getHeaderFields().get("Set-Cookie");
        if (setCookies == null) return;
        for (String setCookie : setCookies) CookieManager.getInstance().setCookie(url, setCookie);
    }

    private static String requestHeader(WebResourceRequest request, String name) {
        String direct = request.getRequestHeaders().get(name);
        if (direct != null) return direct;
        for (Map.Entry<String, String> entry : request.getRequestHeaders().entrySet()) {
            if (name.equalsIgnoreCase(entry.getKey())) return entry.getValue();
        }
        return null;
    }

    private TextView createOfflineView() {
        TextView view = new TextView(this);
        view.setText(R.string.offline);
        view.setTextColor(Color.WHITE);
        view.setTextSize(24);
        view.setGravity(Gravity.CENTER);
        view.setPadding(160, 0, 160, 0);
        view.setBackgroundColor(Color.BLACK);
        view.setFocusable(true);
        view.setVisibility(View.GONE);
        view.setOnClickListener(v -> {
            webView.reload();
            webView.requestFocus();
        });
        return view;
    }

    private void exitFullscreen() {
        if (fullscreenView == null) return;
        root.removeView(fullscreenView);
        fullscreenView = null;
        if (fullscreenCallback != null) fullscreenCallback.onCustomViewHidden();
        fullscreenCallback = null;
        webView.setVisibility(View.VISIBLE);
        webView.requestFocus();
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (fullscreenView != null) {
                exitFullscreen();
                return true;
            }
            if (event.getRepeatCount() > 0) return true;
            webView.evaluateJavascript(OFFER_BACK_TO_PAGE, handled -> {
                if ("true".equals(handled)) return;
                if (webView.canGoBack()) webView.goBack();
                else moveTaskToBack(true);
            });
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        Uri data = intent.getData();
        if (data != null) webView.loadUrl(data.toString());
    }

    @Override
    protected void onPause() {
        super.onPause();
        pausedAt = SystemClock.elapsedRealtime();
        webView.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        webView.onResume();
        if (pausedAt != 0 && SystemClock.elapsedRealtime() - pausedAt > RELOAD_AFTER_MS) {
            exitFullscreen();
            webView.loadUrl(HOME_URL);
        }
        pausedAt = 0;
    }

    @Override
    protected void onDestroy() {
        root.removeAllViews();
        webView.destroy();
        super.onDestroy();
    }

    private static FrameLayout.LayoutParams matchParent() {
        return new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }
}
