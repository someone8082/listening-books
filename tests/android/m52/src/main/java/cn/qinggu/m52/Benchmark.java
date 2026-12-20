package cn.qinggu.m52;

import android.content.Context;
import android.os.Debug;
import android.os.SystemClock;
import com.k2fsa.sherpa.onnx.*;
import java.io.*;
import java.security.MessageDigest;
import java.util.*;
import org.json.*;

final class Benchmark {
    private static double elapsed(long start) {
        return (SystemClock.elapsedRealtimeNanos() - start) / 1e6;
    }

    private static String asset(Context context, String name) throws IOException {
        try (Scanner reader = new Scanner(context.getAssets().open(name), "UTF-8")) {
            return reader.useDelimiter("\\A").next();
        }
    }

    private static long check(File dir, JSONObject files) throws Exception {
        long bytes = 0;
        byte[] buf = new byte[65536];
        for (Iterator<String> keys = files.keys(); keys.hasNext();) {
            String name = keys.next();
            MessageDigest hash = MessageDigest.getInstance("SHA-256");
            try (InputStream in = new FileInputStream(new File(dir, name))) {
                for (int n; (n = in.read(buf)) != -1;) {
                    hash.update(buf, 0, n);
                    bytes += n;
                }
            }
            String hex = String.format(Locale.ROOT, "%064x", new java.math.BigInteger(1, hash.digest()));
            if (!hex.equals(files.getString(name))) throw new IOException("校验失败 " + name);
        }
        return bytes;
    }

    private static OfflineTtsConfig config(String path, boolean kokoro, int threads, String provider) {
        OfflineTtsConfig config = new OfflineTtsConfig();
        OfflineTtsModelConfig model = config.getModel();
        model.setNumThreads(threads);
        model.setProvider(provider);
        if (kokoro) {
            OfflineTtsKokoroModelConfig k = model.getKokoro();
            k.setModel(path + "model.int8.onnx");
            k.setTokens(path + "tokens.txt");
            k.setVoices(path + "voices.bin");
            k.setLexicon(path + "lexicon-us-en.txt," + path + "lexicon-zh.txt");
            config.setRuleFsts(path + "phone-zh.fst," + path + "date-zh.fst," + path + "number-zh.fst");
        } else {
            OfflineTtsVitsModelConfig v = model.getVits();
            v.setModel(path + "model.onnx");
            v.setTokens(path + "tokens.txt");
            v.setLexicon(path + "lexicon.txt");
            config.setRuleFsts(path + "phone.fst," + path + "date.fst," + path + "number.fst," + path + "new_heteronym.fst");
        }
        return config;
    }

    interface Progress { void show(String status); }

    static void run(Context context, String name, int threads, boolean full, String provider, Progress progress) throws Exception {
        File root = context.getFilesDir();
        JSONObject spec = new JSONObject(asset(context, "models.json")).getJSONObject(name);
        File dir = new File(root, name + "-" + spec.getString("sha256").substring(0, 12));
        if (!dir.isDirectory()) throw new IOException("请先通过测试脚本准备 " + name + " 模型");
        long size = check(dir, spec.getJSONObject("files"));
        JSONArray rows = new JSONArray(asset(context, "corpus.json"));
        int count = full ? rows.length() : 8;
        boolean kokoro = name.equals("kokoro");
        String tag = name + "-" + threads + "-" + provider;
        File report = new File(root, tag + ".jsonl");
        long start = SystemClock.elapsedRealtimeNanos();
        if (provider.equals("nnapi") && android.os.Build.VERSION.SDK_INT < 27) {
            throw new IOException("NNAPI 需要 Android 8.1 或更高版本");
        }
        OfflineTts tts = new OfflineTts(null, config(dir + "/", kokoro, threads, provider));
        double init = elapsed(start);
        try (BufferedWriter out = new BufferedWriter(new FileWriter(report))) {
            int voices = tts.numSpeakers();
            if (voices < (kokoro ? 2 : 1)) throw new IOException("声线数量异常");
            out.write(new JSONObject().put("engine", name).put("runtime", "sherpa-onnx-2.0.4")
                .put("archiveSha256", spec.getString("sha256")).put("bytes", size)
                .put("abi", android.os.Build.SUPPORTED_ABIS[0]).put("threads", threads)
                .put("backend", provider).put("providerRequested", provider)
                .put("speakers", voices).put("initMs", init)
                .put("rows", count).toString());
            out.newLine();
            out.flush();
            double ms = 0, seconds = 0;
            for (int i = 0; i < count; ++i) {
                JSONObject row = rows.getJSONObject(i);
                JSONArray parts = row.getJSONArray("segments");
                String id = row.getString("id");
                progress.show(name + " · " + threads + " 线程\n" + (i+1) + " / " + count + "  " + id);
                for (int j = 0; j < parts.length(); ++j) {
                    if (Thread.interrupted()) throw new InterruptedException();
                    JSONObject part = parts.getJSONObject(j);
                    int sid = kokoro && part.getString("voice").equals("B") ? 1 : 0;
                    long begin = SystemClock.elapsedRealtimeNanos();
                    GeneratedAudio audio = tts.generate(part.getString("text"), sid, 1f);
                    double gen = elapsed(begin);
                    float peak = 0;
                    for (float x : audio.getSamples()) peak = Math.max(peak, Math.abs(x));
                    if (!Float.isFinite(peak) || peak < 0.0001f || audio.getSampleRate() <= 0)
                        throw new IOException("音频为空或异常 " + id);
                    double duration = (double) audio.getSamples().length / audio.getSampleRate();
                    String wav = tag + "-" + id + "-" + j + ".wav";
                    if (!audio.save(new File(root, wav).getPath())) throw new IOException("写入音频失败");
                    double disk = elapsed(begin);
                    ms += gen;
                    seconds += duration;
                    out.write(new JSONObject().put("id", id).put("part", j).put("sid", sid)
                        .put("rate", audio.getSampleRate()).put("seconds", duration).put("wav", wav)
                        .put("generateMs", gen).put("toFileMs", disk).put("pssKiB", Debug.getPss())
                        .put("generateRtf", gen / (1000 * duration)).toString());
                    out.newLine();
                    out.flush();
                }
            }
            out.write(new JSONObject().put("complete", true).put("generateRtf", ms / (1000 * seconds)).toString());
            out.newLine();
            progress.show(String.format(Locale.ROOT, "%s · %s · %d 线程 · %d 个音色\n%d 条完成 · %.1f 秒音频\n纯合成 RTF %.3f（不含播放）",
                name, provider, threads, voices, count, seconds, ms / (1000 * seconds)));
        } finally {
            tts.release();
        }
    }
}
