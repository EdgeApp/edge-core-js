/*
 * SQLite uses `mremap` on Linux, and glibc declares it only when this is set
 * before the first system header.
 */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include "edge-sql.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/*
 * SQLite3 Multiple Ciphers is compiled into this file rather than beside it,
 * with every API function static.
 *
 * Apps routinely carry a second SQLite: iOS's system library, or a `sqlite3`
 * pod another library pulls in. A static link resolves each `sqlite3_*` name
 * to whichever archive the linker reaches first, and a copy without the codec
 * turns `PRAGMA key` into a silent no-op. With static names there is nothing
 * left to resolve, so this file can only call its own copy, and nothing else
 * in the app can call it.
 *
 * The path is relative to this file, which every build compiles in place.
 */
#define SQLITE_API static
#include "sqlite3mc/sqlite3mc_amalgamation.c"

/*
 * A handle's current fence.
 *
 * `pluginId == NULL` is core mode: the core owns the database and is not
 * restricted. Anything else is a plugin, and every statement it compiles is
 * checked against the policy in `authorize` below.
 */
typedef struct {
  char *pluginId;
  char *walletId;
  /* "p_<walletPrefix>_", precomputed so the authorizer is a prefix compare. */
  char *ownPrefix;
  /*
   * Non-zero while this driver is compiling one of its *own* statements.
   *
   * `readStatements` and `bindParams` prepare SQL against `json_each`, and the
   * authorizer cannot tell those apart from the caller's SQL -- it only sees
   * the statement being compiled. Without this the fence would reject the
   * driver's own plumbing.
   */
  int internal;
  /*
   * Non-zero while a statement that has already compiled is being stepped.
   *
   * Nothing prepared then is the caller's text: the statement and every
   * trigger it fires were compiled -- and checked -- before the first step.
   * What does get prepared is SQLite's and its extensions' own, above all the
   * full-text index, which prepares the statements over its shadow tables the
   * first time a write reaches it on a connection.
   */
  int stepping;
  /* How much more this fenced query may do; see `limitWork`. */
  int ticksLeft;
} EdgeSqlScope;

/*
 * One open database, plus its fence.
 *
 * Slots are allocated individually and never moved. The authorizer and
 * `edge_wallet()` are handed `&slot->scope` when the connection opens, so a
 * growable array of structs would leave those pointers dangling the first time
 * it reallocated. An array of pointers grows safely.
 *
 * The array itself does move, and calls for different databases arrive on
 * different threads, so every read of `gSlots` or `gCapacity` holds the lock.
 * What a slot points at needs none: the driver above runs one call at a time
 * per handle.
 */
typedef struct {
  sqlite3 *db;
  EdgeSqlScope scope;
} EdgeSqlSlot;

static EdgeSqlSlot **gSlots;
static int gCapacity;

/*
 * A static mutex, which SQLite creates before anyone can ask for it. One
 * allocated on first use would itself be a race between two first opens.
 */
static sqlite3_mutex *slotMutex(void) {
  return sqlite3_mutex_alloc(SQLITE_MUTEX_STATIC_APP1);
}

/** The open slot a handle names, or NULL. */
static EdgeSqlSlot *lookup(int handle) {
  sqlite3_mutex *mutex = slotMutex();
  EdgeSqlSlot *slot = NULL;
  sqlite3_mutex_enter(mutex);
  if (handle >= 0 && handle < gCapacity && gSlots[handle] != NULL &&
      gSlots[handle]->db != NULL) {
    slot = gSlots[handle];
  }
  sqlite3_mutex_leave(mutex);
  return slot;
}

/** Fills an empty slot, allocating it if this is its first use. */
static int fillSlot(int i, sqlite3 *db) {
  if (gSlots[i] == NULL) {
    gSlots[i] = sqlite3_malloc((int)sizeof(EdgeSqlSlot));
    if (gSlots[i] == NULL) return -1;
    memset(gSlots[i], 0, sizeof(EdgeSqlSlot));
  }
  gSlots[i]->db = db;
  return i;
}

/**
 * Reserves a handle for `db`, growing the table if every slot is busy.
 *
 * The caller holds the lock.
 */
static int takeHandle(sqlite3 *db) {
  /*
   * Any slot that is free, allocated or not. Skipping the never-allocated
   * ones would mean the table only ever gained one usable slot per growth,
   * so capacity would double on every open past the eighth and the process
   * would abort trying to reallocate gigabytes.
   */
  for (int i = 0; i < gCapacity; ++i) {
    if (gSlots[i] == NULL || gSlots[i]->db == NULL) return fillSlot(i, db);
  }

  int capacity = gCapacity == 0 ? 8 : gCapacity * 2;
  EdgeSqlSlot **grown =
      sqlite3_realloc(gSlots, capacity * (int)sizeof(*gSlots));
  if (grown == NULL) return -1;
  gSlots = grown;
  for (int i = gCapacity; i < capacity; ++i) gSlots[i] = NULL;

  int handle = gCapacity;
  gCapacity = capacity;
  return fillSlot(handle, db);
}

static char *copyString(const char *text) {
  if (text == NULL) text = "";
  size_t size = strlen(text) + 1;
  char *out = sqlite3_malloc((int)size);
  if (out != NULL) memcpy(out, text, size);
  return out;
}

static void fail(char **error, const char *message) {
  if (error != NULL) *error = copyString(message);
}

static void failDb(char **error, sqlite3 *db) {
  fail(error, sqlite3_errmsg(db));
}

void edgeSqlFree(char *text) {
  sqlite3_free(text);
}

/* --- JSON output ------------------------------------------------------- */

/*
 * Appends `text` as a JSON string literal.
 *
 * SQLite's own printf has no JSON escape, so this does it: the two mandatory
 * escapes, plus every control character as \u00XX. UTF-8 above 0x1f passes
 * through untouched, which is correct -- JSON strings are Unicode. The length
 * is explicit because a zero character is legal in the middle of a string.
 */
static void appendJsonString(sqlite3_str *out, const char *text, int length) {
  sqlite3_str_appendchar(out, 1, '"');
  const unsigned char *end = (const unsigned char *)text + length;
  for (const unsigned char *p = (const unsigned char *)text; p < end; ++p) {
    switch (*p) {
      case '"': sqlite3_str_append(out, "\\\"", 2); break;
      case '\\': sqlite3_str_append(out, "\\\\", 2); break;
      case '\n': sqlite3_str_append(out, "\\n", 2); break;
      case '\r': sqlite3_str_append(out, "\\r", 2); break;
      case '\t': sqlite3_str_append(out, "\\t", 2); break;
      case '\b': sqlite3_str_append(out, "\\b", 2); break;
      case '\f': sqlite3_str_append(out, "\\f", 2); break;
      default:
        if (*p < 0x20) {
          sqlite3_str_appendf(out, "\\u%04x", *p);
        } else {
          sqlite3_str_appendchar(out, 1, (char)*p);
        }
    }
  }
  sqlite3_str_appendchar(out, 1, '"');
}

static const char kBase64[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/*
 * Appends a blob as a base64 JSON string.
 *
 * Blobs reach JavaScript only when a caller selects a raw document column,
 * since the core always wraps those in `json()`. Encoding rather than passing
 * the bytes through keeps a NUL from silently truncating the value.
 */
static void appendJsonBlob(
    sqlite3_str *out,
    const unsigned char *bytes,
    int length
) {
  sqlite3_str_appendchar(out, 1, '"');
  int i = 0;
  for (; i + 2 < length; i += 3) {
    unsigned int chunk = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    sqlite3_str_appendchar(out, 1, kBase64[(chunk >> 18) & 0x3f]);
    sqlite3_str_appendchar(out, 1, kBase64[(chunk >> 12) & 0x3f]);
    sqlite3_str_appendchar(out, 1, kBase64[(chunk >> 6) & 0x3f]);
    sqlite3_str_appendchar(out, 1, kBase64[chunk & 0x3f]);
  }
  if (i < length) {
    int remaining = length - i;
    unsigned int chunk = bytes[i] << 16;
    if (remaining == 2) chunk |= bytes[i + 1] << 8;
    sqlite3_str_appendchar(out, 1, kBase64[(chunk >> 18) & 0x3f]);
    sqlite3_str_appendchar(out, 1, kBase64[(chunk >> 12) & 0x3f]);
    sqlite3_str_appendchar(out, 1,
                           remaining == 2 ? kBase64[(chunk >> 6) & 0x3f] : '=');
    sqlite3_str_appendchar(out, 1, '=');
  }
  sqlite3_str_appendchar(out, 1, '"');
}

static void appendColumn(
    sqlite3_str *out,
    sqlite3_stmt *statement,
    int column
) {
  switch (sqlite3_column_type(statement, column)) {
    case SQLITE_NULL:
      sqlite3_str_append(out, "null", 4);
      break;
    case SQLITE_INTEGER:
      sqlite3_str_appendf(out, "%lld", sqlite3_column_int64(statement, column));
      break;
    case SQLITE_FLOAT:
      /* 17 digits round-trips an IEEE double exactly. */
      sqlite3_str_appendf(out, "%!.17g",
                          sqlite3_column_double(statement, column));
      break;
    case SQLITE_BLOB:
      appendJsonBlob(out, sqlite3_column_blob(statement, column),
                     sqlite3_column_bytes(statement, column));
      break;
    default: {
      /* The text comes first: asking for it can change the byte count. */
      const char *text = (const char *)sqlite3_column_text(statement, column);
      appendJsonString(out, text, sqlite3_column_bytes(statement, column));
    }
  }
}

/* --- Sortable amounts --------------------------------------------------- */

/*
 * `edge_native_amount_key(text)` -- a sort key for a signed 256-bit amount.
 *
 * Native amounts are exact integers up to 2^256, which no SQLite numeric type
 * holds: INTEGER is 64 bits, and REAL would round. They are therefore stored
 * as the decimal strings the plugins already produce, and TEXT compares
 * lexicographically -- "9" sorts after "10", and "-9" after "-10". Any query
 * that orders or ranges over an amount needs a key that sorts the way the
 * number does.
 *
 * The encoding is sign, then magnitude, then digits:
 *
 *   -10  ->  "M99789"    "M" + (999 - 2) + nine's complement of "10"
 *   -5   ->  "M9984"     "M" + (999 - 1) + nine's complement of "5"
 *    0   ->  "P000"
 *    5   ->  "P0015"
 *    10  ->  "P00210"
 *
 * "M" < "P", so every negative sorts below every non-negative. Within the
 * non-negatives the digit count leads, so a longer number is a larger one, and
 * equal-length numbers fall back to their digits. Negatives invert both parts
 * -- the count by subtracting it from 999, the digits by nine's complement --
 * so a larger magnitude sorts lower. Three digits of count carries any input
 * this can be handed; 2^256 is 78 digits.
 *
 * Returns NULL for anything that is not an integer, which sorts as NULL rather
 * than as a wrong number.
 *
 * Keys are written into ordinary columns by the index triggers rather than
 * produced by a generated column, so reading an amount-ordered table needs
 * nothing but SQLite. Only writing needs this function. What that costs is
 * that the encoding is on-disk format: changing it means reindexing every
 * table that stores a key.
 */
static void edgeNativeAmountKeyFunc(
    sqlite3_context *context,
    int argc,
    sqlite3_value **argv
) {
  (void)argc;
  if (sqlite3_value_type(argv[0]) == SQLITE_NULL) {
    sqlite3_result_null(context);
    return;
  }

  const char *text = (const char *)sqlite3_value_text(argv[0]);
  if (text == NULL) {
    sqlite3_result_null(context);
    return;
  }

  int negative = 0;
  const char *p = text;
  if (*p == '-') {
    negative = 1;
    ++p;
  } else if (*p == '+') {
    ++p;
  }
  const char *afterSign = p;

  /* Leading zeros carry no value, and would otherwise change the digit count
   * and so the sort order. "007" and "7" have to produce one key. */
  while (*p == '0') ++p;
  const char *digits = p;
  while (*p >= '0' && *p <= '9') ++p;
  const char *end = p;

  /* The whole string has to be digits, and there has to be at least one --
   * "12a", "" and a bare "-" are all not numbers. */
  if (*end != 0 || end == afterSign) {
    sqlite3_result_null(context);
    return;
  }

  int count = (int)(end - digits);
  if (count > 999) {
    sqlite3_result_null(context);
    return;
  }

  sqlite3_str *out = sqlite3_str_new(NULL);
  if (count == 0) {
    /* Zero, however it was spelled -- "0", "-0", "000". One key for all. */
    sqlite3_str_append(out, "P000", 4);
  } else if (negative) {
    sqlite3_str_appendf(out, "M%03d", 999 - count);
    for (const char *p = digits; p < end; ++p) {
      sqlite3_str_appendchar(out, 1, (char)('9' - (*p - '0')));
    }
  } else {
    sqlite3_str_appendf(out, "P%03d", count);
    sqlite3_str_append(out, digits, count);
  }

  char *key = sqlite3_str_finish(out);
  if (key == NULL) {
    sqlite3_result_error_nomem(context);
    return;
  }
  sqlite3_result_text(context, key, -1, sqlite3_free);
}

/* --- Parameter binding ------------------------------------------------- */

/*
 * Binds a JSON array of parameters.
 *
 * SQLite parses the JSON, rather than this file doing it: `json_each` already
 * reports each element's type, and using it means there is no hand-written
 * parser to disagree with the one the query layer uses.
 */
static int bindParams(
    EdgeSqlSlot *slot,
    sqlite3_stmt *statement,
    const char *paramsJson,
    char **error
) {
  if (paramsJson == NULL || paramsJson[0] == 0) return SQLITE_OK;

  sqlite3 *db = slot->db;
  sqlite3_stmt *iterator = NULL;
  ++slot->scope.internal;
  int status = sqlite3_prepare_v2(
      db, "SELECT type, value FROM json_each(?1)", -1, &iterator, NULL);
  --slot->scope.internal;
  if (status != SQLITE_OK) {
    failDb(error, db);
    return status;
  }
  /* An unbound list reads as an empty one, so a failure here has to count. */
  status = sqlite3_bind_text(iterator, 1, paramsJson, -1, SQLITE_STATIC);
  if (status != SQLITE_OK) {
    failDb(error, db);
    sqlite3_finalize(iterator);
    return status;
  }

  int index = 1;
  while ((status = sqlite3_step(iterator)) == SQLITE_ROW) {
    const char *type = (const char *)sqlite3_column_text(iterator, 0);
    if (type == NULL || strcmp(type, "null") == 0) {
      sqlite3_bind_null(statement, index);
    } else if (strcmp(type, "integer") == 0) {
      sqlite3_bind_int64(statement, index, sqlite3_column_int64(iterator, 1));
    } else if (strcmp(type, "real") == 0) {
      sqlite3_bind_double(statement, index, sqlite3_column_double(iterator, 1));
    } else if (strcmp(type, "true") == 0) {
      sqlite3_bind_int(statement, index, 1);
    } else if (strcmp(type, "false") == 0) {
      sqlite3_bind_int(statement, index, 0);
    } else {
      /* By length, since the text can hold a zero character. */
      const char *text = (const char *)sqlite3_column_text(iterator, 1);
      sqlite3_bind_text(statement, index, text,
                        sqlite3_column_bytes(iterator, 1), SQLITE_TRANSIENT);
    }
    ++index;
  }
  /* Before the finalize, which would replace the message: */
  if (status != SQLITE_DONE) failDb(error, db);
  sqlite3_finalize(iterator);
  return status == SQLITE_DONE ? SQLITE_OK : status;
}

/* --- Statement lists --------------------------------------------------- */

typedef struct {
  char *sql;
  char *params;
} EdgeStatement;

static void freeStatements(EdgeStatement *list, int count) {
  if (list == NULL) return;
  for (int i = 0; i < count; ++i) {
    sqlite3_free(list[i].sql);
    sqlite3_free(list[i].params);
  }
  sqlite3_free(list);
}

/*
 * Reads `[{ "sql": ..., "params": [...] }, ...]` into an array.
 *
 * The list is copied out and the iterator closed before anything runs, so no
 * read cursor is open on the connection while the batch writes to it.
 */
static int readStatements(
    EdgeSqlSlot *slot,
    const char *statementsJson,
    EdgeStatement **out,
    int *count,
    char **error
) {
  *out = NULL;
  *count = 0;

  sqlite3 *db = slot->db;
  sqlite3_stmt *iterator = NULL;
  ++slot->scope.internal;
  int status = sqlite3_prepare_v2(
      db,
      "SELECT json_extract(value, '$.sql'), json_extract(value, '$.params')"
      "  FROM json_each(?1)",
      -1, &iterator, NULL);
  --slot->scope.internal;
  if (status != SQLITE_OK) {
    failDb(error, db);
    return status;
  }
  status = sqlite3_bind_text(iterator, 1, statementsJson, -1, SQLITE_STATIC);
  if (status != SQLITE_OK) {
    failDb(error, db);
    sqlite3_finalize(iterator);
    return status;
  }

  int capacity = 8;
  EdgeStatement *list = sqlite3_malloc(capacity * (int)sizeof(EdgeStatement));
  if (list == NULL) {
    sqlite3_finalize(iterator);
    fail(error, "out of memory");
    return SQLITE_NOMEM;
  }

  while ((status = sqlite3_step(iterator)) == SQLITE_ROW) {
    if (*count == capacity) {
      capacity *= 2;
      EdgeStatement *grown =
          sqlite3_realloc(list, capacity * (int)sizeof(EdgeStatement));
      if (grown == NULL) {
        sqlite3_free(list);
        sqlite3_finalize(iterator);
        fail(error, "out of memory");
        return SQLITE_NOMEM;
      }
      list = grown;
    }
    list[*count].sql =
        copyString((const char *)sqlite3_column_text(iterator, 0));
    list[*count].params =
        sqlite3_column_type(iterator, 1) == SQLITE_NULL
            ? NULL
            : copyString((const char *)sqlite3_column_text(iterator, 1));
    ++*count;
  }
  if (status != SQLITE_DONE) {
    failDb(error, db);
    sqlite3_finalize(iterator);
    freeStatements(list, *count);
    *count = 0;
    return status;
  }
  sqlite3_finalize(iterator);

  *out = list;
  return SQLITE_OK;
}

/* Runs every statement, appending each one's change count to `out`. */
static int runStatements(
    EdgeSqlSlot *slot,
    EdgeStatement *list,
    int count,
    sqlite3_str *out,
    char **error
) {
  sqlite3 *db = slot->db;
  for (int i = 0; i < count; ++i) {
    /*
     * One entry may hold several statements -- a schema block, for instance.
     * `sqlite3_prepare_v2` compiles only the first and reports the rest as a
     * tail, which it is on us to keep compiling; dropping it would execute
     * part of a caller's SQL and report success.
     *
     * Parameters bind to the first statement only, which is the shape the
     * driver above always sends: one statement, its own parameters.
     */
    const char *tail = list[i].sql;
    int first = 1;
    while (tail != NULL && *tail != 0) {
      sqlite3_stmt *statement = NULL;
      int status = sqlite3_prepare_v2(db, tail, -1, &statement, &tail);
      if (status != SQLITE_OK) {
        failDb(error, db);
        return status;
      }
      /* Whitespace or a trailing comment compiles to nothing. */
      if (statement == NULL) continue;

      if (first) {
        status = bindParams(slot, statement, list[i].params, error);
        if (status != SQLITE_OK) {
          sqlite3_finalize(statement);
          return status;
        }
        first = 0;
      }
      while ((status = sqlite3_step(statement)) == SQLITE_ROW) {
        /* A statement may return rows; `exec` discards them. */
      }
      if (status != SQLITE_DONE) {
        failDb(error, db);
        sqlite3_finalize(statement);
        return status;
      }
      sqlite3_finalize(statement);
    }

    if (i > 0) sqlite3_str_appendchar(out, 1, ',');
    sqlite3_str_appendf(out, "%d", sqlite3_changes(db));
  }
  return SQLITE_OK;
}

/* --- Scoping ------------------------------------------------------------ */

/*
 * `edge_wallet()` -- the wallet a plugin is currently scoped to.
 *
 * Registered on every connection so `tx_chain_scoped` always resolves; it
 * returns NULL in core mode, which makes the view empty rather than broken.
 *
 * **Deliberately not SQLITE_DETERMINISTIC.** SQLite would be free to
 * const-fold a deterministic function, and a statement cached under one wallet
 * would then keep returning that wallet's rows forever.
 */
static void edgeWalletFunc(
    sqlite3_context *context,
    int argc,
    sqlite3_value **argv
) {
  (void)argc;
  (void)argv;
  const EdgeSqlScope *scope = sqlite3_user_data(context);
  if (scope == NULL || scope->walletId == NULL) {
    sqlite3_result_null(context);
  } else {
    sqlite3_result_text(context, scope->walletId, -1, SQLITE_TRANSIENT);
  }
}

/*
 * `edge_plugin()` -- the plugin a statement is currently fenced to.
 *
 * The scoped view's triggers stamp it onto every document they write, under
 * the same rules as `edge_wallet()`.
 */
static void edgePluginFunc(
    sqlite3_context *context,
    int argc,
    sqlite3_value **argv
) {
  (void)argc;
  (void)argv;
  const EdgeSqlScope *scope = sqlite3_user_data(context);
  if (scope == NULL || scope->pluginId == NULL) {
    sqlite3_result_null(context);
  } else {
    sqlite3_result_text(context, scope->pluginId, -1, SQLITE_TRANSIENT);
  }
}

static int isCoreTable(const char *name) {
  return strcmp(name, "tx_chain") == 0 || strcmp(name, "tx_meta") == 0 ||
         strcmp(name, "tx_asset_idx") == 0 ||
         strcmp(name, "tx_search_idx") == 0 ||
         strcmp(name, "tx_search_fts_idx") == 0 ||
         strcmp(name, "wallet") == 0 || strcmp(name, "token") == 0 ||
         strcmp(name, "setting") == 0 ||
         strcmp(name, "index_version") == 0;
}

static int hasPrefix(const char *text, const char *prefix) {
  return strncmp(text, prefix, strlen(prefix)) == 0;
}

/* The view a plugin's transactions come through. */
#define SCOPED_VIEW "tx_chain_scoped"

/*
 * Every trigger in the core's schema, by exact name.
 *
 * The tests compare this list to the schema, so a new trigger cannot be
 * forgotten here.
 */
static const char *const gCoreTriggers[] = {
    "tx_chain_scoped_ins", "tx_chain_scoped_upd", "tx_chain_scoped_del",
    "tx_search_ins_fts",   "tx_search_del_fts",   "tx_search_upd_fts",
    "tx_chain_ins_idx",    "tx_chain_upd_idx",    "tx_chain_del_idx",
    "tx_meta_ins_idx",     "tx_meta_upd_idx",     "tx_meta_del_idx",
};
#define CORE_TRIGGER_COUNT \
  ((int)(sizeof(gCoreTriggers) / sizeof(gCoreTriggers[0])))

static int isCoreTrigger(const char *name) {
  for (int i = 0; i < CORE_TRIGGER_COUNT; ++i) {
    if (strcmp(name, gCoreTriggers[i]) == 0) return 1;
  }
  return 0;
}

static int isNameChar(unsigned char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' ||
         c == '$' || c >= 0x80;
}

/* True when `sql` spells `word` as a whole name, in any case. */
static int spellsName(const char *sql, const char *word) {
  const int length = (int)strlen(word);
  for (const char *p = sql; *p != 0; ++p) {
    if (sqlite3_strnicmp(p, word, length) != 0) continue;
    const unsigned char after = (unsigned char)p[length];
    if (isNameChar(after) || (after >= '0' && after <= '9')) continue;
    if (p > sql && isNameChar((unsigned char)p[-1])) continue;
    return 1;
  }
  return 0;
}

/*
 * Finds a name that plugin SQL may not spell, or returns NULL.
 *
 * SQLite tells the authorizer which view or trigger is responsible for an
 * access, and the authorizer trusts the core's own names there. Two pieces of
 * plugin text reach it under such a name: a `WITH` clause that takes the name
 * for itself, and the `WHERE` clause of a write through the scoped view,
 * which SQLite compiles as part of the view. Neither works without spelling
 * one of these names, so the text may not contain them.
 *
 * This looks at the raw text, strings and comments included, because a
 * second tokenizer that disagreed with SQLite's would be a hole. A value that
 * holds one of these names belongs in a parameter.
 */
static const char *findReservedName(const char *sql) {
  static const char *const reserved[] = {"tx_chain", "edge_wallet",
                                         "edge_plugin"};
  for (int i = 0; i < 3; ++i) {
    if (spellsName(sql, reserved[i])) return reserved[i];
  }
  for (int i = 0; i < CORE_TRIGGER_COUNT; ++i) {
    if (spellsName(sql, gCoreTriggers[i])) return gCoreTriggers[i];
  }
  return NULL;
}

/*
 * The SQL functions a plugin's own text may call, besides `json*`.
 *
 * A list of what is allowed, because the build registers more than plain SQL:
 * the cipher's own functions report the account file's salt and change the
 * cipher settings of this connection, and the full-text index has functions
 * that read its storage. A function SQLite gains later stays out until it is
 * added here.
 */
static const char *const gPluginFunctions[] = {
    "->",           "->>",          "abs",
    "avg",          "char",         "coalesce",
    "concat",       "concat_ws",    "count",
    "cume_dist",    "current_date", "current_time",
    "current_timestamp",            "date",
    "datetime",     "dense_rank",   "edge_native_amount_key",
    "first_value",  "format",       "glob",
    "group_concat", "hex",          "if",
    "ifnull",       "iif",          "instr",
    "julianday",    "lag",          "last_value",
    "lead",         "length",       "like",
    "likelihood",   "likely",       "lower",
    "ltrim",        "max",          "min",
    "nth_value",    "ntile",        "nullif",
    "octet_length", "percent_rank", "printf",
    "quote",        "random",       "randomblob",
    "rank",         "replace",      "round",
    "row_number",   "rtrim",        "sign",
    "strftime",     "string_agg",   "substr",
    "substring",    "sum",          "time",
    "timediff",     "total",        "trim",
    "typeof",       "unhex",        "unicode",
    "unixepoch",    "unlikely",     "upper",
    "zeroblob",
};

static int isPluginFunction(const char *name) {
  if (sqlite3_strnicmp(name, "json", 4) == 0) return 1;
  const int count = (int)(sizeof(gPluginFunctions) / sizeof(char *));
  for (int i = 0; i < count; ++i) {
    if (sqlite3_stricmp(name, gPluginFunctions[i]) == 0) return 1;
  }
  return 0;
}

/*
 * The compile-time policy for plugin SQL.
 *
 * SQLite calls this once per operation a statement would perform, while
 * preparing it -- never per row, and never across the bridge. It sees names,
 * not values, which is exactly why row scoping is the view's job and not this
 * function's.
 */
static int authorize(
    void *userData,
    int action,
    const char *arg1,
    const char *arg2,
    const char *arg3,
    const char *arg4
) {
  const EdgeSqlScope *scope = userData;
  (void)arg3;

  /* Core mode, or the driver compiling its own plumbing. */
  if (scope == NULL || scope->pluginId == NULL || scope->internal) {
    return SQLITE_OK;
  }

  /*
   * The full-text index asks whether the file has changed since it last
   * looked, as it starts work inside a statement that already passed the
   * fence. A read-only counter, and only while such a statement runs.
   */
  if (action == SQLITE_PRAGMA && scope->stepping && arg1 != NULL &&
      arg2 == NULL && sqlite3_stricmp(arg1, "data_version") == 0) {
    return SQLITE_OK;
  }

  switch (action) {
    /*
     * Nothing structural, and nothing that could reach the codec. A plugin
     * calling `PRAGMA key` or `PRAGMA rekey` is not a scoping violation, it is
     * a total compromise of the account database.
     */
    case SQLITE_PRAGMA:
    case SQLITE_ATTACH:
    case SQLITE_DETACH:
    case SQLITE_CREATE_TABLE:
    case SQLITE_CREATE_TEMP_TABLE:
    case SQLITE_CREATE_VIEW:
    case SQLITE_CREATE_TEMP_VIEW:
    case SQLITE_CREATE_TRIGGER:
    case SQLITE_CREATE_TEMP_TRIGGER:
    case SQLITE_CREATE_INDEX:
    case SQLITE_CREATE_TEMP_INDEX:
    case SQLITE_CREATE_VTABLE:
    case SQLITE_DROP_TABLE:
    case SQLITE_DROP_VIEW:
    case SQLITE_DROP_TRIGGER:
    case SQLITE_DROP_INDEX:
    case SQLITE_DROP_VTABLE:
    case SQLITE_ALTER_TABLE:
    case SQLITE_REINDEX:
    case SQLITE_ANALYZE:
      return SQLITE_DENY;

    /*
     * Transactions belong to the core: a batch is already one transaction, and
     * a plugin opening its own would span statements the core did not compose.
     */
    case SQLITE_TRANSACTION:
    case SQLITE_SAVEPOINT:
      return SQLITE_DENY;

    case SQLITE_FUNCTION:
      if (arg2 == NULL) return SQLITE_DENY;
      /* A core trigger is the core's own text. */
      if (arg4 != NULL && isCoreTrigger(arg4)) return SQLITE_OK;
      /*
       * These two are ours. The scoped view calls them on the plugin's
       * behalf; the plugin's own SQL may not, or it could read back the scope
       * it is fenced by.
       */
      if (strcmp(arg2, "edge_wallet") == 0 ||
          strcmp(arg2, "edge_plugin") == 0) {
        return arg4 != NULL && strcmp(arg4, SCOPED_VIEW) == 0 ? SQLITE_OK
                                                              : SQLITE_DENY;
      }
      /*
       * The view's name is no reason to trust anything else: the filter of a
       * write through the view arrives under it.
       */
      return isPluginFunction(arg2) ? SQLITE_OK : SQLITE_DENY;

    case SQLITE_READ:
    case SQLITE_INSERT:
    case SQLITE_UPDATE:
    case SQLITE_DELETE: {
      if (arg1 == NULL) return SQLITE_DENY;
      const int writing = action != SQLITE_READ;

      /*
       * Anything SQLite reaches on our behalf.
       *
       * `arg4` names the innermost trigger, view or `WITH` clause
       * responsible, and is NULL when the statement named the object itself.
       * A trigger here is core-authored, since plugins cannot create one, so
       * what it touches underneath is our business and not theirs. A write
       * through the scoped view fires the index triggers, which expand
       * `json_each` and update `tx_asset_idx`.
       *
       * The view's name covers one read, of the table behind it. It also
       * arrives with the filter of a write through the view, which is the
       * plugin's own text, so everything else gets the rules below. Any other
       * name is one the plugin made up. `findReservedName` has already
       * refused a statement that spells the core's.
       */
      if (arg4 != NULL) {
        if (isCoreTrigger(arg4)) return SQLITE_OK;
        if (!writing && strcmp(arg4, SCOPED_VIEW) == 0 &&
            strcmp(arg1, "tx_chain") == 0) {
          return SQLITE_OK;
        }
      }

      /*
       * The full-text index's own storage, and only while a statement that
       * passed the fence is running. A plugin deleting its wallet's
       * transactions fires the search triggers, and the index prepares its
       * shadow-table statements on the spot, with no trigger in `arg4`.
       * Those are the one thing a stepping statement reaches this way.
       */
      if (scope->stepping && hasPrefix(arg1, "tx_search_fts_idx_")) {
        return SQLITE_OK;
      }

      /* SQLite's own catalog stays invisible: it names every other table. */
      if (hasPrefix(arg1, "sqlite_")) return SQLITE_DENY;

      /* The scoped view is the only door onto the core's transactions. */
      if (strcmp(arg1, SCOPED_VIEW) == 0) return SQLITE_OK;

      /*
       * Named directly. Reads of `token` are allowed because plugins need
       * currency codes and denominations; everything else is refused.
       */
      if (isCoreTable(arg1)) {
        return !writing && strcmp(arg1, "token") == 0 ? SQLITE_OK : SQLITE_DENY;
      }

      /* The plugin's own namespace, and no one else's. */
      if (hasPrefix(arg1, "p_")) {
        return hasPrefix(arg1, scope->ownPrefix) ? SQLITE_OK : SQLITE_DENY;
      }

      /*
       * The JSON table-valued functions. These are not tables: they expand a
       * value the caller already supplied, so they expose nothing the caller
       * could not already see, and plugin queries over document columns need
       * them.
       */
      if (!writing &&
          (strcmp(arg1, "json_each") == 0 || strcmp(arg1, "json_tree") == 0)) {
        return SQLITE_OK;
      }

      return SQLITE_DENY;
    }

    case SQLITE_SELECT:
      return SQLITE_OK;

    default:
      return SQLITE_DENY;
  }
}

static void clearScope(EdgeSqlScope *scope) {
  sqlite3_free(scope->pluginId);
  sqlite3_free(scope->walletId);
  sqlite3_free(scope->ownPrefix);
  scope->pluginId = NULL;
  scope->walletId = NULL;
  scope->ownPrefix = NULL;
  scope->internal = 0;
  scope->stepping = 0;
}

/*
 * Limits on one fenced query.
 *
 * Every wallet in the account shares this connection, so a plugin query that
 * never finishes would stall them all. Work is counted in SQLite's own
 * virtual machine steps rather than in time: a query is stopped for what it
 * asks, not for running on a slow phone. A hundred million steps is some
 * thousand times what reading a 20,000-address table takes.
 */
#define STEPS_PER_TICK 100000
#define MAX_TICKS 1000

/* One value, one row or one whole answer, in bytes. */
#define MAX_SCOPED_LENGTH (64 * 1024 * 1024)
#define MAX_SCOPED_SQL_LENGTH (1024 * 1024)

/*
 * Rows in one answer.
 *
 * Short rows cost far more as JavaScript objects than as text, so the size
 * limit alone would let millions through. A query that returns transaction
 * documents meets the size limit first.
 */
#define MAX_SCOPED_ROWS 200000

/** Stops a fenced query that has used up its steps. Core work has no limit. */
static int limitWork(void *userData) {
  EdgeSqlScope *scope = userData;
  if (scope->pluginId == NULL) return 0;
  return --scope->ticksLeft <= 0;
}

/*
 * Fences every statement compiled from here on to one plugin and one wallet.
 *
 * `clearScope` restores core mode. The authorizer stays installed and returns
 * OK for everything there, so there is one code path rather than two.
 */
static int setScope(
    EdgeSqlScope *scope,
    const char *pluginId,
    const char *walletPrefix,
    const char *walletId,
    char **error
) {
  clearScope(scope);
  scope->ticksLeft = MAX_TICKS;
  scope->pluginId = copyString(pluginId);
  scope->walletId = walletId == NULL ? NULL : copyString(walletId);
  scope->ownPrefix = copyString(walletPrefix);

  if (scope->pluginId == NULL || scope->ownPrefix == NULL ||
      (walletId != NULL && scope->walletId == NULL)) {
    clearScope(scope);
    fail(error, "out of memory");
    return -1;
  }
  return 0;
}

/* --- Public interface -------------------------------------------------- */

int edgeSqlOpen(
    const char *path,
    const unsigned char *key,
    int keyLength,
    char **error
) {
  sqlite3 *db = NULL;
  if (sqlite3_open(path, &db) != SQLITE_OK) {
    failDb(error, db);
    sqlite3_close(db);
    return -1;
  }

  char *message = NULL;
  /*
   * No key means no codec. In-memory databases need that, because the codec
   * refuses them outright -- "Setting key not supported for in-memory or
   * temporary databases". So do the device-wide files, which hold nothing
   * private and have no key to use. Which files those are is the driver's
   * list, so an account database without a key is refused before it gets here.
   */
  if (keyLength != 0) {
    /*
     * Order is load-bearing. The codec has to be configured before any other
     * statement reaches the connection -- `journal_mode` is a statement, so
     * the WAL block below cannot move above this.
     *
     * `legacy = 4` is what makes the file byte-compatible with SQLCipher 4. It
     * is not a weaker setting: it carries SQLCipher 4's own parameters, and
     * differs only in on-disk framing.
     *
     * The key goes in as a raw blob literal, which skips PBKDF2. It already
     * has full entropy, and 256000 iterations of HMAC-SHA512 on every login
     * would buy nothing.
     */
    sqlite3_str *pragma = sqlite3_str_new(db);
    sqlite3_str_appendf(pragma, "PRAGMA cipher = 'sqlcipher';");
    sqlite3_str_appendf(pragma, "PRAGMA legacy = 4;");
    sqlite3_str_appendf(pragma, "PRAGMA key = \"x'");
    for (int i = 0; i < keyLength; ++i) {
      sqlite3_str_appendf(pragma, "%02x", key[i]);
    }
    sqlite3_str_appendf(pragma, "'\";");
    char *pragmaSql = sqlite3_str_finish(pragma);

    int status = sqlite3_exec(db, pragmaSql, NULL, NULL, &message);
    sqlite3_free(pragmaSql);
    if (status != SQLITE_OK) {
      fail(error, message == NULL ? "cannot apply the database key" : message);
      sqlite3_free(message);
      sqlite3_close(db);
      return -1;
    }

    /*
     * An unknown PRAGMA is silently ignored by SQLite, so a build without the
     * codec would hand back a plaintext database with no error anywhere.
     * Prove the codec is present rather than assume it.
     */
    sqlite3_stmt *check = NULL;
    int hasCodec = 0;
    if (sqlite3_prepare_v2(db, "PRAGMA cipher", -1, &check, NULL) ==
        SQLITE_OK) {
      if (sqlite3_step(check) == SQLITE_ROW) {
        const char *cipher = (const char *)sqlite3_column_text(check, 0);
        hasCodec = cipher != NULL && strcmp(cipher, "sqlcipher") == 0;
      }
      sqlite3_finalize(check);
    }
    if (!hasCodec) {
      fail(error, "this SQLite build has no SQLCipher codec");
      sqlite3_close(db);
      return -1;
    }
  }

  /*
   * The wait comes first, since switching to WAL takes a lock. Two accounts,
   * or the app and the CLI, can have a device-wide file open at once.
   * In-memory databases ignore the journal mode.
   */
  if (sqlite3_exec(db,
                   "PRAGMA busy_timeout = 5000;"
                   "PRAGMA journal_mode = WAL;"
                   "PRAGMA synchronous = NORMAL;"
                   "PRAGMA foreign_keys = ON;",
                   NULL, NULL, &message) != SQLITE_OK) {
    fail(error, message);
    sqlite3_free(message);
    sqlite3_close(db);
    return -1;
  }

  sqlite3_create_function(db, "edge_native_amount_key", 1,
                          SQLITE_UTF8 | SQLITE_DETERMINISTIC, NULL,
                          edgeNativeAmountKeyFunc, NULL, NULL);

  sqlite3_mutex *mutex = slotMutex();
  sqlite3_mutex_enter(mutex);
  int handle = takeHandle(db);
  EdgeSqlScope *scope = handle < 0 ? NULL : &gSlots[handle]->scope;
  sqlite3_mutex_leave(mutex);

  if (scope == NULL) {
    fail(error, "out of memory");
    sqlite3_close(db);
    return -1;
  }

  /*
   * The scope is per handle and starts empty, which is core mode. The hooks
   * are installed once, here, rather than being swapped in and out per call --
   * `sqlite3_set_authorizer` replaces any previous authorizer, and a statement
   * already prepared is not re-checked, so toggling it under a statement cache
   * would be a way to lose the fence silently.
   */
  clearScope(scope);
  sqlite3_create_function(db, "edge_wallet", 0, SQLITE_UTF8, scope,
                          edgeWalletFunc, NULL, NULL);
  sqlite3_create_function(db, "edge_plugin", 0, SQLITE_UTF8, scope,
                          edgePluginFunc, NULL, NULL);
  sqlite3_set_authorizer(db, authorize, scope);
  sqlite3_progress_handler(db, STEPS_PER_TICK, limitWork, scope);

  return handle;
}

int edgeSqlAttach(
    int handle,
    const char *path,
    const char *alias,
    char **error
) {
  EdgeSqlSlot *slot = lookup(handle);
  if (slot == NULL) {
    fail(error, "this database is closed");
    return -1;
  }
  sqlite3 *db = slot->db;

  /*
   * The alias is built into the statement rather than bound, because SQLite
   * will not take a schema name as a parameter. It comes from the core, never
   * from a plugin -- the authorizer denies ATTACH outright under a scope --
   * but it is still checked rather than trusted.
   */
  for (const char *p = alias; *p != 0; ++p) {
    if (!((*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') ||
          (*p >= '0' && *p <= '9') || *p == '_')) {
      fail(error, "invalid schema alias");
      return -1;
    }
  }

  /*
   * A URI filename, because `mode=ro` is the only way to attach one database
   * read-only: `query_only` is a property of the connection, not of a schema,
   * so setting it would stop the account database writing to itself.
   *
   * That means the path is spliced into a SQL string literal *and* read as a
   * URI, so it needs escaping for both. A `'` would end the literal early and
   * a `?` or `#` would be read as a query string or fragment -- neither is
   * likely in a path the native side built, but "unlikely" is not a reason to
   * leave a hole where a filename meets SQL.
   */
  sqlite3_str *sql = sqlite3_str_new(db);
  sqlite3_str_append(sql, "ATTACH DATABASE 'file:", 22);
  for (const char *p = path; *p != 0; ++p) {
    if (*p == '\'') {
      sqlite3_str_append(sql, "''", 2);
    } else if (*p == '?' || *p == '#' || *p == '%') {
      sqlite3_str_appendf(sql, "%%%02X", (unsigned char)*p);
    } else {
      sqlite3_str_appendchar(sql, 1, *p);
    }
  }
  sqlite3_str_appendf(sql, "?mode=ro' AS \"%s\" KEY ''", alias);
  char *text = sqlite3_str_finish(sql);

  char *message = NULL;
  int status = sqlite3_exec(db, text, NULL, NULL, &message);
  sqlite3_free(text);
  if (status != SQLITE_OK) {
    fail(error, message);
    sqlite3_free(message);
    return -1;
  }

  return 0;
}

static char *execInternal(
    int handle,
    const char *statementsJson,
    int transactional,
    char **error
) {
  EdgeSqlSlot *slot = lookup(handle);
  if (slot == NULL) {
    fail(error, "this database is closed");
    return NULL;
  }
  sqlite3 *db = slot->db;

  EdgeStatement *list = NULL;
  int count = 0;
  if (readStatements(slot, statementsJson, &list, &count, error) != SQLITE_OK) {
    return NULL;
  }

  if (transactional && sqlite3_exec(db, "BEGIN IMMEDIATE", NULL, NULL, NULL)) {
    failDb(error, db);
    freeStatements(list, count);
    return NULL;
  }

  sqlite3_str *out = sqlite3_str_new(db);
  sqlite3_str_appendchar(out, 1, '[');
  int status = runStatements(slot, list, count, out, error);
  freeStatements(list, count);

  if (status != SQLITE_OK) {
    if (transactional) sqlite3_exec(db, "ROLLBACK", NULL, NULL, NULL);
    sqlite3_free(sqlite3_str_finish(out));
    return NULL;
  }
  if (transactional && sqlite3_exec(db, "COMMIT", NULL, NULL, NULL)) {
    failDb(error, db);
    sqlite3_exec(db, "ROLLBACK", NULL, NULL, NULL);
    sqlite3_free(sqlite3_str_finish(out));
    return NULL;
  }

  sqlite3_str_appendchar(out, 1, ']');
  return sqlite3_str_finish(out);
}

char *edgeSqlExec(int handle, const char *statementsJson, char **error) {
  return execInternal(handle, statementsJson, 0, error);
}

char *edgeSqlBatch(int handle, const char *statementsJson, char **error) {
  return execInternal(handle, statementsJson, 1, error);
}

/** True when nothing but space and comments follows a statement. */
static int isLastStatement(sqlite3 *db, const char *tail) {
  while (tail != NULL && *tail != 0) {
    sqlite3_stmt *extra = NULL;
    const char *next = NULL;
    const int status = sqlite3_prepare_v2(db, tail, -1, &extra, &next);
    sqlite3_finalize(extra);
    if (status != SQLITE_OK || extra != NULL) return 0;
    tail = next;
  }
  return 1;
}

/** Runs one query on an open slot, under whatever fence is up. */
static char *queryInternal(
    EdgeSqlSlot *slot,
    const char *sql,
    const char *paramsJson,
    char **error
) {
  sqlite3 *db = slot->db;
  sqlite3_stmt *statement = NULL;
  const char *tail = NULL;
  if (sqlite3_prepare_v2(db, sql, -1, &statement, &tail) != SQLITE_OK) {
    failDb(error, db);
    return NULL;
  }
  if (!isLastStatement(db, tail)) {
    fail(error, "a query is one statement, and this has more after it");
    sqlite3_finalize(statement);
    return NULL;
  }
  if (bindParams(slot, statement, paramsJson, error) != SQLITE_OK) {
    sqlite3_finalize(statement);
    return NULL;
  }

  int columns = sqlite3_column_count(statement);
  sqlite3_str *out = sqlite3_str_new(db);
  sqlite3_str_appendchar(out, 1, '[');

  int status;
  int row = 0;
  const int scoped = slot->scope.pluginId != NULL;
  ++slot->scope.stepping;
  while ((status = sqlite3_step(statement)) == SQLITE_ROW) {
    if (row++ > 0) sqlite3_str_appendchar(out, 1, ',');
    sqlite3_str_appendchar(out, 1, '{');
    for (int i = 0; i < columns; ++i) {
      if (i > 0) sqlite3_str_appendchar(out, 1, ',');
      const char *name = sqlite3_column_name(statement, i);
      appendJsonString(out, name, (int)strlen(name));
      sqlite3_str_appendchar(out, 1, ':');
      appendColumn(out, statement, i);
    }
    sqlite3_str_appendchar(out, 1, '}');

    /*
     * An answer over a limit is refused whole. Interrupting makes the next
     * step fail and undo whatever the statement wrote.
     */
    if (scoped && (row > MAX_SCOPED_ROWS ||
                   sqlite3_str_errcode(out) != SQLITE_OK)) {
      sqlite3_interrupt(db);
    }
  }
  sqlite3_finalize(statement);
  --slot->scope.stepping;

  if (status != SQLITE_DONE) {
    if (scoped && row > MAX_SCOPED_ROWS) {
      fail(error, "this query returns too many rows");
    } else if (sqlite3_str_errcode(out) != SQLITE_OK) {
      fail(error, "this query returns too much data");
    } else if (status == SQLITE_INTERRUPT) {
      fail(error, "this query does too much work, and was stopped");
    } else {
      failDb(error, db);
    }
    sqlite3_free(sqlite3_str_finish(out));
    return NULL;
  }

  sqlite3_str_appendchar(out, 1, ']');
  if (sqlite3_str_errcode(out) != SQLITE_OK) {
    fail(error, "this query returns too much data");
    sqlite3_free(sqlite3_str_finish(out));
    return NULL;
  }
  return sqlite3_str_finish(out);
}

char *edgeSqlQuery(
    int handle,
    const char *sql,
    const char *paramsJson,
    char **error
) {
  EdgeSqlSlot *slot = lookup(handle);
  if (slot == NULL) {
    fail(error, "this database is closed");
    return NULL;
  }
  return queryInternal(slot, sql, paramsJson, error);
}

/*
 * Connects every virtual table, in core mode.
 *
 * SQLite connects one the first time a statement reaches it, and FTS5 does
 * that by reading its own shadow tables -- reads the fence cannot tell from
 * the plugin's. A plugin statement that was the first on a connection to fire
 * a search-index trigger would otherwise be refused.
 */
static int connectVirtualTables(sqlite3 *db, char **error) {
  sqlite3_stmt *tables = NULL;
  int status = sqlite3_prepare_v2(
      db,
      "SELECT 'SELECT 1 FROM \"' || replace(name, '\"', '\"\"') ||"
      "       '\" LIMIT 0'"
      "  FROM sqlite_schema"
      " WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'",
      -1, &tables, NULL);
  while (status == SQLITE_OK && sqlite3_step(tables) == SQLITE_ROW) {
    status = sqlite3_exec(db, (const char *)sqlite3_column_text(tables, 0),
                          NULL, NULL, NULL);
  }
  if (status != SQLITE_OK) failDb(error, db);
  sqlite3_finalize(tables);
  return status;
}

char *edgeSqlQueryScoped(
    int handle,
    const char *pluginId,
    const char *walletPrefix,
    const char *walletId,
    const char *sql,
    const char *paramsJson,
    char **error
) {
  EdgeSqlSlot *slot = lookup(handle);
  if (slot == NULL) {
    fail(error, "this database is closed");
    return NULL;
  }
  if (pluginId == NULL || walletPrefix == NULL) {
    fail(error, "a scoped query needs a plugin");
    return NULL;
  }
  const char *reserved = findReservedName(sql);
  if (reserved != NULL) {
    char *message = sqlite3_mprintf(
        "not authorized: a query cannot spell the name %s, so pass a value "
        "that holds it as a parameter",
        reserved);
    fail(error, message == NULL ? "not authorized" : message);
    sqlite3_free(message);
    return NULL;
  }
  sqlite3 *db = slot->db;

  if (connectVirtualTables(db, error) != SQLITE_OK) return NULL;
  if (setScope(&slot->scope, pluginId, walletPrefix, walletId, error) != 0) {
    return NULL;
  }
  int length = sqlite3_limit(db, SQLITE_LIMIT_LENGTH, MAX_SCOPED_LENGTH);
  int sqlLength =
      sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, MAX_SCOPED_SQL_LENGTH);

  char *out = queryInternal(slot, sql, paramsJson, error);

  sqlite3_limit(db, SQLITE_LIMIT_LENGTH, length);
  sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, sqlLength);
  clearScope(&slot->scope);
  return out;
}

void edgeSqlClose(int handle) {
  EdgeSqlSlot *slot = lookup(handle);
  if (slot == NULL) return;

  /*
   * Closed before the slot is given up: the connection holds pointers into
   * it, and a freed slot can be taken by another thread at once. The slot
   * itself is kept and reused; only its contents are released.
   */
  sqlite3_close(slot->db);
  clearScope(&slot->scope);
  sqlite3_mutex *mutex = slotMutex();
  sqlite3_mutex_enter(mutex);
  slot->db = NULL;
  sqlite3_mutex_leave(mutex);
}

int edgeSqlDelete(const char *path, char **error) {
  static const char *suffixes[] = {"", "-wal", "-shm"};
  for (int i = 0; i < 3; ++i) {
    size_t size = strlen(path) + strlen(suffixes[i]) + 1;
    char *name = sqlite3_malloc((int)size);
    if (name == NULL) {
      fail(error, "out of memory");
      return -1;
    }
    snprintf(name, size, "%s%s", path, suffixes[i]);
    /*
     * A missing sibling is the normal case, not a failure. Anything else
     * stops here, so a database that stays also keeps its journal.
     */
    int code = remove(name) == 0 ? 0 : errno;
    sqlite3_free(name);
    if (code != 0 && code != ENOENT) {
      fail(error, strerror(code));
      return -1;
    }
  }
  return 0;
}
