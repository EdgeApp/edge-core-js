package app.edge.reactnative.core;

import androidx.annotation.NonNull;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableMap;
import java.io.File;
import java.util.HashMap;
import java.util.Map;

/**
 * Native module that exports constants for edge-core-js. Accessible via
 * NativeModules.EdgeCoreModule.getConstants() in JavaScript.
 */
public class EdgeCoreModule extends ReactContextBaseJavaModule {
  public EdgeCoreModule(ReactApplicationContext context) {
    super(context);
  }

  @NonNull
  @Override
  public String getName() {
    return "EdgeCoreModule";
  }

  @Override
  public Map<String, Object> getConstants() {
    final Map<String, Object> constants = new HashMap<>();
    constants.put("bundleBaseUri", LocalContentWebViewClient.BUNDLE_BASE_URI);
    constants.put("rootBaseUri", "file:///android_asset/");
    return constants;
  }

  /** Damages the account databases, in builds made for tests. All others reject. */
  @ReactMethod
  public void damageAccountDatabases(String mode, Promise promise) {
    try {
      File folder = new File(getReactApplicationContext().getFilesDir(), "databases");
      int[] counts = DatabaseDamage.run(folder, mode);
      WritableMap out = Arguments.createMap();
      out.putInt("files", counts[0]);
      out.putInt("marked", counts[1]);
      promise.resolve(out);
    } catch (Exception error) {
      promise.reject("EdgeCoreModule", error.getMessage(), error);
    }
  }
}
