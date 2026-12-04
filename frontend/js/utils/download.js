import { isNativeMobile } from './api.js';

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error || new Error('Could not read the export'));
    reader.readAsDataURL(blob);
  });
}

/**
 * Save a generated file so the user can actually find it.
 *
 * In the Android WebView a plain `<a download>` silently does nothing even
 * though the old code reported success. The app instead writes the file to
 * its cache and opens the system share/save sheet. On the web the normal
 * browser download is kept.
 *
 * Returns a short status message for the toast.
 */
export async function saveFile(blob, filename) {
  const name = String(filename || 'export.csv').replace(/[^\w.-]+/g, '_');
  const filesystem = isNativeMobile() ? window.Capacitor?.Plugins?.Filesystem : null;
  const share = isNativeMobile() ? window.Capacitor?.Plugins?.Share : null;

  if (filesystem && share) {
    const data = await blobToBase64(blob);
    const { uri } = await filesystem.writeFile({
      path: name,
      data,
      directory: 'CACHE',
      encoding: 'base64',
    });
    await share.share({ title: name, url: uri, dialogTitle: 'Save or share your export' });
    return 'Choose where to save the CSV';
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return `CSV downloaded as ${name}`;
}
