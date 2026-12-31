package app.edge.reactnative.core;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Damages the account databases on this device, for tests.
 *
 * <p>Only a build that sets `edgeCoreTesting` contains any of this. The flag is a compile-time
 * constant, so the compiler drops each branch it guards. It does not drop unused methods or fields,
 * so every method body here sits inside its own check, and the marker is a literal inside one.
 */
class DatabaseDamage {
  /** Returns how many account databases there are, and how many of them hold the marker. */
  static int[] run(File folder, String mode) throws IOException {
    if (BuildConfig.EDGE_CORE_TESTING) {
      boolean header = "header".equals(mode);
      boolean pages = "pages".equals(mode);
      if (!header && !pages && !"check".equals(mode)) {
        throw new IllegalArgumentException("Unknown database damage: " + mode);
      }

      List<File> files = listAccountDatabases(folder);
      if (header || pages) {
        // Check them all first, so a refusal leaves every file alone:
        for (File file : files) {
          if (new File(file.getPath() + "-wal").length() > 0) {
            throw new IOException("An account database is still open");
          }
        }
        for (File file : files) {
          long length = file.length();
          if (header) overwrite(file, 0, Math.min(4096, length));
          else overwrite(file, 4096, length);
        }
      }

      int marked = 0;
      for (File file : files) {
        if (hasMarker(file, 0) || hasMarker(file, 4096)) ++marked;
      }
      return new int[] {files.size(), marked};
    }
    throw new UnsupportedOperationException("Database damage is not in this build");
  }

  /** Skips the files every account shares, and the ones that only last one login or sweep. */
  private static List<File> listAccountDatabases(File folder) {
    List<File> out = new ArrayList<>();
    if (BuildConfig.EDGE_CORE_TESTING) {
      File[] files = folder.listFiles();
      if (files == null) return out;
      for (File file : files) {
        String name = file.getName();
        if (!name.endsWith(".db")) continue;
        if (name.equals("rates.db") || name.equals("plugins.db")) continue;
        if (name.contains("-temporary") || name.startsWith("scratch-")) continue;
        out.add(file);
      }
    }
    return out;
  }

  private static byte[] getMarker() {
    if (BuildConfig.EDGE_CORE_TESTING) {
      return "EDGE-CORE-TEST-DAMAGED-DATABASE-THIS-FILE-WAS-DAMAGED-BY-A-TEST!"
          .getBytes(StandardCharsets.US_ASCII);
    }
    return new byte[0];
  }

  /** Repeats the marker from `start` up to `end`, without changing the file's length. */
  private static void overwrite(File file, long start, long end) throws IOException {
    if (BuildConfig.EDGE_CORE_TESTING) {
      byte[] marker = getMarker();
      try (RandomAccessFile out = new RandomAccessFile(file, "rw")) {
        out.seek(start);
        for (long at = start; at < end; at += marker.length) {
          out.write(marker, 0, (int) Math.min(marker.length, end - at));
        }
        out.getFD().sync();
      }
    }
  }

  private static boolean hasMarker(File file, long offset) throws IOException {
    if (BuildConfig.EDGE_CORE_TESTING) {
      byte[] marker = getMarker();
      if (file.length() < offset + marker.length) return false;
      byte[] found = new byte[marker.length];
      try (RandomAccessFile in = new RandomAccessFile(file, "r")) {
        in.seek(offset);
        in.readFully(found);
      }
      return Arrays.equals(marker, found);
    }
    return false;
  }
}
