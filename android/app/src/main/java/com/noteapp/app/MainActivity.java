package com.noteapp.app;

import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.webkit.ConsoleMessage;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.webkit.DownloadListener;
import android.util.Log;
import android.widget.Toast;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.BridgeActivity;
import com.noteapp.app.BaiduSpeechPlugin;

import java.io.OutputStream;

/**
 * MainActivity - Capacitor 入口 Activity
 *
 * 注册我们的自定义插件：BaiduSpeechPlugin
 *
 * ===== 返回键处理（修复版） =====
 * Capacitor 8 + AndroidX Activity 1.11 使用 OnBackPressedDispatcher 系统，
 * 旧的 onBackPressed() 重写方式已失效（不会被调用）。
 * 改用 OnBackPressedCallback 注册回调：
 * - 设置面板打开时，按返回键关闭设置面板（而非退出应用）
 * - 其他页面按返回键正常退出应用
 *
 * ===== 文件下载处理 =====
 * - 拦截 JS 中 <a download="xxx"> 触发的下载请求（data: URI）
 * - Android 10+ 使用 MediaStore.Downloads 保存到公共下载目录（修复：之前保存到
 *   应用专属目录 getExternalFilesDir，用户在文件管理器中看不到）
 * - Android 9 及以下使用 Environment.getExternalStoragePublicDirectory
 */
public class MainActivity extends BridgeActivity {

    private static final String TAG = "MainActivity";

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // 注册自定义插件
        registerPlugin(BaiduSpeechPlugin.class);
        super.onCreate(savedInstanceState);

        // 在 Activity 进入 STARTED 前设置 WebChromeClient。
        // BridgeWebChromeClient 内部会注册 Activity Result，必须在 onStart 之前完成，
        // 否则启动时会抛 “attempting to register while current state is STARTED”。
        setupAppWebChromeClient();

        // ===== 注册返回键回调（修复 Capacitor 8 下 onBackPressed 失效问题） =====
        // ENABLED 状态：始终拦截返回键，由我们的逻辑决定是关闭设置还是退出应用
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge().getWebView();
                if (webView == null) {
                    // WebView 未就绪，直接退出
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    return;
                }

                // 通过 JS 检查设置面板是否打开
                webView.evaluateJavascript(
                    "(function() { " +
                    "  var el = document.getElementById('settingsOverlay'); " +
                    "  return el ? el.classList.contains('open') : false; " +
                    "})()",
                    value -> {
                        boolean settingsOpen = Boolean.parseBoolean(value);
                        Log.d(TAG, "返回键按下，设置面板状态: " + settingsOpen);

                        if (settingsOpen) {
                            // 设置面板打开时：先保存配置，再关闭面板，不退出应用
                            webView.evaluateJavascript(
                                "if(window.saveAllSettingsInputs) window.saveAllSettingsInputs();" +
                                "document.getElementById('settingsOverlay').classList.remove('open');",
                                null);
                            Log.d(TAG, "已保存配置并关闭设置面板");
                        } else {
                            // 其他页面：临时禁用回调，让系统默认行为生效（退出应用）
                            setEnabled(false);
                            getOnBackPressedDispatcher().onBackPressed();
                        }
                    }
                );
            }
        });

        Log.d(TAG, "OnBackPressedCallback 已注册");
    }

    /**
     * 设置应用内 WebChromeClient：
     * 1. 保留 Capacitor 的文件选择器、权限请求等能力
     * 2. JS 的 alert/confirm 改为中文应用内弹窗，不再显示 https://localhost
     * 3. 同时把 WebView console 日志输出到 Logcat（标签：WebConsole）
     */
    private void setupAppWebChromeClient() {
        if (getBridge() == null) {
            Log.w(TAG, "Bridge 未就绪，跳过 WebChromeClient 设置");
            return;
        }

        WebView webView = getBridge().getWebView();
        if (webView == null) {
            Log.w(TAG, "WebView 未就绪，跳过 WebChromeClient 设置");
            return;
        }

        webView.setWebChromeClient(new BridgeWebChromeClient(getBridge()) {
            @Override
            public boolean onConsoleMessage(ConsoleMessage consoleMessage) {
                String message = consoleMessage.message();
                int lineNumber = consoleMessage.lineNumber();
                // 统一使用 Log.i 输出所有 WebView 控制台日志
                // 在 Logcat 中过滤标签 "WebConsole" 即可查看所有 JS 日志
                Log.i("WebConsole", "[LINE:" + lineNumber + "] " + message);
                return true; // 返回 true 表示已处理该消息
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                if (MainActivity.this.isFinishing()) {
                    result.cancel();
                    return true;
                }
                new AlertDialog.Builder(MainActivity.this)
                    .setTitle("记一笔")
                    .setMessage(message)
                    .setPositiveButton("确定", (dialog, which) -> {
                        dialog.dismiss();
                        result.confirm();
                    })
                    .setOnCancelListener(dialog -> {
                        dialog.dismiss();
                        result.cancel();
                    })
                    .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                if (MainActivity.this.isFinishing()) {
                    result.cancel();
                    return true;
                }
                new AlertDialog.Builder(MainActivity.this)
                    .setTitle("记一笔")
                    .setMessage(message)
                    .setPositiveButton("确定", (dialog, which) -> {
                        dialog.dismiss();
                        result.confirm();
                    })
                    .setNegativeButton("取消", (dialog, which) -> {
                        dialog.dismiss();
                        result.cancel();
                    })
                    .setOnCancelListener(dialog -> {
                        dialog.dismiss();
                        result.cancel();
                    })
                    .show();
                return true;
            }
        });
        Log.d(TAG, "WebChromeClient 已设置（应用内弹窗 + 日志标签: WebConsole）");
    }

    /**
     * onPostCreate: WebView 创建完成后设置 DownloadListener
     *
     * 原理：
     *   JS 端通过创建 <a download="filename"> 并 click() 触发下载时，
     *   Capacitor 的 WebView 会触发 onDownloadStart 回调。
     *   但 WebView 本身不会保存文件，需要我们用原生代码接管。
     *
     * 注意：
     *   - blob: URL 无法直接传给 DownloadManager（它只接受 http/https/file URI）
     *   - 所以 JS 端改为生成 data: URI（base64 编码），这里解析后保存
     *   - data: URI 格式: data:text/csv;charset=utf-8;base64,<base64数据>
     */
    @Override
    protected void onPostCreate(Bundle savedInstanceState) {
        super.onPostCreate(savedInstanceState);

        WebView webView = getBridge().getWebView();
        if (webView == null) {
            Log.w(TAG, "WebView 未就绪，跳过 DownloadListener 设置");
            return;
        }

        // 设置下载监听器，拦截所有 <a download> 触发的下载请求
        webView.setDownloadListener(new DownloadListener() {
            @Override
            public void onDownloadStart(String url, String userAgent, String contentDisposition,
                                        String mimetype, long contentLength) {
                Log.d(TAG, "下载请求: url=" + url + ", mime=" + mimetype + ", length=" + contentLength);

                try {
                    if (url.startsWith("data:")) {
                        // 处理 data: URI（base64 编码的文件内容）
                        saveDataUriToFile(url, mimetype);
                    } else if (url.startsWith("blob:")) {
                        // blob: URL 无法在原生端直接处理，提示用户
                        Log.w(TAG, "收到 blob: URL，无法直接保存，请改用 data: URI");
                        Toast.makeText(MainActivity.this, "导出失败：不支持的 URL 格式", Toast.LENGTH_SHORT).show();
                    } else {
                        // http/https URL，直接用 DownloadManager 下载
                        downloadFromUrl(url, mimetype, contentDisposition);
                    }
                } catch (Exception e) {
                    Log.e(TAG, "保存下载文件失败", e);
                    Toast.makeText(MainActivity.this, "导出失败：" + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            }
        });

        Log.d(TAG, "DownloadListener 已设置");
    }

    /**
     * 解析 data: URI 并保存到公共下载目录
     *
     * 修复说明：
     *   原实现在 Android 10+ 使用 getExternalFilesDir(DIRECTORY_DOWNLOADS)，
     *   这是应用专属存储（/Android/data/com.noteapp.app/files/Download/），
     *   用户在文件管理器的"下载"文件夹中看不到导出的文件。
     *
     *   现改为：
     *   - Android 10+ (API 29+)：使用 MediaStore.Downloads API 写入公共下载目录，
     *     文件会出现在文件管理器的"下载"文件夹中，无需任何权限。
     *   - Android 9 及以下：使用 Environment.getExternalStoragePublicDirectory，
     *     配合 WRITE_EXTERNAL_STORAGE 权限（已在 manifest 中声明 maxSdkVersion=28）。
     *
     * @param dataUri  data: URI 字符串
     * @param mimetype 文件 MIME 类型（从下载回调获取，可能为空，则从 URI 解析）
     */
    private void saveDataUriToFile(String dataUri, String mimetype) {
        try {
            // 解析 data URI
            // 格式: data:[<mediatype>][;base64],<data>
            int commaIndex = dataUri.indexOf(",");
            if (commaIndex < 0) {
                throw new IllegalArgumentException("无效的 data URI 格式");
            }

            String header = dataUri.substring(5, commaIndex); // 去掉 "data:" 前缀
            String dataPart = dataUri.substring(commaIndex + 1);

            // 判断是否 base64 编码
            boolean isBase64 = header.contains("base64");

            // 从 header 提取 MIME 类型
            if (mimetype == null || mimetype.isEmpty()) {
                int semicolon = header.indexOf(";");
                if (semicolon > 0) {
                    mimetype = header.substring(0, semicolon);
                } else if (!header.isEmpty()) {
                    mimetype = header;
                } else {
                    mimetype = "application/octet-stream";
                }
            }

            // 解码数据
            byte[] fileData;
            if (isBase64) {
                fileData = android.util.Base64.decode(dataPart, android.util.Base64.DEFAULT);
            } else {
                fileData = android.net.Uri.decode(dataPart).getBytes("UTF-8");
            }

            // 从 MIME 类型推断文件扩展名
            String extension = getExtensionFromMime(mimetype);
            // 生成文件名
            String timestamp = new java.text.SimpleDateFormat("yyyyMMdd_HHmmss",
                    java.util.Locale.getDefault()).format(new java.util.Date());
            String filename = "记账数据_" + timestamp + extension;

            // 保存到公共下载目录
            boolean saved = false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                // ===== Android 10+：使用 MediaStore.Downloads 写入公共下载目录 =====
                // 这是官方推荐的方式，文件会出现在文件管理器的"下载"文件夹中
                saved = saveViaMediaStore(filename, mimetype, fileData);
            }
            if (!saved) {
                // ===== Android 9 及以下：直接写入公共下载目录 =====
                saved = saveViaLegacyStorage(filename, fileData);
            }

            if (saved) {
                Log.d(TAG, "文件已保存: " + filename + " (" + fileData.length + " bytes)");
                Toast.makeText(this, "✅ 已保存到「下载」文件夹: " + filename, Toast.LENGTH_LONG).show();
            } else {
                Toast.makeText(this, "❌ 导出失败：无法写入下载目录", Toast.LENGTH_LONG).show();
            }

        } catch (Exception e) {
            Log.e(TAG, "保存 data URI 到文件失败", e);
            Toast.makeText(this, "导出失败: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    /**
     * Android 10+ 使用 MediaStore.Downloads 保存文件到公共下载目录
     * 这是官方推荐的 scoped storage 方式，无需任何权限
     *
     * @param filename 文件名
     * @param mimetype MIME 类型
     * @param fileData 文件数据
     * @return 是否保存成功
     */
    private boolean saveViaMediaStore(String filename, String mimetype, byte[] fileData) {
        try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
            values.put(MediaStore.Downloads.MIME_TYPE, mimetype);
            // 指定保存到公共 Download 目录
            values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);

            Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (uri == null) {
                Log.e(TAG, "MediaStore.insert 返回 null");
                return false;
            }

            OutputStream os = getContentResolver().openOutputStream(uri);
            if (os == null) {
                Log.e(TAG, "无法打开输出流");
                return false;
            }
            os.write(fileData);
            os.close();

            Log.d(TAG, "通过 MediaStore 保存成功: " + uri.toString());
            return true;
        } catch (Exception e) {
            Log.e(TAG, "MediaStore 保存失败", e);
            return false;
        }
    }

    /**
     * Android 9 及以下使用传统方式保存到公共下载目录
     * 需要 WRITE_EXTERNAL_STORAGE 权限（已在 manifest 中声明 maxSdkVersion=28）
     *
     * @param filename 文件名
     * @param fileData 文件数据
     * @return 是否保存成功
     */
    private boolean saveViaLegacyStorage(String filename, byte[] fileData) {
        try {
            java.io.File downloadDir = Environment.getExternalStoragePublicDirectory(
                    Environment.DIRECTORY_DOWNLOADS);
            if (downloadDir == null) {
                downloadDir = getFilesDir();
            }
            if (!downloadDir.exists()) {
                downloadDir.mkdirs();
            }

            java.io.File outputFile = new java.io.File(downloadDir, filename);
            java.io.FileOutputStream fos = new java.io.FileOutputStream(outputFile);
            fos.write(fileData);
            fos.close();

            // 通知媒体扫描器，让文件在文件管理器中立即可见
            android.content.Intent scanIntent = new android.content.Intent(
                    android.content.Intent.ACTION_MEDIA_SCANNER_SCAN_FILE);
            scanIntent.setData(Uri.fromFile(outputFile));
            sendBroadcast(scanIntent);

            Log.d(TAG, "通过传统存储保存成功: " + outputFile.getAbsolutePath());
            return true;
        } catch (Exception e) {
            Log.e(TAG, "传统存储保存失败", e);
            return false;
        }
    }

    /**
     * 从 http/https URL 下载文件（使用系统 DownloadManager）
     */
    private void downloadFromUrl(String url, String mimetype, String contentDisposition) {
        try {
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.setMimeType(mimetype);

            // 从 contentDisposition 提取文件名，或使用默认名
            String filename = "记账数据_下载";
            if (contentDisposition != null && !contentDisposition.isEmpty()) {
                // 解析 filename="xxx" 格式
                int idx = contentDisposition.indexOf("filename=");
                if (idx >= 0) {
                    filename = contentDisposition.substring(idx + 9).replace("\"", "");
                }
            }

            request.setTitle(filename);
            request.setDescription("记一笔数据导出");
            request.allowScanningByMediaScanner();
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);

            DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            dm.enqueue(request);

            Toast.makeText(this, "正在下载: " + filename, Toast.LENGTH_SHORT).show();
        } catch (Exception e) {
            Log.e(TAG, "DownloadManager 下载失败", e);
            Toast.makeText(this, "下载失败: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    /**
     * 根据 MIME 类型获取文件扩展名
     */
    private String getExtensionFromMime(String mime) {
        if (mime == null) return ".dat";
        switch (mime) {
            case "application/json":
            case "application/json;charset=utf-8":
                return ".json";
            case "text/csv":
            case "text/csv;charset=utf-8":
                return ".csv";
            case "text/plain":
                return ".txt";
            default:
                return ".dat";
        }
    }
}
