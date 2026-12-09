package org.tsl.yuiatlas.core.model

import java.awt.image.BufferedImage
import java.io.ByteArrayOutputStream
import javax.imageio.ImageIO

/** Helpers to build tiny in-memory resource packs for baker tests. */
internal object TestPacks {
    fun png(w: Int, h: Int, pixel: (x: Int, y: Int) -> Int): ByteArray {
        val img = BufferedImage(w, h, BufferedImage.TYPE_INT_ARGB)
        for (y in 0 until h) for (x in 0 until w) img.setRGB(x, y, pixel(x, y))
        val out = ByteArrayOutputStream()
        check(ImageIO.write(img, "png", out)) { "no png writer" }
        return out.toByteArray()
    }

    fun solid(argb: Int, w: Int = 16, h: Int = 16): ByteArray = png(w, h) { _, _ -> argb }

    class Builder {
        val files = LinkedHashMap<String, ByteArray>()

        fun blockstate(name: String, json: String) = apply { files["assets/minecraft/blockstates/$name.json"] = json.toByteArray() }
        fun model(name: String, json: String) = apply { files["assets/minecraft/models/$name.json"] = json.toByteArray() }
        fun texture(name: String, png: ByteArray, mcmeta: String? = null) = apply {
            files["assets/minecraft/textures/$name.png"] = png
            if (mcmeta != null) files["assets/minecraft/textures/$name.png.mcmeta"] = mcmeta.toByteArray()
        }

        /** Vanilla-equivalent `block/block`, `block/cube`, `block/cube_all`. */
        fun withCubeTemplates() = apply {
            model("block/block", "{}")
            model(
                "block/cube",
                """
                {"parent":"block/block","elements":[{"from":[0,0,0],"to":[16,16,16],"faces":{
                  "down":{"texture":"#down","cullface":"down"},"up":{"texture":"#up","cullface":"up"},
                  "north":{"texture":"#north","cullface":"north"},"south":{"texture":"#south","cullface":"south"},
                  "west":{"texture":"#west","cullface":"west"},"east":{"texture":"#east","cullface":"east"}}}]}
                """.trimIndent(),
            )
            model(
                "block/cube_all",
                """{"parent":"block/cube","textures":{"particle":"#all","down":"#all","up":"#all","north":"#all","east":"#all","south":"#all","west":"#all"}}""",
            )
        }

        fun build(name: String = "test") = MemoryResourceSource(name, files.toMap())
    }

    /** Quad vertex [i] as (x, y, z). */
    fun BakedQuad.vertex(i: Int) = Triple(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2])
}
