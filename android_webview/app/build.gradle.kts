plugins {
    id("com.android.application")
}

android {
    namespace = "cn.mypangduner.web"
    compileSdk = 35

    defaultConfig {
        applicationId = "cn.mypangduner.web"
        minSdk = 24
        targetSdk = 35
        versionCode = 20261204
        versionName = "2.0.0"
    }

    flavorDimensions += "role"
    productFlavors {
        create("elder") {
            dimension = "role"
            applicationIdSuffix = ".elder"
            versionNameSuffix = "-elder"
            manifestPlaceholders["appLabel"] = "胖墩儿·老人端（新版）"
            buildConfigField("String", "START_PATH", "\"/\"")
        }
        create("caregiver") {
            dimension = "role"
            applicationIdSuffix = ".caregiver"
            versionNameSuffix = "-caregiver"
            manifestPlaceholders["appLabel"] = "胖墩儿·亲属端（新版）"
            buildConfigField("String", "START_PATH", "\"/dashboard.html\"")
        }
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        buildConfig = true
    }
}
