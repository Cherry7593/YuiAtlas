package org.tsl.yuiatlas.plugin

import io.papermc.paper.threadedregions.scheduler.ScheduledTask

/** Outstanding one-shots. A distinct set per batch fences submissions racing expiry or shutdown. */
internal class PendingFoliaTasks {
    private val lock = Any()
    @Volatile private var pending: MutableSet<ScheduledTask>? = HashSet()
    val isClosed get() = pending == null

    /** Both the normal and retired callbacks must call `done` before touching plugin state. */
    fun schedule(submit: (done: () -> Boolean) -> ScheduledTask?): Boolean {
        val batch = pending ?: return false
        var completed = false
        var handle: ScheduledTask? = null
        val task = submit {
            synchronized(lock) {
                if (completed) return@synchronized false
                completed = true
                handle?.let { batch.remove(it) }
                pending === batch
            }
        } ?: return false
        synchronized(lock) {
            if (completed) return true // already ran while submit was returning
            if (pending === batch) {
                handle = task
                batch.add(task)
                return true
            }
        }
        task.cancel()
        return false
    }

    fun expire() = retire(HashSet())
    fun close() = retire(null)

    private fun retire(next: MutableSet<ScheduledTask>?) {
        val tasks = synchronized(lock) {
            val old = pending ?: return
            pending = next
            old.toList().also { old.clear() }
        }
        ShutdownSteps.run(tasks.map { task -> ShutdownSteps.Step("cancel Folia task") { task.cancel() } })?.let { throw it }
    }
}
