package com.noteapp.app;

import android.os.Bundle;
import android.webkit.WebView;
import android.util.Log;

import com.getcapacitor.BridgeActivity;
import com.noteapp.app.NativeSpeechRecognition;

/**
 * MainActivity - Capacitor 入口 Activity
 *
 * 注册我们的自定义插件：NativeSpeechRecognition
 * 该插件调用 Android 系统的 SpeechRecognizer API 实现语音识别，
 * 无需下载额外模型（依赖系统预装的语音服务如百度、讯飞、Google 等）
 *
 * 重写 onBackPressed：
 * - 设置面板打开时，按返回键关闭设置面板（而非退出应用）
 * - 其他页面按返回键正常退出应用
 */
public class MainActivity extends BridgeActivity {

    private static final String TAG = "MainActivity";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 注册自定义语音识别插件
        registerPlugin(NativeSpeechRecognition.class);
        super.onCreate(savedInstanceState);
    }

    /**
     * 重写返回键处理：
     * 1. 先通过 JS 检查设置面板是否打开
     * 2. 如果打开 → 关闭设置面板，不退出应用
     * 3. 如果未打开 → 正常退出应用
     *
     * 注意：evaluateJavascript 是异步的，但在主线程回调中可以安全地
     * 调用 super.onBackPressed() 或执行 JS 关闭面板
     */
    @Override
    public void onBackPressed() {
        WebView webView = getBridge().getWebView();
        if (webView == null) {
            super.onBackPressed();
            return;
        }

        // 通过 JS 检查设置面板状态
        // 检查 settingsOverlay 是否有 'open' class
        webView.evaluateJavascript(
            "(function() { " +
            "  var el = document.getElementById('settingsOverlay'); " +
            "  return el ? el.classList.contains('open') : false; " +
            "})()",
            value -> {
                boolean settingsOpen = Boolean.parseBoolean(value);
                Log.d(TAG, "返回键按下，设置面板状态: " + settingsOpen);

                if (settingsOpen) {
                    // 设置面板打开时，关闭它，不退出应用
                    webView.evaluateJavascript(
                        "document.getElementById('settingsOverlay').classList.remove('open');",
                        null);
                    Log.d(TAG, "已关闭设置面板");
                } else {
                    // 其他页面：正常退出应用
                    MainActivity.super.onBackPressed();
                }
            }
        );
    }
}
