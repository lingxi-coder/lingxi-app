import com.android.build.api.artifact.SingleArtifact
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.io.File
import java.net.URI
import java.util.Properties
import org.gradle.api.attributes.Category
import org.gradle.api.attributes.Usage
import org.gradle.api.tasks.PathSensitivity
import groovy.json.JsonSlurper
import com.google.firebase.crashlytics.buildtools.gradle.CrashlyticsExtension

val voiceManifest = rootProject.file("../../../resources/voice/models.json")
val voiceRuntime = JsonSlurper().parse(voiceManifest) as Map<*, *>
val sherpaRuntimeVersion = (voiceRuntime["runtime"] as Map<*, *>)["version"] as String
val mobileLinuxContractText = providers.fileContents(
    rootProject.layout.projectDirectory.file("../../../docs/mobile-linux/mobile-linux-native-pins.json")
).asText
val mobileLinuxContract = JsonSlurper().parseText(mobileLinuxContractText.get()) as Map<*, *>
val mobileLinuxSdkVersion = mobileLinuxContract["sdk_version"] as String
val productConfigText = providers.fileContents(
    rootProject.layout.projectDirectory.file("../../../config/product-config.json")
).asText
val productConfig = JsonSlurper().parseText(productConfigText.get()) as Map<*, *>
val fusionAvailable = providers.fileContents(
    rootProject.layout.projectDirectory.file("../../../config/fusion-enabled.json")
).asText.get().trim().toBooleanStrict()
val localAppMarketApiRoot = productConfig["localAppMarketApiRoot"] as String
val botMarketApiRoot = productConfig["botMarketApiRoot"] as String
val teamsApiOrigin = providers.gradleProperty("lingxiTeamsApiOrigin").getOrElse("https://lingxios.net").trimEnd('/')
URI(teamsApiOrigin).also { origin ->
    require(origin.scheme == "https" && origin.host != null && origin.rawUserInfo == null &&
        origin.rawQuery == null && origin.rawFragment == null && origin.rawPath.isNullOrEmpty()) { "Invalid Teams API origin" }
}
val stageWebOrigin = "https://lx-release-qa-47a8573.web.app"
val stageTeams = teamsApiOrigin == "https://lxi-data-https-stg-261119-e3d7.web.app" || teamsApiOrigin == stageWebOrigin
val datasetBrowserOrigin = providers.gradleProperty("lingxiDatasetBrowserOrigin").getOrElse(
    if (stageTeams) stageWebOrigin else ""
).trimEnd('/')
require(!stageTeams || datasetBrowserOrigin == stageWebOrigin) { "Stage Teams requires its own Dataset web origin" }
require(stageTeams || datasetBrowserOrigin != stageWebOrigin) { "A Stage Dataset origin requires the matching Teams project" }
URI(botMarketApiRoot).also { root ->
    require(root.scheme == "https" && root.host != null && root.rawUserInfo == null && root.rawQuery == null && root.rawFragment == null && root.rawPath == "/api/v3/") { "Invalid botMarketApiRoot" }
}

plugins {
    alias(libs.plugins.google.services)
    alias(libs.plugins.android.application)
    alias(libs.plugins.firebase.crashlytics)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

// Real-device acceptance gets its own app/data directory and Firebase identity.
val inboxQa = providers.gradleProperty("lingxiInboxQa").map(String::toBooleanStrict).getOrElse(false)
val datasetQa = providers.gradleProperty("lingxiDatasetQa").map(String::toBooleanStrict).getOrElse(false)
val datasetQaRelease = providers.gradleProperty("lingxiDatasetQaRelease").map(String::toBooleanStrict).getOrElse(false)
val datasetQaProject = "lxi-data-https-stg-261119-e3d7"
require(!datasetQa || (!inboxQa && teamsApiOrigin != "https://lingxios.net")) {
    "Dataset QA requires a dedicated Teams origin and app identity"
}
if (datasetQaRelease) {
    require(datasetQa && (teamsApiOrigin == "https://$datasetQaProject.web.app"
        || Regex("^https://lx-release-qa-[a-f0-9]{7,12}\\.web\\.app$").matches(teamsApiOrigin))) {
        "Dataset QA Release requires the product Stage HTTPS origin"
    }
    val config = JsonSlurper().parse(file("src/playRelease/google-services.json")) as Map<*, *>
    val project = config["project_info"] as? Map<*, *>
    require(project?.get("project_id") == datasetQaProject) {
        "Dataset QA Release requires its own Stage Firebase configuration"
    }
}
require(!(inboxQa || datasetQa && !datasetQaRelease) || gradle.startParameter.taskNames.none { it.contains("release", ignoreCase = true) }) {
    "Debug QA identities cannot build a release"
}
androidComponents {
    beforeVariants(selector().withBuildType("release")) {
        if (inboxQa || datasetQa && !datasetQaRelease) it.enable = false
    }
    beforeVariants(selector().withBuildType("debug")) {
        if (datasetQaRelease) it.enable = false
    }
    beforeVariants(selector().withFlavor("distribution" to "direct")) {
        if (datasetQa) it.enable = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

// Local release credentials stay in the ignored .signing directory. CI may
// supply this file separately. Production packaging requires an upload key.
val localReleaseSigningFile = rootProject.file(".signing/release-signing.properties")
val localReleaseSigning = localReleaseSigningFile.takeIf { it.isFile }?.let { file ->
    Properties().apply { file.inputStream().use { load(it) } }
}

// Release verification may build one architecture explicitly; never package a
// stale second JNI library while waiting for its current SDK build.
val targetAbis = providers.gradleProperty("lingxiTargetAbis").orNull
    ?.split(',')?.map { it.trim() } ?: listOf("arm64-v8a", "x86_64")
require(targetAbis.isNotEmpty() && targetAbis.all { it in setOf("arm64-v8a", "x86_64") }) {
    "lingxiTargetAbis must contain arm64-v8a, x86_64, or both"
}
// Keep the CI default of release Rust for Android Debug as well. A development
// profile is never enough by itself to opt a Release APK into local QA.
val directQaDevJni = providers.gradleProperty("lingxiDirectQaDevJni").map(String::toBooleanStrict).getOrElse(false)
val ffiProfile = System.getenv("LINGXI_FFI_PROFILE")?.takeIf { it.isNotEmpty() } ?: "release"
require(ffiProfile in setOf("release", "debug")) { "LINGXI_FFI_PROFILE must be release or debug" }
fun jniProfile(distribution: String) = if (directQaDevJni && distribution == "direct") "debug" else ffiProfile
fun jniRoot(distribution: String) = file("build/jni/$distribution/${jniProfile(distribution)}")
val mobileLinuxRootfsEvidenceDir = providers.gradleProperty("lingxiRootfsEvidenceDir")
    .map { rootProject.file(it) }
    .orElse(layout.buildDirectory.dir("mobileLinuxRootfs").map { it.asFile })
val mobileLinuxSdkRoot = providers.exec {
    commandLine("python3", rootProject.file("../../../scripts/lib/mobile_linux_source.py").absolutePath, "--root")
}.standardOutput.asText.map { sdkPath -> File(sdkPath.trim()) }

val releaseVersionCode = providers.gradleProperty("lingxiVersionCode").map(String::toInt).orNull
val releaseVersionName = providers.gradleProperty("lingxiVersionName").orNull
android {
    namespace = "com.lingxi.code"
    compileSdk = libs.versions.compileSdk.get().toInt()

    defaultConfig {
        applicationId = "com.lingxi.code"
        minSdk = libs.versions.minSdk.get().toInt()
        // Explicit targetSdk (documented intent; AGP's unset-default is ambiguous
        // across versions). Required so the Android 13/14 foreground-service-type,
        // exact-alarm, and runtime-notification semantics the cron subsystem relies
        // on are actually enforced (and so the build is Play-uploadable).
        targetSdk = 36
        versionCode = releaseVersionCode ?: 1
        versionName = releaseVersionName ?: "0.1.0"
        buildConfigField("String", "MOBILE_LINUX_ABIS", groovy.json.JsonOutput.toJson(targetAbis.joinToString(",")))
        buildConfigField("String", "MOBILE_LINUX_SDK_VERSION", "\"$mobileLinuxSdkVersion\"")
        buildConfigField("boolean", "FUSION_AVAILABLE", fusionAvailable.toString())
        buildConfigField("String", "LOCAL_APP_MARKET_API_ROOT", groovy.json.JsonOutput.toJson(localAppMarketApiRoot))
        buildConfigField("String", "TEAMS_API_ORIGIN", groovy.json.JsonOutput.toJson(teamsApiOrigin))
        manifestPlaceholders["teamsInviteHost"] = URI(teamsApiOrigin).host
        buildConfigField("String", "LINGXI_DATASET_BROWSER_ORIGIN",
            groovy.json.JsonOutput.toJson(datasetBrowserOrigin))
        buildConfigField("String", "BOT_MARKET_API_ROOT", groovy.json.JsonOutput.toJson(botMarketApiRoot))

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        providers.gradleProperty("lingxiTestApplicationId").orNull?.let { testApplicationId = it }
        ndk {
            // MobileLinux/PTY/legacy shell artifacts are release-gated for
            // exactly these two architectures.
            abiFilters += targetAbis
        }
        vectorDrawables {
            useSupportLibrary = true
        }
    }

    flavorDimensions += "distribution"
    productFlavors {
        create("play") {
            dimension = "distribution"
            if (inboxQa) applicationId = "com.lingxi.code.inboxqa"
            if (datasetQa) applicationId = if (datasetQaRelease) "com.lingxi.code.datasetqa.release" else "com.lingxi.code.datasetqa"
            // "play" is the Store distribution described by the MobileLinux
            // plan. High-risk offloads are absent at compile time.
            buildConfigField("String", "DISTRIBUTION_CHANNEL", "\"store\"")
            buildConfigField("boolean", "MOBILE_LINUX_FULL", "false")
            buildConfigField("boolean", "HIGH_RISK_NATIVE_OFFLOADS", "false")
            configure<CrashlyticsExtension> {
                unstrippedNativeLibsDir = file("build/nativeSymbols/play/${jniProfile("play")}")
            }
        }
        create("direct") {
            dimension = "distribution"
            applicationIdSuffix = ".direct"
            // "direct" is the Full distribution. Runtime permission gates
            // still apply; this flag only describes compiled capabilities.
            buildConfigField("String", "DISTRIBUTION_CHANNEL", "\"full\"")
            buildConfigField("boolean", "MOBILE_LINUX_FULL", "true")
            buildConfigField("boolean", "HIGH_RISK_NATIVE_OFFLOADS", "true")
            configure<CrashlyticsExtension> {
                unstrippedNativeLibsDir = file("build/nativeSymbols/direct/${jniProfile("direct")}")
            }
        }
    }

    signingConfigs {
        localReleaseSigning?.let { credentials ->
            create("localRelease") {
                storeFile = localReleaseSigningFile.parentFile.resolve(credentials.getProperty("storeFile"))
                storePassword = credentials.getProperty("storePassword")
                keyAlias = credentials.getProperty("keyAlias")
                keyPassword = credentials.getProperty("keyPassword")
                storeType = "PKCS12"
            }
        }
        getByName("debug") {
            storeFile = rootProject.file(".signing/lingxi-5e4b2-debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }

    buildTypes {
        debug {
            buildConfigField("boolean", "INTERNAL_FEATURES", "true")
            manifestPlaceholders["localAppServiceEnabled"] = true
            isMinifyEnabled = false
            if (!datasetQa) applicationIdSuffix = ".debug"
            manifestPlaceholders["crashlyticsCollectionEnabled"] = false
        }
        release {
            // Both Play and Direct are public. Only the isolated QA package retains internal features.
            buildConfigField("boolean", "INTERNAL_FEATURES", datasetQaRelease.toString())
            manifestPlaceholders["localAppServiceEnabled"] = datasetQaRelease
            if (datasetQaRelease) signingConfig = signingConfigs.getByName("debug")
            else if (localReleaseSigning != null) signingConfig = signingConfigs.getByName("localRelease")
            manifestPlaceholders["crashlyticsCollectionEnabled"] = !datasetQaRelease
            configure<CrashlyticsExtension> {
                nativeSymbolUploadEnabled = !datasetQaRelease
            }
            // Enable only after the minified release variant passes the
            // UniFFI/JNI device smoke documented in the optimizer checklist.
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    androidResources {
        // Rootfs archives are already compressed and must remain byte-for-byte
        // identical to the SHA-256 recorded in rootfs-manifest.json.
        noCompress += listOf("gz", "zst")
    }

    packaging {
        // Compress DEX in standalone APKs without changing bytecode or AAB delivery.
        dex {
            useLegacyPackaging = true
        }
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
        // Android PRoot helpers ship as lib*.so under
        // jniLibs/<abi> and MUST be EXTRACTED to nativeLibraryDir so they exist
        // as real, executable files on disk — Android 10+ W^X only permits
        // `execve` of files there. Uncompressed-in-APK (the AGP default since
        // 4.2) leaves them mmap'd inside the APK with no on-disk path to exec,
        // so force legacy (extracting) packaging. The Play "uncompressed native
        // libs" size note is the accepted cost (see plan Risks).
        jniLibs {
            useLegacyPackaging = true
        }
    }

    sourceSets {
        if (!datasetQaRelease) getByName("release").manifest.srcFile("src/publicRelease/AndroidManifest.xml")
        if (inboxQa) getByName("play").res.srcDir("src/inboxQa/res")
        getByName("test").resources.srcDir(rootProject.file("../../../resources/voice"))
        // Shared mobile/Desktop vectors (mobile-team-bot-vectors.json,
        // agent-avatar-identities.json): the unit suites load them from the
        // class loader so Android and iOS pass the very same table.
        getByName("test").resources.srcDir(rootProject.file("../../../packages/bridge-client/fixtures"))
        getByName("androidTest").assets.srcDir("build/generated/localAppTestAssets")
        getByName("main").assets.srcDir(rootProject.file("../../../resources/extensions"))
        getByName("main").assets.srcDir(rootProject.file("../../../resources/connect"))
        getByName("test").resources.srcDir(rootProject.file("../../../resources/connect"))
        getByName("test").resources.srcDir(rootProject.file("../../../resources/extensions"))
        getByName("main").res.srcDir(rootProject.file("../../../resources/extension-artwork"))
        getByName("main").assets.srcDir(rootProject.file("../../../resources/mermaid"))
        getByName("main").assets.srcDir(rootProject.file("../../../resources/team-visualization/assets"))
        // Native libraries are built independently so the Play artifact never
        // links the Direct-only android_use implementation.
        getByName("main").jniLibs.setSrcDirs(emptyList<String>())
        // Replace the implicit src/<flavor>/jniLibs path too. Old checkouts
        // can retain unversioned libraries there after a profile change.
        getByName("play").jniLibs.setSrcDirs(listOf(jniRoot("play")))
        getByName("direct").jniLibs.setSrcDirs(listOf(jniRoot("direct")))
        // Source-built rootfs archives and corresponding-source notices are
        // staged under build/ (gitignored), never copied from reference
        // binaries into the repository.
        getByName("play").assets.srcDir("build/generated/mobileLinux/play/assets")
        getByName("direct").assets.srcDir("build/generated/mobileLinux/direct/assets")
    }

    testOptions {
        // JVM unit tests only touch pure-Kotlin code (Color value-class, mock
        // data); returning defaults for any stray android.jar stub keeps them
        // off an emulator. Instrumented (androidTest) UI tests need a device.
        unitTests.isReturnDefaultValues = true
    }
}


// Validate the actual release variant, including indirect task invocations.
// A Play upload key cannot establish the identity delivered by Play App Signing.
androidComponents.onVariants(androidComponents.selector().withBuildType("release")) { variant ->
    val suffix = variant.name.replaceFirstChar(Char::uppercaseChar)
    if (datasetQaRelease) {
        tasks.matching { it.name in setOf("bundle$suffix", "package${suffix}Bundle", "sign${suffix}Bundle") }
            .configureEach { doFirst { error("Dataset QA is APK-only") } }
    } else {
        val play = variant.name == "playRelease"
        val expectedId = if (play) "com.lingxi.code" else "com.lingxi.code.direct"
        val actualId = variant.applicationId
        val verifier = rootProject.file("../../../scripts/mobile-linux/verify_android_store.py")
        val certPath = providers.gradleProperty("lingxiPlaySigningCertificate").orNull?.let { rootProject.file(it) }
        val previousCode = providers.gradleProperty("lingxiPreviousVersionCode").map(String::toInt).orNull
        val signingProperties = localReleaseSigningFile
        val productionOrigin = teamsApiOrigin == "https://lingxios.net" && datasetBrowserOrigin.isEmpty()
        val code = releaseVersionCode
        val version = releaseVersionName
        val verifyIdentity = tasks.register<Exec>("verify${suffix}Identity") {
            group = "verification"
            doFirst {
                require(actualId.get() == expectedId && productionOrigin) { "Release requires production identity and origins" }
                require(code != null && previousCode != null && previousCode >= 0 &&
                    code in 1..2100000000 && code > previousCode &&
                    !version.isNullOrBlank()) {
                    "Set lingxiVersionName, lingxiVersionCode and lingxiPreviousVersionCode for this release"
                }
                require(signingProperties.isFile) { "Missing production signing configuration" }
                val credentials = Properties().apply { signingProperties.inputStream().use { load(it) } }
                val alias = credentials.getProperty("keyAlias")
                val store = signingProperties.parentFile.resolve(credentials.getProperty("storeFile"))
                require(store.isFile && !alias.equals("androiddebugkey", true)) { "Missing or debug signing key" }
                val keys = KeyStore.getInstance("PKCS12")
                store.inputStream().use { keys.load(it, credentials.getProperty("storePassword").toCharArray()) }
                require(keys.isKeyEntry(alias)) { "Missing release key alias" }
                val upload = keys.getCertificate(alias) as X509Certificate
                val delivery = if (play) {
                    requireNotNull(certPath) { "Set lingxiPlaySigningCertificate to the Play App Signing certificate" }
                    certPath.inputStream().use { CertificateFactory.getInstance("X.509").generateCertificate(it) as X509Certificate }
                } else upload
                for (cert in listOf(upload, delivery)) {
                    cert.checkValidity()
                    require(!cert.subjectX500Principal.name.contains("Android Debug", ignoreCase = true)) {
                        "Debug signing certificate cannot be used in production"
                    }
                }
                fun digest(algorithm: String) = MessageDigest.getInstance(algorithm)
                    .digest(delivery.encoded).joinToString("") { "%02x".format(it) }
                commandLine("python3", verifier, expectedId, "--certificate-hashes", digest("SHA-1"), digest("SHA-256"))
            }
        }
        val merged = variant.artifacts.get(SingleArtifact.MERGED_MANIFEST)
        val verifyManifest = tasks.register<Exec>("verify${suffix}Manifest") {
            group = "verification"
            inputs.file(merged)
            commandLine("python3", verifier, expectedId, "--manifest", merged.get().asFile)
        }
        tasks.matching { it.name == "pre${suffix}Build" }.configureEach { dependsOn(verifyIdentity) }
        tasks.matching { it.name in setOf("package$suffix", "package${suffix}Bundle", "sign${suffix}Bundle",
            "assemble$suffix", "bundle$suffix") }.configureEach { dependsOn(verifyIdentity, verifyManifest) }
    }
}

listOf("play", "direct").forEach { distribution ->
    val capitalized = distribution.replaceFirstChar(Char::uppercaseChar)
    val stageAssets = tasks.register<Exec>("stage${capitalized}MobileLinuxAssets") {
        group = "build"
        description = "Stage verified target-ABI Mobile Linux rootfs and native provenance assets ($distribution)."

        val nativeRoot = layout.buildDirectory.dir("mobileLinuxNative/$distribution/native-support")
        val sdkSource = layout.buildDirectory.file("mobileLinuxNative/$distribution/sdk-source.json")
        val assetsRoot = layout.buildDirectory.dir("generated/mobileLinux/$distribution/assets/mobile-linux")

        inputs.property("targetAbis", targetAbis)
        inputs.dir(mobileLinuxRootfsEvidenceDir)
            .withPropertyName("rootfsReleaseEvidence")
            .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
            .optional()
        inputs.dir(nativeRoot)
            .withPropertyName("nativeSupportArtifacts")
            .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
        inputs.file(sdkSource)
            .withPropertyName("nativeSdkSource")
            .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
        inputs.files(
            rootProject.files(
                rootProject.file("../../../Cargo.toml"),
                rootProject.file("../../../Cargo.lock"),
                rootProject.file("../../../scripts/lib/mobile_linux_source.py"),
                rootProject.file("../../../scripts/lib/verify_sdk_rootfs.py"),
                rootProject.file("../../../scripts/lib/runtime_source.py"),
                rootProject.file("../../../scripts/lib/mobile-linux-packages.json"),
                rootProject.file("scripts/stage-mobile-linux-assets.sh"),
                rootProject.file("scripts/stage-mobile-linux-assets.py"),
                rootProject.file("scripts/verify-mobile-linux-native.sh"),
                rootProject.file("scripts/mobile-linux-native.py"),
            )
        ).withPropertyName("assetStagingScriptsAndCargoPins")
            .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
        inputs.files(mobileLinuxSdkRoot.map { sdk: File ->
            listOf(
                sdk.resolve("docs/toolchains/runtime-pins.json"),
                sdk.resolve("docs/mobile-linux/releases"),
                sdk.resolve("scripts/rootfs/verify-evidence.py"),
                sdk.resolve("scripts/rootfs/rootfs_tool.py"),
                sdk.resolve("scripts/rootfs/guest_user.py"),
                sdk.resolve("scripts/rootfs/source_contract.py"),
            )
        }).withPropertyName("lockedSdkRootfsProducerInputs")
            .withPathSensitivity(org.gradle.api.tasks.PathSensitivity.RELATIVE)
        outputs.dir(assetsRoot)
            .withPropertyName("stagedMobileLinuxAssets")

        dependsOn("verify${capitalized}MobileLinuxNative")
        commandLine(
            rootProject.file("scripts/stage-mobile-linux-assets.sh").absolutePath,
            "--verified-by-gradle",
            "--variant", distribution,
            "--input", mobileLinuxRootfsEvidenceDir.get().absolutePath,
            "--apk-dir", layout.buildDirectory.get().asFile.absolutePath,
            "--abis", targetAbis.joinToString(","),
        )
    }

    tasks.register<Exec>("verify${capitalized}MobileLinuxNative") {
        group = "verification"
        description = "Verify MobileLinux ELF artifacts for the selected ABIs ($distribution)."
        commandLine(
            rootProject.file("scripts/verify-mobile-linux-native.sh").absolutePath,
            "--variant",
            distribution,
            "--jni-root", jniRoot(distribution),
            "--abis",
            targetAbis.joinToString(","),
        )
    }
    listOf("debug", "release").forEach { buildType ->
        val variantName = capitalized + buildType.replaceFirstChar(Char::uppercaseChar)
        val assetConsumers = setOf(
            "merge${variantName}Assets",
            "generate${variantName}LintModel",
            "generate${variantName}LintVitalReportModel",
            "lintAnalyze${variantName}",
            "lintVitalAnalyze${variantName}",
        )
        tasks.matching { it.name in assetConsumers }.configureEach {
            dependsOn(stageAssets)
        }
        val verifyApk = tasks.register<Exec>("verify${variantName}MobileLinuxApk") {
            group = "verification"
            description = "Check the final APK's native bytes and extraction packaging ($variantName)."
            commandLine(
                "python3", rootProject.file("scripts/verify-mobile-linux-apk.py").absolutePath,
                "--apk-dir", layout.buildDirectory.dir("outputs/apk/$distribution/$buildType").get().asFile,
                "--source", layout.buildDirectory.dir("mobileLinuxNative/$distribution/native-support").get().asFile,
                "--jni-root", jniRoot(distribution),
                "--assets-source", layout.buildDirectory.dir("generated/mobileLinux/$distribution/assets/mobile-linux").get().asFile,
                "--abis", targetAbis.joinToString(","),
            )
        }
        val verifyJni = tasks.register<Exec>("verify${variantName}JniProvenance") {
            group = "verification"
            description = "Verify the JNI Cargo profile, Runtime revision and library digests ($variantName)."
            dependsOn("verify${capitalized}MobileLinuxNative")
            commandLine(
                "python3", rootProject.file("scripts/jni-provenance.py").absolutePath, "verify",
                "--variant", distribution, "--profile", jniProfile(distribution),
                "--build-type", buildType, "--jni-root", jniRoot(distribution),
                "--abis", targetAbis.joinToString(","),
            )
            if (directQaDevJni && distribution == "direct") args("--direct-qa")
        }
        // Gate both APK and bundle inputs, without forcing Kotlin-only unit
        // tests to provision a release JNI library.
        tasks.matching {
            it.name == "merge${variantName}JniLibFolders" || it.name == "merge${variantName}NativeLibs" ||
                it.name == "package$variantName" || it.name == "bundle$variantName"
        }.configureEach {
            dependsOn(verifyJni)
        }
        tasks.matching { it.name == "assemble$variantName" }.configureEach {
            finalizedBy(verifyApk)
        }
    }
}

// DEX shrinking is intentionally disabled for native bindings. Resolve the
// original Android AAR only as an input, never as an app runtime dependency.
val materialIconArchive = configurations.create("materialIconArchive") {
    isCanBeConsumed = false
    isTransitive = false
    attributes {
        attribute(Usage.USAGE_ATTRIBUTE, objects.named(Usage::class.java, Usage.JAVA_RUNTIME))
        attribute(Category.CATEGORY_ATTRIBUTE, objects.named(Category::class.java, Category.LIBRARY))
    }
}
val selectedIconJar = layout.buildDirectory.file("generated/material-icons/selected-icons.jar")
val selectMaterialIcons = tasks.register<Exec>("selectMaterialIcons") {
    val script = rootProject.file("scripts/select-material-icons.py")
    val archive = materialIconArchive.incoming.files
    val sources = fileTree("src") { include("**/*.kt") }
    inputs.file(script).withPathSensitivity(PathSensitivity.NONE)
    inputs.files(archive).withPathSensitivity(PathSensitivity.NONE)
    inputs.files(sources).withPathSensitivity(PathSensitivity.RELATIVE)
    outputs.file(selectedIconJar)
    outputs.cacheIf { true }
    commandLine("python3", script.absolutePath, file("src").absolutePath, selectedIconJar.get().asFile.absolutePath)
    argumentProviders.add(org.gradle.process.CommandLineArgumentProvider { listOf(archive.singleFile.absolutePath) })
}

dependencies {
    implementation("io.livekit:livekit-android:2.32.0")
    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.auth)
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation(libs.firebase.firestore)
    implementation(libs.firebase.messaging)
    implementation(libs.firebase.installations)
    // Includes JVM/ANR reporting and the native signal handler for Rust/JNI.
    implementation(libs.firebase.crashlytics.ndk)
    implementation(libs.androidx.credentials)
    implementation(libs.androidx.credentials.play.services.auth)
    implementation(libs.googleid)
    implementation(libs.kotlinx.coroutines.play.services)
    // Installer + native helpers only: libandroid_aar.so already owns Rust FFI.
    implementation("io.github.lingxi-coder:mobile-linux-installer:$mobileLinuxSdkVersion")
    implementation("io.github.lingxi-coder:mobile-linux-native-support:$mobileLinuxSdkVersion")
    val composeBom = platform(libs.androidx.compose.bom)
    implementation(composeBom)
    androidTestImplementation(composeBom)

    // Coroutines — required by the extracted device-audio layer
    // (STT/TTS providers use suspendCancellableCoroutine + Flow) and by the
    // generated UniFFI bindings (async callback interfaces).
    implementation(libs.kotlinx.coroutines.android)

    // UniFFI Kotlin runtime — the generated bindings in
    // com/lingxi/code/bindings/android_aar.kt (one merged file for all four
    // crates) load the Rust cdylib (jniLibs/<abi>/libandroid_aar.so) through
    // JNA. The @aar classifier pulls JNA's bundled native libs so Native.load
    // resolves on-device.
    implementation("net.java.dev.jna:jna:${libs.versions.jna.get()}@aar")

    // Core / lifecycle
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    // SavedStateHandle + createSavedStateHandle() — the transcript / draft /
    // active session survive process death (low-memory kill while backgrounded).
    implementation(libs.androidx.lifecycle.viewmodel.savedstate)

    // Inline-visualization WebView security boundary: document-start bridge
    // injection and origin-scoped, main-frame-only WebMessageListener delivery.
    implementation(libs.androidx.webkit)

    // Activity + Compose
    implementation(libs.coil3.compose)
    implementation(libs.core)
    implementation(libs.androidx.media3.exoplayer)
    implementation(libs.androidx.media3.transformer)
    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.camera.video)
    implementation(libs.androidx.camera.view)
    implementation(libs.androidx.media3.ui)
    implementation(libs.androidx.documentfile)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.navigationevent.compose)

    // Compose UI
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.material.icons.core)
    add(materialIconArchive.name, libs.androidx.material.icons.archive)
    implementation(files(selectedIconJar).builtBy(selectMaterialIcons))

    // Navigation
    implementation(libs.androidx.navigation.compose)

    // DataStore (preferences) for persisted theme / accent
    implementation(libs.androidx.datastore.preferences)

    // Persistent Android cron execution. AlarmManager only provides the precise
    // wake-up signal; WorkManager owns network constraints, retries, process
    // recovery, and the serialized execution queue.
    implementation(libs.androidx.workmanager.ktx)

    // Offline voice models: tar.bz2 extraction for the sherpa-onnx packs the
    // setup wizard downloads (pure-Java bzip2 + tar; no native dependency).
    implementation(libs.commons.compress)

    // sherpa-onnx offline voice runtime (vendored AAR in app/libs/, via the
    // flatDir repo in settings.gradle.kts). Carries the com.k2fsa.sherpa.onnx
    // Kotlin API + the static-linked onnxruntime JNI .so for on-device STT/TTS.
    implementation(group = "", name = "sherpa-onnx-static-link-onnxruntime-$sherpaRuntimeVersion", ext = "aar")

    // Unit tests
    testImplementation(libs.junit)
    testImplementation(libs.mockito.core)
    // Coroutine/Flow test harness — runTest + UnconfinedTestDispatcher drive the
    // engine reply-stream ordering tests (subscribe-before-submit, terminal
    // completion) on the plain JVM with virtual time.
    testImplementation(libs.kotlinx.coroutines.test)
    // Real org.json for JVM unit tests: `isReturnDefaultValues = true` makes the
    // android.jar JSONObject stub return null everywhere, so the per-scope
    // conversation-state store (ScopeStateStore) could not be exercised at all.
    // The real artifact shadows the stub on the unit-test classpath only.
    testImplementation(libs.json)

    // Instrumented + Compose UI tests
    androidTestImplementation(libs.androidx.junit)
    androidTestImplementation(libs.androidx.espresso.core)
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    androidTestImplementation(libs.androidx.workmanager.testing)

    // Debug tooling
    debugImplementation(libs.androidx.compose.ui.tooling)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
}
