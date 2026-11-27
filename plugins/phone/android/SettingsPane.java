package vivic.phone;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.graphics.Region;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import org.json.JSONArray;
import org.json.JSONObject;

// Read just enough of the requested Settings window to verify a passive uptime
// value. No input, focus change, raw screen text or node action references.
public final class SettingsPane {
    private static final String SETTINGS = "com.android.settings";

    private static JSONArray bounds(Rect rect) {
        return new JSONArray().put(rect.left).put(rect.top).put(rect.right).put(rect.bottom);
    }

    private static void visit(AccessibilityNodeInfo node, int parent, JSONArray nodes, int depth, Region visibleRegion) throws Exception {
        if (depth > 64 || nodes.length() >= 512 || !SETTINGS.contentEquals(node.getPackageName()))
            throw new IllegalStateException();
        Rect box = new Rect();
        node.getBoundsInScreen(box);
        String id = node.getViewIdResourceName();
        String kind = "";
        long seconds = -1;
        if (("android:id/title".equals(id) || "android:id/summary".equals(id)) && !node.isPassword() && !node.isEditable() &&
            "android.widget.TextView".contentEquals(node.getClassName()) && node.getChildCount() == 0) {
            String value = String.valueOf(node.getText());
            if ("android:id/title".equals(id) && ("正常运行时间".equals(value) || "Up time".equals(value)))
                kind = "title";
            if ("android:id/summary".equals(id) && value.matches("(?:[0-9]{1,6}:)?[0-5][0-9]:[0-5][0-9]")) {
                seconds = 0;
                for (String part : value.split(":")) seconds = seconds * 60 + Integer.parseInt(part);
                Region unseen = new Region(box);
                unseen.op(visibleRegion, Region.Op.DIFFERENCE);
                if (unseen.isEmpty() && Math.abs(SystemClock.elapsedRealtime() / 1000 - seconds) <= 2) kind = "duration";
                else seconds = -1;
            }
        }
        boolean input = node.isClickable() || node.isLongClickable() || node.isEditable() || node.isCheckable() || node.isContextClickable() || node.isPassword();
        boolean scroll = node.isScrollable();
        boolean leaf = node.getChildCount() == 0;
        if (leaf && node.isFocusable()) input = true;
        for (AccessibilityNodeInfo.AccessibilityAction action : node.getActionList()) {
            int a = action.getId();
            if (a == AccessibilityNodeInfo.ACTION_SCROLL_FORWARD || a == AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD) scroll = true;
            if ((leaf && a == AccessibilityNodeInfo.ACTION_FOCUS) || a >= 0x7f000000 ||
                a == AccessibilityNodeInfo.ACTION_EXPAND || a == AccessibilityNodeInfo.ACTION_COLLAPSE ||
                a == AccessibilityNodeInfo.ACTION_CLICK || a == AccessibilityNodeInfo.ACTION_LONG_CLICK ||
                a == AccessibilityNodeInfo.ACTION_SET_TEXT || a == AccessibilityNodeInfo.ACTION_DISMISS ||
                a == AccessibilityNodeInfo.AccessibilityAction.ACTION_CONTEXT_CLICK.getId() || a == AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_PROGRESS.getId())
                input = true;
        }
        int index = nodes.length();
        nodes.put(new JSONObject().put("parent", parent).put("bounds", bounds(box)).put("visible", node.isVisibleToUser())
            .put("input", input).put("scroll", scroll).put("kind", kind).put("seconds", seconds));
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) throw new IllegalStateException();
            visit(child, index, nodes, depth + 1, visibleRegion);
        }
    }

    private static JSONObject read(UiAutomation ui, Rect expected, boolean active) throws Exception {
        AccessibilityServiceInfo info = ui.getServiceInfo();
        // Match the paired service's hierarchy, including intervening row
        // containers that carry the relation between title and summary.
        info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS |
            AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
        ui.setServiceInfo(info);
        JSONObject result = null;
        for (AccessibilityWindowInfo win : ui.getWindows()) {
            Rect box = new Rect();
            win.getBoundsInScreen(box);
            if (win.getType() != AccessibilityWindowInfo.TYPE_APPLICATION || box.isEmpty() || !expected.contains(box)) continue;
            String title = String.valueOf(win.getTitle());
            if (!("关于本机".equals(title) || "关于手机".equals(title) || "关于平板电脑".equals(title) ||
                  "About tablet".equals(title) || "About phone".equals(title)) || win.isActive() != active || result != null) return null;
            AccessibilityNodeInfo root = win.getRoot();
            if (root == null || !SETTINGS.contentEquals(root.getPackageName())) return null;
            root.getBoundsInScreen(box);
            if (!box.equals(expected)) return null;
            JSONArray nodes = new JSONArray();
            Region visible = new Region();
            win.getRegionInScreen(visible);
            visit(root, -1, nodes, 0, visible);
            result = new JSONObject().put("nodes", nodes).put("windowId", win.getId())
                .put("elapsed", SystemClock.elapsedRealtime() / 1000);
            if (active) result.put("active", true).put("title", title);
        }
        return result;
    }

    public static void main(String[] args) {
        HandlerThread worker = new HandlerThread("SettingsPane");
        UiAutomation ui = null;
        JSONObject result = null;
        try {
            Looper.prepareMainLooper();
            worker.start();
            // The shell bootstrap is the same pair of framework classes used
            // by Android 15's uiautomator. Its default connect() suppresses the
            // paired node's accessibility service. Always pass the coexist flag.
            Object connection = Class.forName("android.app.UiAutomationConnection").getConstructor().newInstance();
            ui = UiAutomation.class.getConstructor(Looper.class, Class.forName("android.app.IUiAutomationConnection"))
                .newInstance(worker.getLooper(), connection);
            UiAutomation.class.getMethod("connect", int.class).invoke(ui, UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
            result = read(ui, new Rect(Integer.parseInt(args[0]), Integer.parseInt(args[1]),
                Integer.parseInt(args[2]), Integer.parseInt(args[3])), args.length == 5 && "active".equals(args[4]));
        } catch (Exception ignored) {
            // An unavailable or incomplete window carries no motion proof.
        } finally {
            if (ui != null) try { UiAutomation.class.getMethod("disconnect").invoke(ui); } catch (Exception ignored) {}
            worker.quitSafely();
        }
        System.out.println(result == null ? "null" : result.toString());
        System.exit(0);
    }
}
