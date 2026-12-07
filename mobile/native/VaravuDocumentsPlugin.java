package cloud.verginjose.varavu;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import androidx.core.content.FileProvider;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.concurrent.TimeUnit;

@CapacitorPlugin(name = "VaravuDocuments")
public class VaravuDocumentsPlugin extends Plugin {
    private static final int MAX_PDF_BYTES = 12 * 1024 * 1024;

    @PluginMethod
    public void openPdf(PluginCall call) {
        String data = call.getString("data", "");
        if (data.length() > (MAX_PDF_BYTES / 3) * 4 || !data.startsWith("JVBERi0")) {
            call.reject("Invalid PDF");
            return;
        }

        try {
            byte[] pdf = Base64.decode(data, Base64.NO_WRAP);
            File directory = new File(getContext().getCacheDir(), "receipts");
            if (!directory.isDirectory() && !directory.mkdirs()) {
                throw new IOException("Could not create receipt cache");
            }
            File[] expired = directory.listFiles(file ->
                file.lastModified() < System.currentTimeMillis() - TimeUnit.HOURS.toMillis(1));
            if (expired != null) {
                for (File file : expired) file.delete();
            }

            File receipt = File.createTempFile("Varavu-receipt-", ".pdf", directory);
            try (FileOutputStream output = new FileOutputStream(receipt)) {
                output.write(pdf);
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", receipt);
            Intent view = new Intent(Intent.ACTION_VIEW)
                .setDataAndType(uri, "application/pdf")
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getActivity().startActivity(view);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("No PDF viewer is installed");
        } catch (IOException | IllegalArgumentException e) {
            call.reject("Could not open the PDF", e);
        }
    }
}
