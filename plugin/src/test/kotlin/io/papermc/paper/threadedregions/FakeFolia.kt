package io.papermc.paper.threadedregions

import java.util.function.Consumer

// Stand-ins with the member names and shapes of Folia 26.2, only for FoliaRegionProbeTest.

class FakeSegment(private val value: Double) { fun average() = value }
class FakeSegments(private val value: Double) { fun segmentAll() = FakeSegment(value) }
class FakeReport(private val tps: Double, private val nanos: Double, private val util: Double) {
    fun utilisation() = util
    fun tpsData() = FakeSegments(tps)
    fun timePerTickData() = FakeSegments(nanos)
}

class TickRegionScheduler {
    fun getTotalThreadCount() = 16

    abstract class RegionScheduleHandle { abstract fun getTickReport15s(now: Long): FakeReport? }
}

private class Handle(private val report: FakeReport?) : TickRegionScheduler.RegionScheduleHandle() {
    override fun getTickReport15s(now: Long) = report
}

class RegionizedServer {
    companion object {
        @JvmStatic fun getGlobalTickData(): TickRegionScheduler.RegionScheduleHandle = Handle(FakeReport(20.0, 1.2e6, 0.02))
    }
}

class TickRegions {
    companion object {
        private val scheduler = TickRegionScheduler()
        @JvmStatic fun getScheduler() = scheduler
    }

    class RegionStats(private val chunks: Int, private val entities: Int) {
        fun getChunkCount() = chunks
        fun getEntityCount() = entities
    }

    class TickRegionData(private val report: FakeReport?, private val stats: RegionStats) {
        fun getRegionSchedulingHandle(): TickRegionScheduler.RegionScheduleHandle = Handle(report)
        fun getRegionStats() = stats
    }
}

class ThreadedRegionizer(@JvmField val sectionChunkShift: Int, private val regions: List<ThreadedRegion>) {
    init { regions.forEach { it.owner = this } }
    private var listing = false

    fun computeForAllRegions(consumer: Consumer<Any>) {
        listing = true
        try { regions.forEach(consumer::accept) } finally { listing = false }
    }

    class ThreadedRegion(private val data: TickRegions.TickRegionData, private val sections: List<Long>) {
        internal lateinit var owner: ThreadedRegionizer
        fun getData() = data
        fun getOwnedSections(): List<Long> {
            check(!owner.listing) { "read lock is not reentrant" }
            return sections
        }
    }
}

class FakeLevel(@JvmField val regioniser: ThreadedRegionizer)
