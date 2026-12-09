plugins {
    kotlin("jvm")
}

kotlin {
    jvmToolchain(25)
}

dependencies {
    implementation(kotlin("stdlib"))
    implementation("com.github.luben:zstd-jni:1.5.7-2")
    implementation("com.google.code.gson:gson:2.11.0")
    implementation("at.yawk.lz4:lz4-java:1.15.0")

    testImplementation(kotlin("test-junit5"))
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

tasks.test {
    useJUnitPlatform()
    inputs.files(rootProject.fileTree(".local-fixtures") { include("r.0.0.mca", "mc_client.jar") })
        .withPathSensitivity(PathSensitivity.RELATIVE)
    val scratch = layout.buildDirectory.dir("test-work").get().asFile
    systemProperty("java.io.tmpdir", scratch.absolutePath)
    doFirst { scratch.mkdirs() }
}
