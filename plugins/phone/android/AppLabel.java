package vivic.phone;

import android.app.LocaleManager;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Looper;
import org.json.JSONObject;

// Standalone shell reader. Only PackageManager metadata, including on sensitive screens.
public final class AppLabel {
    public static void main(String[] args) {
        String name = null;
        try {
            Looper.prepareMainLooper();
            Class<?> thread = Class.forName("android.app.ActivityThread");
            Object system = thread.getMethod("systemMain").invoke(null);
            Context context = (Context) thread.getMethod("getSystemContext").invoke(system);
            PackageManager pm = context.getPackageManager();
            ApplicationInfo app = pm.getApplicationInfo(args[0], 0);
            name = pm.getApplicationLabel(app).toString();
            // app_process has no Activity to deliver the tablet's current locale configuration.
            if (app.nonLocalizedLabel == null && app.labelRes != 0) {
                Configuration config = new Configuration();
                config.setLocales(context.getSystemService(LocaleManager.class).getSystemLocales());
                Context resources = context.createPackageContext(app.packageName, 0).createConfigurationContext(config);
                name = resources.getText(app.labelRes).toString();
            }
        } catch (Exception ignored) {
            // Missing packages and unavailable resources have no display name.
        }
        System.out.println(name == null ? "null" : JSONObject.quote(name));
        System.exit(0);
    }
}
