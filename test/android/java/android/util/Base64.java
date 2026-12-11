package android.util;

/** Stands in for the Android class, which a desktop JVM does not have. */
public class Base64 {
  public static final int NO_WRAP = 2;

  public static String encodeToString(byte[] input, int offset, int len, int flags) {
    return java.util.Base64.getEncoder()
        .encodeToString(java.util.Arrays.copyOfRange(input, offset, offset + len));
  }
}
