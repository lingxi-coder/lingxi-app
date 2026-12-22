pluginManagement {
    repositories {
        google {
            content {
                includeGroupByRegex("com\\.android.*")
                includeGroupByRegex("com\\.google.*")
                includeGroupByRegex("androidx.*")
            }
        }
        mavenCentral()
        gradlePluginPortal()
    }
}
plugins {
    id("org.gradle.toolchains.foojay-resolver-convention") version "1.0.0"
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        // Populated from the Cargo-locked SDK by build-mobile-linux-native.sh.
        exclusiveContent {
            forRepository { maven { url = uri("build/mobileLinuxSdk/maven") } }
            filter { includeGroup("io.github.lingxi-coder") }
        }
        // LiveKit pins its AudioSwitch fork to this commit on JitPack.
        // Keep all other dependencies on the existing repositories.
        exclusiveContent {
            forRepository { maven { url = uri("https://jitpack.io") } }
            filter {
                includeVersion("com.github.davidliu", "audioswitch", "039a35aefab7747c557242fa216c9ea11743b604")
            }
        }
        google()
        mavenCentral()
        // Vendored sherpa-onnx AAR (offline voice runtime) — no Maven publication
        // exists for k2-fsa/sherpa-onnx; the .aar lives in app/libs/ (gitignored,
        // fetched from the shared resources/voice/models.json manifest).
        flatDir { dirs("app/libs") }
    }
}

rootProject.name = "LingXiCode"
include(":app")
