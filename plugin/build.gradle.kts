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
    implementation("org.bstats:bstats-bukkit:3.2.1")
    implementation("com.google.code.gson:gson:2.11.0")
    compileOnly(paperApi)
    implementation(kotlin("stdlib"))

    testImplementation(paperApi)
    testImplementation(kotlin("test-junit5"))
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
    // Paper/Folia 服务端自带同一驱动，只供测试使用，不打进 Jar
    testRuntimeOnly("org.xerial:sqlite-jdbc:3.49.1.0")
}

tasks.test {
    useJUnitPlatform()
    // ProtocolDetailsTest 会回连刚释放的端口；不要让并行的 HTTP 用例抢到同一端口。
    maxParallelForks = 1
    maxHeapSize = "2g"
    val scratch = layout.buildDirectory.dir("test-work").get().asFile
    systemProperty("java.io.tmpdir", scratch.absolutePath)
    doFirst { scratch.mkdirs() }
}

// Vite writes the embeddable bundle directly to the classpath source directory.
val webDir = rootProject.layout.projectDirectory.dir("web")
val npmCommand = if (System.getProperty("os.name").lowercase().contains("win")) "npm.cmd" else "npm"

val webNpmCi = tasks.register<Exec>("webNpmCi") {
    group = "build"
    description = "npm ci for web/ (reproducible, lockfile-driven)"
    workingDir = webDir.asFile
    commandLine(npmCommand, "ci")
    inputs.files(webDir.file("package.json"), webDir.file("package-lock.json"), webDir.file(".npmrc"))
        .withPathSensitivity(PathSensitivity.RELATIVE)
    outputs.dir(webDir.dir("node_modules"))
}

val webBuild = tasks.register<Exec>("webBuild") {
    group = "build"
    description = "Build the embedded 3D map"
    dependsOn(webNpmCi)
    workingDir = webDir.asFile
    commandLine(npmCommand, "run", "build")
    inputs.files(webDir.file("package.json"), webDir.file("package-lock.json"), webDir.file(".npmrc"), webDir.file("index.html"))
        .withPathSensitivity(PathSensitivity.RELATIVE)
    inputs.files(webDir.asFileTree.matching {
        include("src/**", "public/**", "tsconfig*.json", "vite.config.*")
    }).withPathSensitivity(PathSensitivity.RELATIVE)
    outputs.dir(layout.projectDirectory.dir("src/main/resources/web"))
}

tasks.processResources {
    dependsOn(webBuild)
    val pluginVersion = project.version.toString()
    inputs.property("version", pluginVersion)
    filteringCharset = "UTF-8"
    filesMatching("plugin.yml") {
        expand("version" to pluginVersion)
    }
}

tasks.shadowJar {
    archiveClassifier.set("")
    isPreserveFileTimestamps = false
    isReproducibleFileOrder = true
    relocate("kotlin", "${project.group}.libs.kotlin")
    relocate("org.bstats", "${project.group}.libs.bstats")
    relocate("io.airlift.compress", "${project.group}.libs.airlift.compress")
    relocate("net.jpountz", "${project.group}.libs.jpountz")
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

// 本地前端联调：真实 fixture + 内置 AtlasRuntime（仅测试源集，不进单 Jar）
tasks.register<JavaExec>("devServer") {
    group = "application"
    description = "Serve .local-fixtures through AtlasRuntime for web viewer development"
    classpath = sourceSets["test"].runtimeClasspath
    mainClass.set("org.tsl.yuiatlas.plugin.DevServer")
    workingDir = rootProject.projectDir
    maxHeapSize = "2g"
    systemProperty("yuiatlas.devRoot", rootProject.layout.buildDirectory.dir("dev-server").get().asFile.absolutePath)
    systemProperty("yuiatlas.devSynthetic", (findProperty("devSynthetic") ?: "0").toString())
    val scratch = rootProject.layout.buildDirectory.dir("tmp").get().asFile
    systemProperty("java.io.tmpdir", scratch.absolutePath)
    args(
        (findProperty("devPort") ?: "8765").toString(),
        (findProperty("devStatic") ?: "").toString(),
    )
    doFirst { scratch.mkdirs() }
}
