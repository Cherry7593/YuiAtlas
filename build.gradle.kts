plugins {
    kotlin("jvm") version "2.4.21" apply false
    id("com.gradleup.shadow") version "9.6.1" apply false
}

subprojects {
    tasks.withType<Test>().configureEach {
        maxParallelForks = (Runtime.getRuntime().availableProcessors() / 2).coerceIn(1, 4)
        systemProperty("junit.jupiter.execution.timeout.default", "60 s")
        systemProperty("junit.jupiter.execution.timeout.thread.mode.default", "separate_thread")
        // 分开登记两个查找位置：同名文件移入模块目录也会改变缓存键。
        for ((name, dir) in mapOf("rootFixtures" to rootProject.file(".local-fixtures"), "moduleFixtures" to file(".local-fixtures"))) {
            inputs.files(fileTree(dir) { include("r.0.0.mca", "mc_client.jar") })
                .withPropertyName(name).withPathSensitivity(PathSensitivity.RELATIVE)
        }
        // 纯度与 Folia 护栏直接扫描源文件，注释变化也必须让测试缓存失效。
        inputs.files(fileTree("src/main") { include("**/*.kt", "**/*.java") })
            .withPathSensitivity(PathSensitivity.RELATIVE)
    }
}

allprojects {
    group = "org.tsl.yuiatlas"
    version = findProperty("releaseVersion")?.toString()?.takeIf { it.isNotBlank() } ?: "0.1.0-SNAPSHOT"

    repositories {
        mavenCentral()
        maven("https://repo.papermc.io/repository/maven-public/")
    }
}
