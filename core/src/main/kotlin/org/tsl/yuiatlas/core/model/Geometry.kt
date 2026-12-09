package org.tsl.yuiatlas.core.model

import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.sin

/** Minecraft `Direction` in vanilla ordinal order (DOWN, UP, NORTH, SOUTH, WEST, EAST). */
enum class Direction(val dx: Int, val dy: Int, val dz: Int) {
    DOWN(0, -1, 0), UP(0, 1, 0), NORTH(0, 0, -1), SOUTH(0, 0, 1), WEST(-1, 0, 0), EAST(1, 0, 0);

    val serializedName: String = name.lowercase()

    /** 0 = X, 1 = Y, 2 = Z. */
    val axis: Int = when { dx != 0 -> 0; dy != 0 -> 1; else -> 2 }
    val positive: Boolean = dx + dy + dz > 0

    companion object {
        private val BY_NAME = entries.associateBy { it.serializedName }

        @JvmStatic
        fun byName(name: String?): Direction? = name?.let { BY_NAME[it.lowercase()] }

        /** Vanilla `Direction.getApproximateNearest`: max dot product, first wins on ties. */
        @JvmStatic
        fun nearest(x: Float, y: Float, z: Float): Direction {
            var best = NORTH
            var bestDot = Float.NEGATIVE_INFINITY
            for (d in entries) {
                val dot = x * d.dx + y * d.dy + z * d.dz
                if (dot > bestDot) {
                    bestDot = dot
                    best = d
                }
            }
            return best
        }

        /** Vanilla `FaceBakery.findClosestDirection`: strictly positive best dot, else null. */
        internal fun closest(x: Float, y: Float, z: Float): Direction? {
            if (!x.isFinite() || !y.isFinite() || !z.isFinite()) return null
            var best: Direction? = null
            var bestDot = 0f
            for (d in entries) {
                val dot = x * d.dx + y * d.dy + z * d.dz
                if (dot >= 0f && dot > bestDot) {
                    bestDot = dot
                    best = d
                }
            }
            return best
        }
    }
}

/** Row-major 3x3 float matrix (column vectors, `v' = M v`), mirroring the JOML ops vanilla uses. */
internal class Mat3(val m: FloatArray) {
    init {
        require(m.size == 9)
    }

    operator fun get(r: Int, c: Int): Float = m[r * 3 + c]

    operator fun times(o: Mat3): Mat3 {
        val r = FloatArray(9)
        for (i in 0..2) for (j in 0..2) {
            r[i * 3 + j] = this[i, 0] * o[0, j] + this[i, 1] * o[1, j] + this[i, 2] * o[2, j]
        }
        return Mat3(r)
    }

    fun transform(x: Float, y: Float, z: Float, out: FloatArray, offset: Int = 0) {
        out[offset] = m[0] * x + m[1] * y + m[2] * z
        out[offset + 1] = m[3] * x + m[4] * y + m[5] * z
        out[offset + 2] = m[6] * x + m[7] * y + m[8] * z
    }

    fun transposed(): Mat3 = Mat3(floatArrayOf(m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]))

    /** `M * diag(sx, sy, sz)` (JOML `Matrix4f.scale`, applied before the rotation). */
    fun scaledColumns(sx: Float, sy: Float, sz: Float): Mat3 =
        Mat3(floatArrayOf(m[0] * sx, m[1] * sy, m[2] * sz, m[3] * sx, m[4] * sy, m[5] * sz, m[6] * sx, m[7] * sy, m[8] * sz))

    val isIdentity: Boolean
        get() = m[0] == 1f && m[1] == 0f && m[2] == 0f && m[3] == 0f && m[4] == 1f && m[5] == 0f &&
            m[6] == 0f && m[7] == 0f && m[8] == 1f

    /** Vanilla `Direction.rotate(matrix, dir)`. */
    fun rotate(d: Direction): Direction {
        val o = FloatArray(3)
        transform(d.dx.toFloat(), d.dy.toFloat(), d.dz.toFloat(), o)
        return Direction.nearest(o[0], o[1], o[2])
    }

    companion object {
        val IDENTITY = Mat3(floatArrayOf(1f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 1f))

        /** Right-handed rotation about +X/+Y/+Z (`axis` 0/1/2) by [radians] (JOML `rotationX/Y/Z`). */
        fun axisRotation(axis: Int, radians: Float): Mat3 {
            val s = sin(radians.toDouble()).toFloat()
            val c = cos(radians.toDouble()).toFloat()
            return when (axis) {
                0 -> Mat3(floatArrayOf(1f, 0f, 0f, 0f, c, -s, 0f, s, c))
                1 -> Mat3(floatArrayOf(c, 0f, s, 0f, 1f, 0f, -s, 0f, c))
                else -> Mat3(floatArrayOf(c, -s, 0f, s, c, 0f, 0f, 0f, 1f))
            }
        }

        /** Exact right-handed rotation by `quarterTurns * 90°` (no float trig error). */
        fun quarter(axis: Int, quarterTurns: Int): Mat3 {
            val q = Math.floorMod(quarterTurns, 4)
            val s = floatArrayOf(0f, 1f, 0f, -1f)[q]
            val c = floatArrayOf(1f, 0f, -1f, 0f)[q]
            return when (axis) {
                0 -> Mat3(floatArrayOf(1f, 0f, 0f, 0f, c, -s, 0f, s, c))
                1 -> Mat3(floatArrayOf(c, 0f, s, 0f, 1f, 0f, -s, 0f, c))
                else -> Mat3(floatArrayOf(c, -s, 0f, s, c, 0f, 0f, 0f, 1f))
            }
        }

        /**
         * Blockstate variant rotation (vanilla `Quadrant.fromXYZAngles` -> `OctahedralGroup`):
         * `x=90` maps UP->NORTH, `y=90` maps NORTH->EAST; applied X first, then Y, then Z.
         */
        fun variant(xDeg: Int, yDeg: Int, zDeg: Int): Mat3 =
            quarter(2, -zDeg / 90) * quarter(1, -yDeg / 90) * quarter(0, -xDeg / 90)

        /** Vanilla `CuboidRotation.computeRescale`: per axis `1 / max(|M e_axis|)`. */
        fun rescale(rot: Mat3): Mat3 {
            if (rot.isIdentity) return rot
            fun factor(col: Int): Float {
                val mx = max(max(abs(rot[0, col]), abs(rot[1, col])), abs(rot[2, col]))
                return 1f / mx
            }
            return rot.scaledColumns(factor(0), factor(1), factor(2))
        }
    }
}
