package app.edge.reactnative.core;

import android.util.Base64;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;

/** Consumes an input stream and converts it to text. */
class StreamStringReader extends ByteArrayOutputStream {
  public void read(@NonNull InputStream in, int sizeHint) throws IOException {
    int size;
    byte[] data = new byte[sizeHint > 0 ? sizeHint : 4096];
    while ((size = in.read(data)) > 0) {
      write(data, 0, size);
    }
  }

  /**
   * Reads the body of an HTTP reply, whatever its status.
   *
   * <p>For a status of 400 or above, `getInputStream` throws, and the body is on `getErrorStream`
   * instead, which is null when the server sent no body.
   */
  public void readResponse(@NonNull HttpURLConnection connection) throws IOException {
    @Nullable
    InputStream in =
        connection.getResponseCode() >= 400
            ? connection.getErrorStream()
            : connection.getInputStream();
    if (in != null) read(in, connection.getContentLength());
  }

  public @NonNull String getUtf8() throws CharacterCodingException {
    return StandardCharsets.UTF_8
        .newDecoder()
        .onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT)
        .decode(ByteBuffer.wrap(buf, 0, count))
        .toString();
  }

  public @NonNull String getBase64() {
    return Base64.encodeToString(buf, 0, count, Base64.NO_WRAP);
  }
}
