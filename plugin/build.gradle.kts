plugins {
    kotlin("jvm")
    id("com.gradleup.shadow")
}

base.archivesName = "YuiAtlas"

kotlin {
    jvmToolchain(25)
}

val paperApi = "io.papermc.paper:paper-api:26.2.build.127-stable"

dependencies {
    implementation(project(":core"))
    implementation("com.google.code.gson:gson:2.11.0")
    compileOnly(paperApi)
    implementation(kotlin("stdlib"))

    testImplementation(paperApi)
    testImplementation(kotlin("test-junit5"))
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

tasks.test {
    useJUnitPlatform()
    inputs.files(rootProject.fileTree(".local-fixtures") { include("r.0.0.mca", "mc_client.jar") })
        .withPathSensitivity(PathSensitivity.RELATIVE)
    maxHeapSize = "2g"
    val scratch = layout.buildDirectory.dir("test-work").get().asFile
    systemProperty("java.io.tmpdir", scratch.absolutePath)
    doFirst { scratch.mkdirs() }
}

tasks.processResources {
    inputs.property("version", project.version)
    filteringCharset = "UTF-8"
    filesMatching("plugin.yml") {
        expand("version" to project.version)
    }
}

tasks.shadowJar {
    archiveClassifier.set("")
    isPreserveFileTimestamps = false
    isReproducibleFileOrder = true
    relocate("kotlin", "${project.group}.libs.kotlin")
    relocate("org.intellij.lang.annotations", "${project.group}.libs.annotations.intellij")
    relocate("org.jetbrains.annotations", "${project.group}.libs.annotations.jetbrains")
    exclude("META-INF/*.kotlin_module", "META-INF/versions/**/module-info.class", "DebugProbesKt.bin")
}

tasks.jar {
    archiveClassifier.set("plain")
}

tasks.assemble {
    dependsOn(tasks.shadowJar)
}
