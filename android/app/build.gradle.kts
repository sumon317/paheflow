import java.util.Properties
import java.io.FileInputStream

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.animepahe.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.animepahe.app"
        minSdk = 24
        targetSdk = 35
        versionCode = 19
        versionName = "2.0.7"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        ndk {
            abiFilters.addAll(listOf("x86_64", "arm64-v8a", "armeabi-v7a"))
        }
    }

    ndkVersion = "26.3.11579264"

    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
        resources {
            excludes += listOf(
                "META-INF/*.version",
                "META-INF/version-control-info.textproto"
            )
        }
    }

    val keystorePropertiesFile = file("keystore.properties")
    val keystoreProperties = Properties()
    if (keystorePropertiesFile.exists()) {
        FileInputStream(keystorePropertiesFile).use { stream ->
            keystoreProperties.load(stream)
        }
    } else {
        logger.warn("android/app/keystore.properties not found. Release builds require keystore.properties; debug builds will use the default debug keystore.")
    }

    signingConfigs {
        if (keystorePropertiesFile.exists()) {
            create("release") {
                fun signingProp(name: String): String =
                    checkNotNull(keystoreProperties.getProperty(name)) {
                        "android/app/keystore.properties is missing '$name'. Signing credentials must come " +
                            "from keystore.properties — hardcoded fallback passwords are not allowed."
                    }

                storeFile = file(signingProp("storeFile"))
                storePassword = signingProp("storePassword")
                keyAlias = signingProp("keyAlias")
                keyPassword = signingProp("keyPassword")
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
                enableV4Signing = true
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            signingConfig = signingConfigs.findByName("release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            isDebuggable = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    sourceSets {
        getByName("main") {
            jniLibs.srcDirs("src/main/jniLibs")
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
}

gradle.taskGraph.whenReady {
    val needsReleaseSigning = allTasks.any { task ->
        task.project == project &&
            task.name.contains("Release") &&
            (task.name.startsWith("assemble") ||
                task.name.startsWith("bundle") ||
                task.name.startsWith("package") ||
                task.name.startsWith("sign"))
    }
    if (needsReleaseSigning && !file("keystore.properties").exists()) {
        throw GradleException(
            "android/app/keystore.properties not found. Release builds require signing credentials in keystore.properties."
        )
    }
}
