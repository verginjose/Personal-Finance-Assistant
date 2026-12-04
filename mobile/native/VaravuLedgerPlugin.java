package cloud.verginjose.varavu;

import android.content.Context;
import android.database.Cursor;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.AtomicFile;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Locale;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import net.zetetic.database.sqlcipher.SQLiteDatabase;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "VaravuLedger")
public class VaravuLedgerPlugin extends Plugin {
    private static final String DATABASE_NAME = "varavu-ledger.db";
    private static final String KEY_ALIAS = "varavu-ledger-v1";
    private static final int NONCE_BYTES = 12;
    private static final int KEY_BYTES = 32;
    private static final int TAG_BITS = 128;
    private SQLiteDatabase database;

    @PluginMethod
    public synchronized void open(PluginCall call) {
        SQLiteDatabase opened = null;
        byte[] passphrase = null;
        try {
            if (database == null) {
                System.loadLibrary("sqlcipher");
                Context context = getContext();
                File file = context.getDatabasePath(DATABASE_NAME);
                File parent = file.getParentFile();
                if (!parent.isDirectory() && !parent.mkdirs()) {
                    throw new IOException("Could not create the database directory");
                }
                passphrase = loadPassphrase(context, file.exists());
                // Keep an unreadable database in place for recovery.
                opened = SQLiteDatabase.openDatabase(file.getPath(), passphrase, null,
                    SQLiteDatabase.OPEN_READWRITE | SQLiteDatabase.CREATE_IF_NECESSARY,
                    (ignored, error) -> {}, null);
                try (Cursor cursor = opened.rawQuery("PRAGMA cipher_status", new String[0])) {
                    if (!cursor.moveToFirst() || cursor.getInt(0) != 1) {
                        throw new IOException("Database encryption is unavailable");
                    }
                }
                database = opened;
                opened = null;
            }
            call.resolve();
        } catch (Exception | UnsatisfiedLinkError error) {
            call.reject("Could not open the encrypted transaction database.");
        } finally {
            if (passphrase != null) Arrays.fill(passphrase, (byte) 0);
            if (opened != null) opened.close();
        }
    }

    private byte[] loadPassphrase(Context context, boolean databaseExists) throws Exception {
        AtomicFile stored = new AtomicFile(new File(context.getNoBackupFilesDir(), "varavu-ledger-key"));
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        SecretKey key = (SecretKey) keyStore.getKey(KEY_ALIAS, null);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");

        try {
            byte[] sealed = stored.readFully();
            if (key == null) throw new IOException("Database encryption key is unavailable");
            if (sealed.length != NONCE_BYTES + KEY_BYTES + TAG_BITS / 8) {
                throw new IOException("Invalid encrypted key");
            }
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, sealed, 0, NONCE_BYTES));
            return cipher.doFinal(sealed, NONCE_BYTES, sealed.length - NONCE_BYTES);
        } catch (FileNotFoundException missing) {
            if (databaseExists) throw new IOException("Existing database has no encryption key", missing);
        }

        if (key == null) {
            KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
            key = generator.generateKey();
        }

        byte[] passphrase = new byte[KEY_BYTES];
        new SecureRandom().nextBytes(passphrase);
        try {
            cipher.init(Cipher.ENCRYPT_MODE, key);
            byte[] encrypted = cipher.doFinal(passphrase);
            byte[] sealed = ByteBuffer.allocate(NONCE_BYTES + encrypted.length)
                .put(cipher.getIV()).put(encrypted).array();
            FileOutputStream output = stored.startWrite();
            try {
                output.write(sealed);
                stored.finishWrite(output);
            } catch (IOException error) {
                stored.failWrite(output);
                throw error;
            }
            if (!Arrays.equals(sealed, stored.readFully())) throw new IOException("Could not save the database key");
            return passphrase;
        } catch (Exception error) {
            Arrays.fill(passphrase, (byte) 0);
            throw error;
        }
    }

    private static Object[] arguments(JSONArray values) throws Exception {
        if (values == null) return new Object[0];
        Object[] result = new Object[values.length()];
        for (int i = 0; i < result.length; i++) {
            Object value = values.get(i);
            if (value == JSONObject.NULL) continue;
            if (!(value instanceof String) && !(value instanceof Number)) {
                throw new IllegalArgumentException("Invalid SQL argument");
            }
            result[i] = value;
        }
        return result;
    }

    @PluginMethod
    public synchronized void query(PluginCall call) {
        try {
            String statement = call.getString("statement", "").trim();
            if (!statement.toUpperCase(Locale.ROOT).startsWith("SELECT ") || statement.contains(";")) {
                throw new IllegalArgumentException("Invalid ledger query");
            }
            JSArray values = new JSArray();
            try (Cursor cursor = database.rawQuery(statement, arguments(call.getArray("values")))) {
                while (cursor.moveToNext()) {
                    JSObject row = new JSObject();
                    for (int column = 0; column < cursor.getColumnCount(); column++) {
                        Object value = switch (cursor.getType(column)) {
                            case Cursor.FIELD_TYPE_NULL -> JSONObject.NULL;
                            case Cursor.FIELD_TYPE_INTEGER -> cursor.getLong(column);
                            case Cursor.FIELD_TYPE_FLOAT -> cursor.getDouble(column);
                            default -> cursor.getString(column);
                        };
                        row.put(cursor.getColumnName(column), value);
                    }
                    values.put(row);
                }
            }
            call.resolve(new JSObject().put("values", values));
        } catch (Exception error) {
            call.reject("Could not read the encrypted transaction database.");
        }
    }

    @PluginMethod
    public synchronized void write(PluginCall call) {
        try {
            JSArray statements = call.getArray("statements");
            database.beginTransaction();
            try {
                for (int i = 0; i < statements.length(); i++) {
                    JSONObject item = statements.getJSONObject(i);
                    String statement = item.getString("statement").trim();
                    String sql = statement.toUpperCase(Locale.ROOT);
                    if (statement.contains(";") || !(sql.startsWith("CREATE TABLE IF NOT EXISTS ")
                        || sql.startsWith("CREATE INDEX IF NOT EXISTS ") || sql.startsWith("INSERT ")
                        || sql.startsWith("UPDATE ") || sql.startsWith("DELETE "))) {
                        throw new IllegalArgumentException("Invalid ledger statement");
                    }
                    database.execSQL(statement, arguments(item.optJSONArray("values")));
                }
                database.setTransactionSuccessful();
            } finally {
                database.endTransaction();
            }
            call.resolve();
        } catch (Exception error) {
            call.reject("Could not save to the encrypted transaction database.");
        }
    }

    @Override
    protected synchronized void handleOnDestroy() {
        if (database != null) {
            database.close();
            database = null;
        }
    }
}
