#include <jni.h>
#include <alloca.h>
#include <string.h>
#include "edge-sql.h"
#include "scrypt/crypto_scrypt.h"

JNIEXPORT jbyteArray JNICALL
Java_app_edge_reactnative_core_EdgeNative_scrypt(
    JNIEnv *env,
    jobject self,
    jbyteArray data,
    jbyteArray salt,
    jint n,
    jint r,
    jint p,
    jint dklen
) {
  jsize dataLength = (*env)->GetArrayLength(env, data);
  jsize saltLength = (*env)->GetArrayLength(env, salt);
  jbyte *pData = alloca(dataLength * sizeof(jbyte));
  jbyte *pSalt = alloca(saltLength * sizeof(jbyte));
  jbyte *pOut = alloca(dklen * sizeof(jbyte));
  jbyteArray out = (*env)->NewByteArray(env, dklen);
  if (!out) return NULL;

  (*env)->GetByteArrayRegion(env, data, 0, dataLength, pData);
  (*env)->GetByteArrayRegion(env, salt, 0, saltLength, pSalt);

  if (crypto_scrypt(
    pData, dataLength,
    pSalt, saltLength,
    n, r, p,
    pOut, dklen
  )) return NULL;

  (*env)->SetByteArrayRegion(env, out, 0, dklen, pOut);
  return out;
}

/* --- SQL (see edge-sql.h) ---------------------------------------------- */

/*
 * These are thin: every decision lives in `edge-sql.c`, which iOS compiles
 * too, so the two platforms cannot drift on codec setup or value mapping.
 * A native failure becomes a Java exception, which `EdgeNative` turns into a
 * rejected promise like any other call.
 */

/*
 * Text crosses as UTF-8 bytes, ending in a zero on the way in. The string
 * functions JNI provides use "modified UTF-8", which writes emoji as two
 * three-byte halves that SQLite does not recognize as the same character.
 */
static const char *getText(JNIEnv *env, jbyteArray text) {
  if (text == NULL) return NULL;
  return (const char *)(*env)->GetByteArrayElements(env, text, NULL);
}

static void releaseText(JNIEnv *env, jbyteArray text, const char *pText) {
  if (pText == NULL) return;
  (*env)->ReleaseByteArrayElements(env, text, (jbyte *)pText, JNI_ABORT);
}

/* Copies a result out and frees it. */
static jbyteArray returnText(JNIEnv *env, char *text) {
  jsize length = strlen(text);
  jbyteArray out = (*env)->NewByteArray(env, length);
  if (out != NULL) {
    (*env)->SetByteArrayRegion(env, out, 0, length, (const jbyte *)text);
  }
  edgeSqlFree(text);
  return out;
}

static void throwSqlError(JNIEnv *env, char *error) {
  /* `ThrowNew` takes modified UTF-8, and a message can quote any text: */
  if (error != NULL) {
    for (char *p = error; *p != 0; ++p) {
      if ((unsigned char)*p > 0x7f) *p = '?';
    }
  }
  jclass class = (*env)->FindClass(env, "java/lang/RuntimeException");
  (*env)->ThrowNew(env, class, error == NULL ? "SQL failed" : error);
  edgeSqlFree(error);
}

JNIEXPORT jint JNICALL
Java_app_edge_reactnative_core_EdgeNative_sqlOpen(
    JNIEnv *env,
    jobject self,
    jbyteArray path,
    jbyteArray key
) {
  const char *pPath = getText(env, path);
  jsize keyLength = (*env)->GetArrayLength(env, key);
  jbyte *pKey = (*env)->GetByteArrayElements(env, key, NULL);

  char *error = NULL;
  int handle = edgeSqlOpen(pPath, (const unsigned char *)pKey, keyLength, &error);

  (*env)->ReleaseByteArrayElements(env, key, pKey, JNI_ABORT);
  releaseText(env, path, pPath);

  if (handle < 0) throwSqlError(env, error);
  return handle;
}

/* Shared by sqlExec and sqlBatch, which differ only in the transaction. */
static jbyteArray runStatementsJni(
    JNIEnv *env,
    jint handle,
    jbyteArray statements,
    int transactional
) {
  const char *pStatements = getText(env, statements);
  char *error = NULL;
  char *result = transactional
                     ? edgeSqlBatch(handle, pStatements, &error)
                     : edgeSqlExec(handle, pStatements, &error);
  releaseText(env, statements, pStatements);

  if (result == NULL) {
    throwSqlError(env, error);
    return NULL;
  }
  return returnText(env, result);
}

JNIEXPORT jbyteArray JNICALL
Java_app_edge_reactnative_core_EdgeNative_sqlExec(
    JNIEnv *env,
    jobject self,
    jint handle,
    jbyteArray statements
) {
  return runStatementsJni(env, handle, statements, 0);
}

JNIEXPORT jbyteArray JNICALL
Java_app_edge_reactnative_core_EdgeNative_sqlBatch(
    JNIEnv *env,
    jobject self,
    jint handle,
    jbyteArray statements
) {
  return runStatementsJni(env, handle, statements, 1);
}

JNIEXPORT jbyteArray JNICALL
Java_app_edge_reactnative_core_EdgeNative_sqlQuery(
    JNIEnv *env,
    jobject self,
    jint handle,
    jbyteArray sql,
    jbyteArray params
) {
  const char *pSql = getText(env, sql);
  const char *pParams = getText(env, params);

  char *error = NULL;
  char *result = edgeSqlQuery(handle, pSql, pParams, &error);

  releaseText(env, params, pParams);
  releaseText(env, sql, pSql);

  if (result == NULL) {
    throwSqlError(env, error);
    return NULL;
  }
  return returnText(env, result);
}

JNIEXPORT void JNICALL
Java_app_edge_reactnative_core_EdgeNative_sqlClose(
    JNIEnv *env,
    jobject self,
    jint handle
) {
  edgeSqlClose(handle);
}

JNIEXPORT void JNICALL
Java_app_edge_reactnative_core_EdgeNative_sqlDelete(
    JNIEnv *env,
    jobject self,
    jbyteArray path
) {
  const char *pPath = getText(env, path);
  char *error = NULL;
  int status = edgeSqlDelete(pPath, &error);
  releaseText(env, path, pPath);
  if (status != 0) throwSqlError(env, error);
}

JNIEXPORT jbyteArray JNICALL
Java_app_edge_reactnative_core_EdgeNative_sqlQueryScoped(
    JNIEnv *env,
    jobject self,
    jint handle,
    jbyteArray pluginId,
    jbyteArray walletPrefix,
    jbyteArray walletId,
    jbyteArray sql,
    jbyteArray params
) {
  const char *pPlugin = getText(env, pluginId);
  const char *pPrefix = getText(env, walletPrefix);
  const char *pWallet = getText(env, walletId);
  const char *pSql = getText(env, sql);
  const char *pParams = getText(env, params);

  char *error = NULL;
  char *result = edgeSqlQueryScoped(
      handle, pPlugin, pPrefix, pWallet, pSql, pParams, &error);

  releaseText(env, params, pParams);
  releaseText(env, sql, pSql);
  releaseText(env, walletId, pWallet);
  releaseText(env, walletPrefix, pPrefix);
  releaseText(env, pluginId, pPlugin);

  if (result == NULL) {
    throwSqlError(env, error);
    return NULL;
  }
  return returnText(env, result);
}

JNIEXPORT void JNICALL
Java_app_edge_reactnative_core_EdgeNative_sqlAttach(
    JNIEnv *env,
    jobject self,
    jint handle,
    jbyteArray path,
    jbyteArray alias
) {
  const char *pPath = getText(env, path);
  const char *pAlias = getText(env, alias);

  char *error = NULL;
  int status = edgeSqlAttach(handle, pPath, pAlias, &error);

  releaseText(env, alias, pAlias);
  releaseText(env, path, pPath);

  if (status != 0) throwSqlError(env, error);
}
