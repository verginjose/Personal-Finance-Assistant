plugins {
    id("com.android.application") version "8.13.2"
}
android {
    namespace = "cloud.verginjose.varavu"
    compileSdk = 36
    defaultConfig {
        applicationId = "cloud.verginjose.varavu"
        minSdk = 23
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
    }
}
dependencies {
    implementation("com.google.androidbrowserhelper:androidbrowserhelper:2.8.0")
}
