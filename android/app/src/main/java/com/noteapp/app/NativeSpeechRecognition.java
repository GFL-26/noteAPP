package com.noteapp.app;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Log;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PermissionState;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * NativeSpeechRecognition - 调用 Android 系统语音识别服务的 Capacitor 插件
 *
 * 功能：
 *   - start(options): 开始语音识别
 *       options.language      : 语言代码（如 zh-CN）
 *       options.maxResults    : 最大候选结果数（默认 1）
 *       options.partialResults: 是否返回临时结果（默认 true）
 *   - stop(): 停止识别并返回最终结果
 *       返回: { text: string, matches: string[] }
 *   - available(): 检查设备是否支持语音识别
 *       返回: { supported: boolean }
 *
 * 事件：
 *   - partialResult(data): 临时识别结果 { text: string }
 *   - finalResult(data)  : 最终识别结果 { text: string, matches: string[] }
 *   - recognitionError(data): 错误 { code: string, message: string }
 */
@CapacitorPlugin(
    name = "NativeSpeechRecognition",
    permissions = {
        @Permission(
            alias = "speechRecognition",
            strings = {
                Manifest.permission.RECORD_AUDIO
            }
        )
    }
)
public class NativeSpeechRecognition extends Plugin implements RecognitionListener {

    private static final String TAG = "NativeSpeechRec";

    private SpeechRecognizer speechRecognizer = null;
    private PluginCall activeCall = null;        // 对应 start()/stop() 的调用
    private PluginCall permissionCall = null;    // 对应权限请求的调用
    private StringBuilder finalTextBuilder = new StringBuilder();
    private String lastPartialText = "";

    // 保存当前识别 Intent，用于 onResults 后自动重启识别器（实现连续识别）
    private Intent currentIntent = null;
    // 标记用户是否已调用 stop()，防止 onResults 中无限重启
    private boolean userStopped = false;

    // ============== 生命周期 ==============

    @Override
    public void load() {
        super.load();
        Log.d(TAG, "NativeSpeechRecognition plugin loaded");
    }

    // ============== 公共方法：检查设备支持 ==============

    @PluginMethod
    public void available(PluginCall call) {
        boolean supported = SpeechRecognizer.isRecognitionAvailable(getContext());
        Log.d(TAG, "语音识别支持情况: " + supported);
        JSObject ret = new JSObject();
        ret.put("supported", supported);
        call.resolve(ret);
    }

    // ============== 公共方法：开始识别 ==============

    @PluginMethod
    public void start(final PluginCall call) {
        // 1. 权限检查（Capacitor 8+ 使用 PermissionState 枚举）
        if (getPermissionState("speechRecognition") != PermissionState.GRANTED) {
            Log.d(TAG, "缺少麦克风权限，请求权限...");
            this.permissionCall = call;
            requestPermissionForAlias("speechRecognition", call, "speechPermCallback");
            return;
        }

        doStartRecognition(call);
    }

    @PermissionCallback
    private void speechPermCallback(PluginCall call) {
        Log.d(TAG, "权限回调: state=" + getPermissionState("speechRecognition"));
        // 无论权限是否授予，都尝试启动（某些系统会在识别时再弹一次权限）
        if (this.permissionCall != null) {
            doStartRecognition(this.permissionCall);
            this.permissionCall = null;
        } else {
            doStartRecognition(call);
        }
    }

    private void doStartRecognition(final PluginCall call) {
        try {
            // 如果上一个还在运行，先停止
            if (speechRecognizer != null) {
                try { speechRecognizer.stopListening(); } catch (Exception ignored) {}
                try { speechRecognizer.destroy(); } catch (Exception ignored) {}
                speechRecognizer = null;
            }

            // 读取参数
            String language = call.getString("language", "zh-CN");
            int maxResults = call.getInt("maxResults", 1);
            boolean partialResults = call.getBoolean("partialResults", true);

            // 创建识别器
            speechRecognizer = SpeechRecognizer.createSpeechRecognizer(getContext());
            speechRecognizer.setRecognitionListener(this);

            // 构造 Intent
            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                    RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, language);
            try {
                intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, language);
            } catch (Exception ignored) {}
            intent.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, maxResults);
            intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, partialResults);

            // 关键修复：延长静音判定阈值，避免用户换气时被误判为话语结束
            // 默认约 800ms 即判定结束，改为 3000ms，给用户足够的停顿空间
            try {
                intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 3000);
                intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 2000);
                intent.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 1000);
            } catch (Exception ignored) {
                // 部分 Android 版本不支持这些参数，忽略即可
            }
            // 需要离线时可打开：
            // intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);

            // 保存 Intent 供 onResults 后重启使用
            currentIntent = intent;
            userStopped = false;

            activeCall = call;
            finalTextBuilder.setLength(0);
            lastPartialText = "";

            // 在主线程执行（SpeechRecognizer 要求）
            getActivity().runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        speechRecognizer.startListening(intent);
                        Log.d(TAG, "startListening 已调用，语言=" + language);
                        // start() 本身不立即返回结果，结果通过事件和 stop() 返回
                        // 这里不立即 resolve，等 stop() 时再 resolve
                    } catch (Exception e) {
                        Log.e(TAG, "startListening 异常", e);
                        if (activeCall != null) {
                            activeCall.reject("启动语音识别失败: " + e.getMessage());
                            activeCall = null;
                        }
                    }
                }
            });
        } catch (Exception e) {
            Log.e(TAG, "start() 异常", e);
            call.reject("启动语音识别失败: " + e.getMessage());
        }
    }

    // ============== 公共方法：停止识别 ==============

    @PluginMethod
    public void stop(PluginCall call) {
        // 标记用户已停止，阻止 onResults 中的自动重启
        userStopped = true;
        try {
            if (speechRecognizer != null) {
                final PluginCall finalCall = call;
                getActivity().runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            speechRecognizer.stopListening();
                            Log.d(TAG, "stopListening 已调用");
                        } catch (Exception e) {
                            Log.w(TAG, "stopListening 异常", e);
                        }
                        // 延迟 500ms 再返回，等待最后的 onResults 回调触发完成
                        // 原来只有 200ms，可能在 onResults 触发前就返回了不完整结果
                        try {
                            Thread.sleep(500);
                        } catch (InterruptedException ignored) {}
                        resolveFinalResult(finalCall);
                    }
                });
            } else {
                resolveFinalResult(call);
            }
        } catch (Exception e) {
            Log.e(TAG, "stop() 异常", e);
            resolveFinalResult(call);
        }
    }

    private synchronized void resolveFinalResult(PluginCall call) {
        JSObject ret = new JSObject();
        String finalText = finalTextBuilder.toString().trim();
        ret.put("text", finalText);
        JSArray matches = new JSArray();
        matches.put(finalText);
        ret.put("matches", matches);
        Log.d(TAG, "返回识别结果: '" + finalText + "'");
        call.resolve(ret);

        // 通知事件
        try {
            JSObject evt = new JSObject();
            evt.put("text", finalText);
            notifyListeners("finalResult", evt);
        } catch (Exception ignored) {}

        // 清理
        try {
            if (speechRecognizer != null) {
                speechRecognizer.destroy();
            }
        } catch (Exception ignored) {}
        speechRecognizer = null;
        activeCall = null;
        currentIntent = null;
        userStopped = false;
    }

    // ============== RecognitionListener 回调 ==============

    @Override
    public void onReadyForSpeech(Bundle params) {
        Log.d(TAG, "onReadyForSpeech");
    }

    @Override
    public void onBeginningOfSpeech() {
        Log.d(TAG, "onBeginningOfSpeech");
    }

    @Override
    public void onRmsChanged(float rmsdB) {
        // 音量变化，可选使用
    }

    @Override
    public void onBufferReceived(byte[] buffer) { }

    @Override
    public void onEndOfSpeech() {
        Log.d(TAG, "onEndOfSpeech");
    }

    @Override
    public void onError(int error) {
        String code = errorCodeToString(error);
        String message = "语音识别错误: " + code + "(" + error + ")";
        Log.w(TAG, message);

        // no-speech / speech-timeout 等常见非致命错误只通知事件，不直接 reject
        JSObject evt = new JSObject();
        evt.put("code", code);
        evt.put("message", message);
        try {
            notifyListeners("recognitionError", evt);
        } catch (Exception ignored) {}

        // 致命错误：清理
        // 只用 SDK 定义的常量判断
        if (error == SpeechRecognizer.ERROR_CLIENT
            || error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS
            || error == 10 /* ERROR_LANGUAGE_NOT_SUPPORTED (API 31+) */) {
            if (activeCall != null) {
                activeCall.reject(message);
                activeCall = null;
            }
            try {
                if (speechRecognizer != null) speechRecognizer.destroy();
            } catch (Exception ignored) {}
            speechRecognizer = null;
        }
    }

    @Override
    public void onResults(Bundle results) {
        ArrayList<String> matches = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (matches != null && !matches.isEmpty()) {
            String text = matches.get(0);
            Log.d(TAG, "onResults 段落: " + text);
            // 累加多段结果（用户说话中途停顿会产生多段 onResults）
            if (finalTextBuilder.length() > 0) finalTextBuilder.append(" ");
            finalTextBuilder.append(text);
            Log.d(TAG, "当前累计文本: " + finalTextBuilder.toString());
        }

        // 关键修复：onResults 后自动重启识别器，实现连续识别
        // Android SpeechRecognizer 在 onResults 后会自动停止，
        // 如果用户还没松手（userStopped=false），需要重新启动监听
        if (!userStopped && activeCall != null && currentIntent != null) {
            Log.d(TAG, "用户仍在录音中，自动重启识别器...");
            restartRecognition();
        }
    }

    /**
     * 重启语音识别器（用于 onResults 后继续监听）
     * 复用之前保存的 currentIntent，保持语言和参数一致
     */
    private void restartRecognition() {
        try {
            if (speechRecognizer == null || currentIntent == null) return;

            // SpeechRecognizer 必须在主线程操作
            getActivity().runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        // 重新设置监听器（某些设备 onResults 后会丢失）
                        speechRecognizer.setRecognitionListener(NativeSpeechRecognition.this);
                        speechRecognizer.startListening(currentIntent);
                        Log.d(TAG, "识别器已重启，继续监听后续语音");
                    } catch (Exception e) {
                        Log.w(TAG, "重启识别器失败，可能用户已停顿较久", e);
                    }
                }
            });
        } catch (Exception e) {
            Log.w(TAG, "restartRecognition 异常", e);
        }
    }

    @Override
    public void onPartialResults(Bundle partialResults) {
        ArrayList<String> matches = partialResults.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (matches != null && !matches.isEmpty()) {
            String partial = matches.get(0);
            if (partial == null || partial.isEmpty()) return;
            lastPartialText = partial;
            Log.v(TAG, "onPartialResults: " + partial);

            // 构造「已确认文本 + 部分文本」的组合
            String combined = finalTextBuilder.length() > 0
                ? finalTextBuilder.toString().trim() + " " + partial
                : partial;

            // 通知 JS 端
            try {
                JSObject evt = new JSObject();
                evt.put("text", combined);
                notifyListeners("partialResult", evt);
            } catch (Exception ignored) {}
        }
    }

    @Override
    public void onEvent(int eventType, Bundle params) { }

    // ============== 工具 ==============

    private static String errorCodeToString(int code) {
        // 注意：为了避免不同 API 级别常量值冲突，
        // 按常见值从低到高用 if 判断：
        //   1: ERROR_NETWORK_TIMEOUT
        //   2: ERROR_NETWORK
        //   3: ERROR_AUDIO
        //   4: ERROR_SERVER
        //   5: ERROR_CLIENT
        //   6: ERROR_SPEECH_TIMEOUT
        //   7: ERROR_NO_MATCH
        //   8: ERROR_RECOGNIZER_BUSY
        //   9: ERROR_NOT_SUPPORTED (API 31+) 或 ERROR_INSUFFICIENT_PERMISSIONS (旧版)
        //  10: ERROR_LANGUAGE_NOT_SUPPORTED (API 31+)
        //  11: ERROR_LANGUAGE_UNAVAILABLE (API 31+)
        //  12: ERROR_INSUFFICIENT_PERMISSIONS (API 31+)
        switch (code) {
            case SpeechRecognizer.ERROR_NETWORK_TIMEOUT: return "network_timeout";
            case SpeechRecognizer.ERROR_NETWORK: return "network";
            case SpeechRecognizer.ERROR_AUDIO: return "audio";
            case SpeechRecognizer.ERROR_SERVER: return "server";
            case SpeechRecognizer.ERROR_CLIENT: return "client";
            case SpeechRecognizer.ERROR_SPEECH_TIMEOUT: return "speech_timeout";
            case SpeechRecognizer.ERROR_NO_MATCH: return "no_match";
            case SpeechRecognizer.ERROR_RECOGNIZER_BUSY: return "recognizer_busy";
            default:
                if (code == 10) return "language_not_supported";
                if (code == 11) return "language_unavailable";
                if (code == 9) {
                    // 可能是 ERROR_NOT_SUPPORTED (API 31+) 或 ERROR_INSUFFICIENT_PERMISSIONS (旧版)
                    try {
                        if (SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS == 9) {
                            return "insufficient_permissions";
                        }
                    } catch (Throwable ignored) {}
                    return "not_supported";
                }
                if (code == 12) return "insufficient_permissions";
                return "unknown_" + code;
        }
    }
}
