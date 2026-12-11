package app.edge.reactnative.core;

import java.net.HttpURLConnection;
import java.net.URL;

/** Fetches each URL the way `EdgeNative` does, and prints its status and body. */
public class ReadResponse {
  public static void main(String[] uris) throws Exception {
    for (String uri : uris) {
      HttpURLConnection connection = (HttpURLConnection) new URL(uri).openConnection();
      StreamStringReader body = new StreamStringReader();
      body.readResponse(connection);
      System.out.println(connection.getResponseCode() + " " + body.getUtf8());
    }
  }
}
