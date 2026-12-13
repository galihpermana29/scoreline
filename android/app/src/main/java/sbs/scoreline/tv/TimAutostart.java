package sbs.scoreline.tv;

/**
 * Their external player page hard-codes autostart off, and the play button is
 * inside a frame the remote cannot click. The source's own servers start from
 * a message our page posts; this player has no such message. Rewriting
 * autostart here, in the response for their own address, leaves every one of
 * their checks intact and lets the WebView start playback on its own.
 */
final class TimAutostart {

    private static final String MARKER = "window[\"ev\"+\"al\"]";

    private TimAutostart() {}

    /**
     * Returns the page with every autostart flag turned on, or null when this
     * is not the player page (or the encoded block does not round-trip, in
     * which case the original bytes must be served untouched).
     */
    static String enable(String html) {
        int marker = html.lastIndexOf(MARKER);
        if (marker < 0) return null;
        // The encoded block sits just before the eval: [digits],_k=xor,_k=sub,
        // A regex over the whole page overflows the matcher, so this scans.
        int window = Math.max(0, marker - 500);
        int close = html.lastIndexOf("],", marker);
        if (close < window) return null;
        int[] keys = readKeys(html, close + 2);
        if (keys == null) return null;
        int xor = keys[0];
        int sub = keys[1];
        if (xor > 255 || sub > 255) return null;
        int open = close - 1;
        while (open >= 0) {
            char c = html.charAt(open);
            if (c == '[') break;
            if (c != ',' && !Character.isDigit(c)) return null;
            open--;
        }
        if (open < 0 || html.charAt(open) != '[') return null;
        String digits = html.substring(open + 1, close);
        if (digits.length() < 50) return null;
        int digitStart = open + 1;
        String decoded = decode(digits, xor, sub);
        if (!encode(decoded, xor, sub).equals(digits)) return null;
        if (!decoded.contains("autostart: false")) return null;
        String patched = decoded.replace("autostart: false", "autostart: true");
        return html.substring(0, digitStart) + encode(patched, xor, sub) + html.substring(digitStart + digits.length());
    }

    /** Reads the two keys in `_name=<xor>,_name=<sub>` starting at `from`. */
    private static int[] readKeys(String html, int from) {
        if (from >= html.length() || html.charAt(from) != '_') return null;
        int eq = html.indexOf('=', from);
        if (eq < 0 || eq > from + 24) return null;
        int xorEnd = eq + 1;
        while (xorEnd < html.length() && Character.isDigit(html.charAt(xorEnd))) xorEnd++;
        if (xorEnd == eq + 1 || xorEnd + 1 >= html.length()) return null;
        if (html.charAt(xorEnd) != ',' || html.charAt(xorEnd + 1) != '_') return null;
        int eq2 = html.indexOf('=', xorEnd + 2);
        if (eq2 < 0 || eq2 > xorEnd + 26) return null;
        int subEnd = eq2 + 1;
        while (subEnd < html.length() && Character.isDigit(html.charAt(subEnd))) subEnd++;
        if (subEnd == eq2 + 1) return null;
        return new int[] {
            Integer.parseInt(html.substring(eq + 1, xorEnd)),
            Integer.parseInt(html.substring(eq2 + 1, subEnd)),
        };
    }

    private static String decode(String digits, int xor, int sub) {
        StringBuilder out = new StringBuilder(digits.length() / 2);
        int start = 0;
        for (int comma = digits.indexOf(','); comma != -1 || start < digits.length(); ) {
            String part = comma == -1 ? digits.substring(start) : digits.substring(start, comma);
            int value = Integer.parseInt(part);
            out.append((char) (((value ^ xor) - sub + 256) % 256));
            if (comma == -1) break;
            start = comma + 1;
            comma = digits.indexOf(',', start);
        }
        return out.toString();
    }

    private static String encode(String text, int xor, int sub) {
        StringBuilder out = new StringBuilder(text.length() * 4);
        for (int i = 0; i < text.length(); i++) {
            if (i > 0) out.append(',');
            out.append(((text.charAt(i) + sub) % 256) ^ xor);
        }
        return out.toString();
    }
}
