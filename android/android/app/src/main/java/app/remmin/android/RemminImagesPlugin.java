package app.remmin.android;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import androidx.exifinterface.media.ExifInterface;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

@CapacitorPlugin(name = "RemminImages")
public class RemminImagesPlugin extends Plugin {
    private static final int MAX_SIDE = 1400;
    private static final int SAMPLE_SIDE = MAX_SIDE * 2;
    private static final int CHUNK_BYTES = 384 * 1024;
    private static final long MAX_INPUT_BYTES = 128L * 1024 * 1024;
    private static final long KEEP_BYTES = 350000;
    private final Map<String, Conversion> conversions = new HashMap<>();

    private static class Conversion {
        File input;
        File output;
        String mime;
        int width;
        int height;
        long size;
        boolean ready;
    }

    @PluginMethod
    public synchronized void convert(PluginCall call) {
        String id = call.getString("id", "");
        if (!validId(id)) {
            call.reject("Invalid image id");
            return;
        }
        Conversion conversion = conversions.get(id);
        try {
            boolean append = Boolean.TRUE.equals(call.getBoolean("append"));
            boolean complete = Boolean.TRUE.equals(call.getBoolean("complete"));
            if (!append) {
                if (conversion != null) {
                    delete(conversion);
                    conversions.remove(id);
                }
                File directory = new File(getContext().getCacheDir(), "remmin-images");
                if (!directory.exists() && !directory.mkdirs()) throw new IOException("Could not create image directory");
                conversion = new Conversion();
                conversion.input = new File(directory, id + ".input");
                conversion.output = new File(directory, id + ".output");
                conversions.put(id, conversion);
            }
            if (conversion == null || conversion.ready) throw new IOException("Invalid image upload");
            byte[] bytes = Base64.decode(call.getString("data", ""), Base64.DEFAULT);
            long already = append && conversion.input.exists() ? conversion.input.length() : 0;
            if (already + bytes.length > MAX_INPUT_BYTES) throw new IOException("Image is too large");
            try (OutputStream out = new FileOutputStream(conversion.input, append)) {
                out.write(bytes);
            }
            if (!complete) {
                JSObject ret = new JSObject();
                ret.put("complete", false);
                call.resolve(ret);
                return;
            }
            finish(conversion, call.getString("mime", ""));
            call.resolve(metadata(conversion));
        } catch (Exception e) {
            reject(conversion, id, call);
        } catch (OutOfMemoryError e) {
            reject(conversion, id, call);
        }
    }

    @PluginMethod
    public synchronized void result(PluginCall call) {
        String id = call.getString("id", "");
        Conversion conversion = conversions.get(id);
        try {
            if (!validId(id) || conversion == null || !conversion.ready) throw new IOException("Image result is not available");
            long offset = call.getData().optLong("offset", 0L);
            if (offset < 0 || offset >= conversion.size) throw new IOException("Invalid image offset");
            int count = (int) Math.min(CHUNK_BYTES, conversion.size - offset);
            byte[] bytes = new byte[count];
            try (RandomAccessFile file = new RandomAccessFile(conversion.output, "r")) {
                file.seek(offset);
                file.readFully(bytes);
            }
            long next = offset + count;
            JSObject ret = new JSObject();
            ret.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
            ret.put("offset", next);
            ret.put("complete", next >= conversion.size);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Could not read the converted image");
        }
    }

    @PluginMethod
    public synchronized void cancel(PluginCall call) {
        String id = call.getString("id", "");
        Conversion conversion = conversions.remove(id);
        if (conversion != null) delete(conversion);
        call.resolve();
    }

    private void finish(Conversion conversion, String requestedMime) throws Exception {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(conversion.input.getAbsolutePath(), bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) throw new IOException("Not an image");
        int orientation = orientation(conversion.input);
        String originalMime = normalizeMime(requestedMime, bounds.outMimeType);
        if (preserveOriginal(conversion.input, originalMime, bounds, orientation)) {
            copy(conversion.input, conversion.output);
            conversion.mime = originalMime;
            conversion.width = bounds.outWidth;
            conversion.height = bounds.outHeight;
        } else {
            encode(conversion, bounds, orientation);
        }
        conversion.size = conversion.output.length();
        if (conversion.size <= 0) throw new IOException("Empty image result");
        conversion.ready = true;
    }

    private void encode(Conversion conversion, BitmapFactory.Options bounds, int orientation) throws Exception {
        Bitmap source = null;
        Bitmap transformed = null;
        Bitmap flat = null;
        try {
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight);
            options.inPreferredConfig = Bitmap.Config.ARGB_8888;
            source = BitmapFactory.decodeFile(conversion.input.getAbsolutePath(), options);
            if (source == null) throw new IOException("Could not decode image");
            transformed = transform(source, orientation);
            if (transformed == null) throw new IOException("Could not transform image");
            boolean alpha = source.hasAlpha() || transformed.hasAlpha();
            conversion.mime = alpha ? "image/png" : "image/jpeg";
            conversion.width = transformed.getWidth();
            conversion.height = transformed.getHeight();
            try (OutputStream out = new FileOutputStream(conversion.output, false)) {
                if (alpha) {
                    if (!transformed.compress(Bitmap.CompressFormat.PNG, 100, out)) throw new IOException("Could not encode image");
                } else {
                    flat = Bitmap.createBitmap(conversion.width, conversion.height, Bitmap.Config.ARGB_8888);
                    Canvas canvas = new Canvas(flat);
                    canvas.drawColor(Color.WHITE);
                    canvas.drawBitmap(transformed, 0, 0, null);
                    if (!flat.compress(Bitmap.CompressFormat.JPEG, 85, out)) throw new IOException("Could not encode image");
                }
            }
        } finally {
            if (flat != null) flat.recycle();
            if (transformed != null && transformed != source) transformed.recycle();
            if (source != null) source.recycle();
        }
    }

    private static Bitmap transform(Bitmap source, int orientation) {
        Matrix matrix = new Matrix();
        switch (orientation) {
            case ExifInterface.ORIENTATION_FLIP_HORIZONTAL:
                matrix.setScale(-1, 1);
                break;
            case ExifInterface.ORIENTATION_ROTATE_180:
                matrix.setRotate(180);
                break;
            case ExifInterface.ORIENTATION_FLIP_VERTICAL:
                matrix.setRotate(180);
                matrix.postScale(-1, 1);
                break;
            case ExifInterface.ORIENTATION_TRANSPOSE:
                matrix.setRotate(90);
                matrix.postScale(-1, 1);
                break;
            case ExifInterface.ORIENTATION_ROTATE_90:
                matrix.setRotate(90);
                break;
            case ExifInterface.ORIENTATION_TRANSVERSE:
                matrix.setRotate(-90);
                matrix.postScale(-1, 1);
                break;
            case ExifInterface.ORIENTATION_ROTATE_270:
                matrix.setRotate(-90);
                break;
            default:
                break;
        }
        boolean swap = orientation == ExifInterface.ORIENTATION_TRANSPOSE || orientation == ExifInterface.ORIENTATION_ROTATE_90
                || orientation == ExifInterface.ORIENTATION_TRANSVERSE || orientation == ExifInterface.ORIENTATION_ROTATE_270;
        int width = swap ? source.getHeight() : source.getWidth();
        int height = swap ? source.getWidth() : source.getHeight();
        float scale = Math.min(1f, MAX_SIDE / (float) Math.max(width, height));
        if (scale < 1f) matrix.postScale(scale, scale);
        if (matrix.isIdentity()) return source;
        return Bitmap.createBitmap(source, 0, 0, source.getWidth(), source.getHeight(), matrix, true);
    }

    private static int sampleSize(int width, int height) {
        long maximum = Math.max(width, height);
        int sample = 1;
        while ((maximum + sample - 1) / sample > SAMPLE_SIDE && sample < (1 << 30)) sample <<= 1;
        return sample;
    }

    private static int orientation(File file) {
        try {
            ExifInterface exif = new ExifInterface(file.getAbsolutePath());
            return exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
        } catch (Exception e) {
            return ExifInterface.ORIENTATION_NORMAL;
        }
    }

    private static boolean preserveOriginal(File input, String mime, BitmapFactory.Options bounds, int orientation) {
        return input.length() < KEEP_BYTES && Math.max(bounds.outWidth, bounds.outHeight) <= MAX_SIDE
                && (orientation == ExifInterface.ORIENTATION_NORMAL || orientation == ExifInterface.ORIENTATION_UNDEFINED)
                && (mime.equals("image/png") || mime.equals("image/jpeg") || mime.equals("image/webp"));
    }

    private static String normalizeMime(String requested, String detected) {
        String mime = detected == null || detected.isEmpty() ? requested : detected;
        mime = mime == null ? "" : mime.toLowerCase(Locale.US).split(";", 2)[0];
        if (mime.equals("image/jpg") || mime.equals("image/pjpeg")) return "image/jpeg";
        if (mime.equals("image/x-png")) return "image/png";
        return mime;
    }

    private static JSObject metadata(Conversion conversion) {
        JSObject ret = new JSObject();
        ret.put("complete", true);
        ret.put("mime", conversion.mime);
        ret.put("size", conversion.size);
        ret.put("width", conversion.width);
        ret.put("height", conversion.height);
        return ret;
    }

    private void reject(Conversion conversion, String id, PluginCall call) {
        if (conversion != null) {
            conversions.remove(id);
            delete(conversion);
        }
        call.reject("Could not convert image");
    }

    private static boolean validId(String id) {
        return id != null && id.matches("[A-Za-z0-9_-]{1,80}");
    }

    private static void copy(File from, File to) throws IOException {
        try (InputStream in = new FileInputStream(from); OutputStream out = new FileOutputStream(to, false)) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
        }
    }

    private static void delete(Conversion conversion) {
        if (conversion.input != null && conversion.input.exists()) conversion.input.delete();
        if (conversion.output != null && conversion.output.exists() && !conversion.output.equals(conversion.input)) conversion.output.delete();
    }
}
