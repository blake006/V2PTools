plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.v2ptools.android"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.v2ptools.android"
        minSdk = 26
        targetSdk = 34
        versionCode = 23
        versionName = "1.3.3"
    }

    // 固定签名：CI 每次重建的 debug keystore 都不同，会导致「包冲突、无法覆盖安装」。
    // 密钥由 CI 从 GitHub Secrets 解码到 android/keystore/v2ptools.p12。
    val stableKeystore = rootProject.file("keystore/v2ptools.p12")
    signingConfigs {
        if (stableKeystore.exists()) {
            create("stable") {
                storeFile = stableKeystore
                storeType = "PKCS12"
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: ""
                keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: "v2ptools"
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
                    ?: System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: ""
            }
        }
    }

    buildTypes {
        debug {
            if (stableKeystore.exists()) signingConfig = signingConfigs.getByName("stable")
        }
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            if (stableKeystore.exists()) signingConfig = signingConfigs.getByName("stable")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        buildConfig = true
    }

    // mihomo 内核以 libmihomo.so 命名放在 jniLibs，打包后仍保留可执行权限位
    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.webkit:webkit:1.11.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")

    // 内核控制接口的 WebSocket 客户端（/logs /traffic /connections）。
    // 页面源是 https，前端直连 ws://127.0.0.1:9090 会被混合内容策略拦，
    // 只能原生代连；OkHttp 的 WS 实现比手写帧解析可靠得多。
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    // 扫码导入：CaptureActivity + zxing core（纯离线解码，不依赖 Google 服务）
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")

    // 可选：libcore.aar（旧方案，保留兼容）
    val libcoreAar = file("libs/libcore.aar")
    if (libcoreAar.exists()) {
        implementation(files(libcoreAar))
    }

    // 可选：mihomo.aar（gomobile bind 产物，CI 编译）。存在才参与编译，
    // 不存在时 VPN 相关代码走反射降级，APK 仍能构建、只是 VPN 不可用
    val mihomoAar = file("libs/mihomo.aar")
    if (mihomoAar.exists()) {
        implementation(files(mihomoAar))
    }
}

