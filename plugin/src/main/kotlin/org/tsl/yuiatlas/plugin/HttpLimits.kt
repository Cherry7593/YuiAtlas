package org.tsl.yuiatlas.plugin

/**
 * 协议层资源上限。默认值面向单服地图站点；测试可传入更小的值。
 * 所有时间单位为毫秒。
 */
data class HttpLimits(
    /** 同时存在的 TCP 连接上限，含 WebSocket；超出时立即回 503 并关闭 */
    val maxConnections: Int = 256,
    /** 同时存在的 WebSocket 会话上限；超出时握手回 503 */
    val maxWebSockets: Int = 128,
    val maxRequestLineBytes: Int = 8 * 1024,
    val maxHeaderBytes: Int = 16 * 1024,
    val maxHeaderCount: Int = 100,
    /** 从请求首字节到头部读完的总时限，防 slowloris */
    val headerTimeoutMillis: Long = 10_000,
    /** keep-alive 空闲等待下一个请求的时限 */
    val keepAliveTimeoutMillis: Long = 15_000,
    val maxRequestsPerConnection: Int = 1_000,
    /** 单次 socket 写阻塞超过该时长视为慢客户端，由巡检线程强制断开 */
    val writeStallMillis: Long = 20_000,
    /** 单次写入与 Range 读取的分块大小 */
    val chunkSize: Int = 64 * 1024,
    /** 每个 WebSocket 待发送帧数上限，超出即断开该慢客户端 */
    val wsMaxQueuedFrames: Int = 256,
    /** 每个 WebSocket 待发送字节上限，超出即断开该慢客户端 */
    val wsMaxQueuedBytes: Long = 8L * 1024 * 1024,
    /** 客户端单条消息（含分片合计）上限 */
    val wsMaxInboundPayload: Int = 4 * 1024,
    val wsPingIntervalMillis: Long = 30_000,
    val wsIdleTimeoutMillis: Long = 75_000,
    /** close() 等在途 HTTP 请求写完（有界 drain）与 WebSocket 关闭握手的宽限时长 */
    val closeGraceMillis: Long = 1_000,
    val backlog: Int = 128,
) {
    init {
        require(maxConnections > 0 && maxWebSockets > 0) { "connection limits must be positive" }
        require(maxRequestLineBytes >= 64 && maxHeaderBytes >= 256 && maxHeaderCount > 0) { "header limits too small" }
        require(headerTimeoutMillis > 0 && keepAliveTimeoutMillis > 0 && writeStallMillis > 0) { "timeouts must be positive" }
        require(maxRequestsPerConnection > 0) { "maxRequestsPerConnection must be positive" }
        require(chunkSize in 1024..(1 shl 24)) { "chunkSize out of range" }
        require(wsMaxQueuedFrames > 0 && wsMaxQueuedBytes > 0 && wsMaxInboundPayload >= 125) { "websocket limits too small" }
        require(wsPingIntervalMillis > 0 && wsIdleTimeoutMillis > 0 && closeGraceMillis >= 0) { "websocket timeouts invalid" }
        require(backlog > 0) { "backlog must be positive" }
    }
}
