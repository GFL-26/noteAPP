package com.noteapp.app;

import android.Manifest;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PermissionState;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * BaiduSpeechPlugin - 百度语音识别云端API原生桥接插件
 *
 * 功能：
 *   getToken({apiKey, secretKey}) - 获取百度 access_token（绕过 WebView CORS 限制）
 *   recognize({audioBase64, token}) - 发送音频到百度短语音识别API
 *
 * 设计原因：
 *   Capacitor WebView 的 fetch() 受浏览器 CORS 策略限制，
 *   百度云端 API 不支持浏览器端跨域请求，导致 fetch 静默失败。
 *   通过原生 Java 层发送 HTTP 请求，完全绕过 CORS 限制。
 *
 * 百度API文档参考：
 *   Token: https://ai.baidu.com/ai-docREFERENCE/sdk/asr-qk3vxnt5w
 *   ASR:   https://ai.baidu.com/ai-docREFERENCE/API/asr-rsylq66mf
 */
@CapacitorPlugin(
    name = "BaiduSpeechPlugin",
    permissions = {
        @Permission(
            alias = "microphone",
            strings = {
                Manifest.permission.RECORD_AUDIO
            }
        )
    }
)
public class BaiduSpeechPlugin extends Plugin {

    private static final String TAG = "BaiduSpeechPlugin";
    private static final String TOKEN_URL = "https://aip.baidubce.com/oauth/2.0/token";
    private static final String ASR_URL = "https://vop.baidu.com/server_api";
    private static final int CONNECT_TIMEOUT = 15000;
    private static final int READ_TIMEOUT = 30000;
    private static final int SAMPLE_RATE = 16000;
    // ============================================================
    // 百度短语音API安全限制
    //  - 官方限制：请求体≤10MB，时长≤60s
    //  - 保守配置：WAV 大小 > 5MB 时在发送前拒绝，避免触发 3310 content len too long
    //  - 16kHz 16bit 1ch 的 WAV 理论大小: 32000 bytes/s (PCM) + 44字节头
    //    15s ≈ 480,044 bytes ≈ 469 KB
    // ============================================================
    private static final int MAX_WAV_BYTES = 5 * 1024 * 1024; // 5MB
    // PCM bytes per second for 16kHz/16bit/mono: 32000
    private static final int BYTES_PER_SECOND = SAMPLE_RATE * 2;

    private AudioRecord audioRecord = null;
    private ByteArrayOutputStream pcmBuffer = null;
    private ExecutorService recordExecutor = Executors.newSingleThreadExecutor();
    private ExecutorService stopExecutor = Executors.newSingleThreadExecutor();
    private Future<?> recordFuture = null;
    private AtomicBoolean recording = new AtomicBoolean(false);

    @Override
    public void load() {
        super.load();
        Log.d(TAG, "BaiduSpeechPlugin 已加载");
    }

    /**
     * 开始原生录音（16kHz / 单声道 / 16bit PCM，最终封装成 WAV）
     * 原生录音可避免 Android WebView MediaRecorder 只能输出 webm/ogg，
     * 而百度短语音 API 不兼容 webm 的问题。
     */
    @PluginMethod
    public void startRecording(final PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermCallback");
            return;
        }
        doStartRecording(call);
    }

    @PermissionCallback
    private void micPermCallback(PluginCall call) {
        doStartRecording(call);
    }

    private void doStartRecording(final PluginCall call) {
        try {
            recording.set(false);
            if (recordFuture != null) {
                try {
                    recordFuture.get(1000, TimeUnit.MILLISECONDS);
                } catch (Exception ignored) {}
            }
            stopAudioRecordInternal();

            final int minBuffer;
            int bufferSize = AudioRecord.getMinBufferSize(
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT);
            if (bufferSize <= 0) {
                minBuffer = SAMPLE_RATE * 2;
            } else {
                minBuffer = bufferSize;
            }

            final AudioRecord record = new AudioRecord(
                    MediaRecorder.AudioSource.MIC,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    minBuffer * 2);

            if (record.getState() != AudioRecord.STATE_INITIALIZED) {
                record.release();
                call.reject("麦克风初始化失败");
                return;
            }

            audioRecord = record;
            pcmBuffer = new ByteArrayOutputStream();
            recording.set(true);

            recordFuture = recordExecutor.submit(new Runnable() {
                @Override
                public void run() {
                    byte[] buffer = new byte[minBuffer];
                    try {
                        record.startRecording();
                        Log.d(TAG, "原生录音已开始，采样率=" + SAMPLE_RATE);
                        while (recording.get()
                                && record.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                            int read = record.read(buffer, 0, buffer.length);
                            if (read > 0) {
                                synchronized (pcmBuffer) {
                                    pcmBuffer.write(buffer, 0, read);
                                }
                            }
                        }
                    } catch (Exception e) {
                        Log.e(TAG, "原生录音线程异常", e);
                    } finally {
                        try {
                            if (record.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                                record.stop();
                            }
                        } catch (Exception ignored) {}
                        record.release();
                    }
                }
            });

            JSObject ret = new JSObject();
            ret.put("success", true);
            call.resolve(ret);
        } catch (Exception e) {
            Log.e(TAG, "启动原生录音失败", e);
            call.reject("启动录音失败: " + e.getMessage());
        }
    }

    /**
     * 停止原生录音并返回 WAV Base64
     */
    @PluginMethod
    public void stopRecording(final PluginCall call) {
        // 停止任务不能排队到 recordExecutor：
        // 录音循环正占着 recordExecutor，停止任务排进去就永远轮不到执行，
        // 导致 recording 标志无法置 false，AudioRecord 会一直录音。
        // 使用独立的 stopExecutor 让停止任务可以立刻打断录音循环。
        stopExecutor.execute(new Runnable() {
            @Override
            public void run() {
                // ============================================================
                // 【关键修复 #1：解决松开录音键仍然监听】
                //  stopRecording 必须保证不论成功/失败/空pcm/过大，
                //  都最终调用 stopAudioRecordInternal()，否则 AudioRecord
                //  对象会一直保留 RECORDING 状态，系统每1秒输出
                //  [audioRecordData] 日志，且持续占用麦克风资源
                // ============================================================
                try {
                    recording.set(false);
                    if (recordFuture != null) {
                        try {
                            recordFuture.get(1500, TimeUnit.MILLISECONDS);
                        } catch (Exception ignored) {
                            // 1.5s内录音线程还没退出（可能阻塞在record.read()）
                            // → 主动cancel + 立刻stop AudioRecord 强制打断
                            try { recordFuture.cancel(true); } catch (Exception ignored2) {}
                            Log.w(TAG, "stopRecording: 录音线程未在1.5s内结束，已强制 cancel");
                        }
                    }
                } catch (Exception ignored) {}

                try {
                    byte[] pcm = null;
                    if (pcmBuffer != null && pcmBuffer.size() > 0) {
                        synchronized (pcmBuffer) {
                            pcm = pcmBuffer.toByteArray();
                            pcmBuffer.reset();
                        }
                    }

                    if (pcm == null || pcm.length == 0) {
                        call.reject("没有获取到录音数据");
                        return;
                    }

                    byte[] wav = buildWav(pcm, SAMPLE_RATE, 1, 16);
                    double pcmDurationSec = (double) pcm.length / BYTES_PER_SECOND;
                    String base64 = android.util.Base64.encodeToString(wav, android.util.Base64.NO_WRAP);
                    Log.d(TAG, "原生录音完成: " +
                            "PCM=" + pcm.length + " bytes, " +
                            String.format("时长=%.2fs, ", pcmDurationSec) +
                            "WAV=" + wav.length + " bytes, " +
                            "Base64=" + base64.length() + " chars");

                    if (wav.length > MAX_WAV_BYTES) {
                        Log.w(TAG, "录音超过安全上限 " + MAX_WAV_BYTES + " bytes, " +
                                "实际 " + wav.length + " bytes（时长约" + String.format("%.1f", pcmDurationSec) + "s）");
                        call.reject("录音过长（" + String.format("%.1f", pcmDurationSec) +
                                "秒），请缩短至15秒以内后重试");
                        return;
                    }

                    JSObject ret = new JSObject();
                    ret.put("success", true);
                    ret.put("audioBase64", base64);
                    ret.put("audioLength", wav.length);
                    ret.put("format", "wav");
                    ret.put("mimeType", "audio/wav");
                    call.resolve(ret);
                } catch (Exception e) {
                    Log.e(TAG, "停止原生录音失败", e);
                    call.reject("停止录音失败: " + e.getMessage());
                } finally {
                    // ============================================================
                    // ★ finally 保证：成功/失败/pcm空/超长 → 都会关 AudioRecord
                    // ============================================================
                    stopAudioRecordInternal();
                }
            }
        });
    }

    /**
     * 取消原生录音，不产生识别结果
     * 【修复 #1】强制打断 record.read()：若录音线程未在超时时间内退出，
     *           则 cancel(true) 中断线程 + 立刻 AudioRecord.stop()。
     *           这是解决页面切换/设置打开时仍继续录音的核心。
     */
    @PluginMethod
    public void cancelRecording(final PluginCall call) {
        stopExecutor.execute(new Runnable() {
            @Override
            public void run() {
                recording.set(false);
                if (recordFuture != null) {
                    try {
                        recordFuture.get(800, TimeUnit.MILLISECONDS);
                    } catch (Exception e) {
                        try { recordFuture.cancel(true); } catch (Exception ignored) {}
                        Log.w(TAG, "cancelRecording: 录音线程800ms未退出，已强制cancel");
                    }
                }
                stopAudioRecordInternal();
                JSObject ret = new JSObject();
                ret.put("success", true);
                call.resolve(ret);
            }
        });
    }

    /**
     * 停止并释放 AudioRecord（幂等，多次调用安全）
     * 【修复 #1】在调用 record.stop() 前，先直接 set(false) +
     *           判断 state 再 stop → 避免 IllegalStateException；
     *           最后 audioRecord=null、pcmBuffer.reset() 确保无引用泄漏。
     */
    private void stopAudioRecordInternal() {
        recording.set(false);
        try {
            AudioRecord local = audioRecord;
            if (local != null) {
                int state = local.getRecordingState();
                if (state == AudioRecord.RECORDSTATE_RECORDING) {
                    try { local.stop(); } catch (Exception ignored) {}
                }
                try { local.release(); } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}
        audioRecord = null;
        synchronized (this) {
            if (pcmBuffer != null) {
                pcmBuffer.reset();
            }
        }
        Log.d(TAG, "stopAudioRecordInternal 已执行，AudioRecord已释放");
    }

    private static byte[] buildWav(byte[] pcm, int sampleRate, int channels, int bitsPerSample) {
        int byteRate = sampleRate * channels * bitsPerSample / 8;
        int blockAlign = channels * bitsPerSample / 8;
        int dataSize = pcm.length;
        ByteBuffer buffer = ByteBuffer.allocate(44 + dataSize).order(ByteOrder.LITTLE_ENDIAN);

        buffer.put("RIFF".getBytes(StandardCharsets.US_ASCII));
        buffer.putInt(36 + dataSize);
        buffer.put("WAVE".getBytes(StandardCharsets.US_ASCII));
        buffer.put("fmt ".getBytes(StandardCharsets.US_ASCII));
        buffer.putInt(16);
        buffer.putShort((short) 1);
        buffer.putShort((short) channels);
        buffer.putInt(sampleRate);
        buffer.putInt(byteRate);
        buffer.putShort((short) blockAlign);
        buffer.putShort((short) bitsPerSample);
        buffer.put("data".getBytes(StandardCharsets.US_ASCII));
        buffer.putInt(dataSize);
        buffer.put(pcm);

        return buffer.array();
    }

    /**
     * 获取百度 API access_token
     * 文档要求：GET 方法，参数 grant_type=client_credentials, client_id, client_secret
     */
    @PluginMethod
    public void getToken(final PluginCall call) {
        final String apiKey = call.getString("apiKey", "");
        final String secretKey = call.getString("secretKey", "");

        if (apiKey == null || apiKey.isEmpty()) {
            call.reject("缺少百度 API Key");
            return;
        }
        if (secretKey == null || secretKey.isEmpty()) {
            call.reject("缺少百度 Secret Key");
            return;
        }

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                // 构造 GET 请求 URL
                // 注意：百度官方文档明确要求用 GET 方法获取 token
                String urlStr = TOKEN_URL
                        + "?grant_type=client_credentials"
                        + "&client_id=" + URLEncoder.encode(apiKey, "UTF-8")
                        + "&client_secret=" + URLEncoder.encode(secretKey, "UTF-8");

                Log.d(TAG, "获取 token URL: " + urlStr.replace(secretKey, "***"));

                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(CONNECT_TIMEOUT);
                conn.setReadTimeout(READ_TIMEOUT);
                conn.setRequestProperty("Content-Type", "application/json");

                int responseCode = conn.getResponseCode();
                Log.d(TAG, "Token HTTP 响应码: " + responseCode);

                String responseBody = readResponse(conn);
                Log.d(TAG, "Token 响应: " + responseBody);

                if (responseCode == 200) {
                    // 解析 JSON 响应
                    org.json.JSONObject json = new org.json.JSONObject(responseBody);
                    if (json.has("access_token")) {
                        JSObject result = new JSObject();
                        result.put("success", true);
                        result.put("token", json.getString("access_token"));
                        int expiresIn = json.optInt("expires_in", 2592000);
                        // 提前 1 小时过期
                        result.put("expiresAt", System.currentTimeMillis() + (expiresIn - 3600) * 1000L);
                        call.resolve(result);
                    } else if (json.has("error")) {
                        call.reject("百度 API 错误: " + json.optString("error_description", json.optString("error")));
                    } else {
                        call.reject("响应格式错误: " + responseBody);
                    }
                } else {
                    call.reject("HTTP " + responseCode + ": " + responseBody);
                }
            } catch (Exception e) {
                Log.e(TAG, "获取 Token 失败", e);
                call.reject("获取 Token 失败: " + e.getMessage());
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
        }).start();
    }

    /**
     * 发送音频到百度短语音识别 API
     *
     * 百度短语音识别 API 要求：
     *   - POST JSON 请求
     *   - format: wav/pcm/amr/m4a（实测 webm 也可识别）
     *   - rate: 16000 或 8000
     *   - channel: 1
     *   - speech: base64 编码的音频数据
     *   - len: 音频字节数
     *   - token: access_token
     */
    @PluginMethod
    public void recognize(final PluginCall call) {
        final String audioBase64 = call.getString("audioBase64", "");
        final String token = call.getString("token", "");
        final String format = call.getString("format", "wav");
        final int rate = call.getInt("rate", 16000);
        final int channel = call.getInt("channel", 1);
        final String cuid = call.getString("cuid", "noteapp_android");

        if (audioBase64 == null || audioBase64.isEmpty()) {
            call.reject("音频数据为空");
            return;
        }
        if (token == null || token.isEmpty()) {
            call.reject("Token 为空，请先获取 Token");
            return;
        }

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                // 解码 base64 音频计算字节长度
                byte[] audioBytes = android.util.Base64.decode(audioBase64, android.util.Base64.DEFAULT);
                int audioLen = audioBytes.length;
                // 估算录音时长（用于排错）: WAV 格式默认 16kHz/16bit/mono = 32KB/s
                double estSec = (audioLen - 44.0) / BYTES_PER_SECOND;
                if (estSec < 0) estSec = (double) audioLen / BYTES_PER_SECOND;
                Log.d(TAG, "ASR: 解码后WAV大小=" + audioLen + " bytes（约" +
                        (audioLen / 1024.0) + " KB），估算时长=" + String.format("%.2fs", estSec));

                // ============================================================
                // 【3310防护】原生层也做一次大小校验，双重保险
                // 注意：虽然 stopRecording 已校验，但 recognize 也可被其他方直接调用
                // ============================================================
                if (audioLen > MAX_WAV_BYTES) {
                    call.reject("录音过长（" + String.format("%.1f", estSec) +
                            "秒 / " + (audioLen / 1024.0 / 1024.0) + "MB），请缩短至15秒以内");
                    return;
                }

                // 构造 JSON 请求体
                org.json.JSONObject body = new org.json.JSONObject();
                body.put("format", format);
                body.put("rate", rate);
                body.put("channel", channel);
                body.put("cuid", cuid);
                body.put("token", token);
                body.put("speech", audioBase64);
                body.put("len", audioLen);

                String bodyStr = body.toString();
                int bodyBytes = bodyStr.getBytes("UTF-8").length;
                Log.d(TAG, "ASR 请求: format=" + format + ", rate=" + rate +
                        ", len=" + audioLen + ", JSON_body=" + bodyBytes + " bytes");

                // 如果整个JSON请求体已经接近10MB，打印强警告（百度限制10MB以内，建议保守）
                if (bodyBytes > 8 * 1024 * 1024) {
                    Log.w(TAG, "ASR 请求体过大（" + (bodyBytes / 1024.0 / 1024.0) +
                            "MB），可能触发百度 3310 content len too long 错误！");
                }

                URL url = new URL(ASR_URL);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setConnectTimeout(CONNECT_TIMEOUT);
                conn.setReadTimeout(READ_TIMEOUT);
                conn.setRequestProperty("Content-Type", "application/json;charset=UTF-8");
                conn.setRequestProperty("Accept", "application/json");

                // 写入请求体
                OutputStream os = conn.getOutputStream();
                os.write(bodyStr.getBytes("UTF-8"));
                os.flush();
                os.close();

                int responseCode = conn.getResponseCode();
                Log.d(TAG, "ASR HTTP 响应码: " + responseCode);

                String responseBody = readResponse(conn);
                Log.d(TAG, "ASR 响应: " + responseBody);

                if (responseCode == 200) {
                    org.json.JSONObject json = new org.json.JSONObject(responseBody);
                    int errNo = json.optInt("err_no", -1);

                    if (errNo == 0) {
                        // 识别成功
                        org.json.JSONArray result = json.optJSONArray("result");
                        String recognizedText = (result != null && result.length() > 0)
                                ? result.getString(0) : "";
                        Log.d(TAG, "ASR 识别成功，文本长度=" + recognizedText.length());

                        JSObject jsResult = new JSObject();
                        jsResult.put("success", true);
                        jsResult.put("text", recognizedText);
                        call.resolve(jsResult);
                    } else if (errNo == 3310) {
                        // ============================================================
                        // 【3310诊断专门日志】帮助定位问题:
                        //  3310 = content len too long，检查点:
                        //  1. audioLen 是否远超预期？
                        //  2. JSON body 是否>10MB？
                        //  3. base64 string 是否正确地被 len 匹配？
                        // ============================================================
                        Log.e(TAG, "【3310】诊断信息: " +
                                "err_msg=" + json.optString("err_msg") +
                                ", audioLen=" + audioLen +
                                ", WAV_KB=" + (audioLen / 1024.0) +
                                ", base64_chars=" + audioBase64.length() +
                                ", json_body_bytes=" + bodyBytes +
                                ", est_duration_sec=" + String.format("%.2f", estSec) +
                                ", format=" + format + ", rate=" + rate);
                        call.reject("百度识别错误 3310: " +
                                json.optString("err_msg", "content len too long") +
                                "（录音" + String.format("%.1f", estSec) + "秒，建议缩短到15秒以内）");
                    } else {
                        call.reject("百度识别错误 " + errNo + ": " + json.optString("err_msg", "未知错误"));
                    }
                } else {
                    call.reject("HTTP " + responseCode + ": " + responseBody);
                }
            } catch (Exception e) {
                Log.e(TAG, "语音识别请求失败", e);
                call.reject("语音识别请求失败: " + e.getMessage());
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
        }).start();
    }

    /**
     * 读取 HTTP 响应
     */
    private String readResponse(HttpURLConnection conn) throws Exception {
        StringBuilder sb = new StringBuilder();
        BufferedReader reader = null;
        try {
            if (conn.getResponseCode() >= 200 && conn.getResponseCode() < 300) {
                reader = new BufferedReader(new InputStreamReader(conn.getInputStream(), "UTF-8"));
            } else {
                reader = new BufferedReader(new InputStreamReader(conn.getErrorStream(), "UTF-8"));
            }
            if (reader != null) {
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line);
                }
                reader.close();
            }
        } catch (Exception e) {
            Log.w(TAG, "读取响应异常", e);
        }
        return sb.toString();
    }
}
