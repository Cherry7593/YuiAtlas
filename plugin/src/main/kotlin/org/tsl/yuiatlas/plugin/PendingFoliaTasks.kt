package org.tsl.yuiatlas.plugin

import io.papermc.paper.threadedregions.scheduler.ScheduledTask

/** Entity and region schedulers have no cancelTasks(plugin). Track only outstanding one-shots. */
internal class PendingFoliaTasks {
    private val pending = HashSet<ScheduledTask>()
    @Volatile private var closed = false

    /** Both the normal and retired callbacks must call `done` before touching plugin state. */
    fun schedule(submit: (done: () -> Boolean) -> ScheduledTask?): Boolean {
        if (closed) return false
        var completed = false
        var handle: ScheduledTask? = null
        val task = submit {
            synchronized(pending) {
                handle?.let { pending.remove(it) }
                completed = true
                !closed
            }
        } ?: return false
        synchronized(pending) {
            if (completed) return true // already ran while submit was returning
            if (!closed) {
                handle = task
                pending.add(task)
                return true
            }
        }
        task.cancel()
        return false
    }

    fun close() {
        val tasks = synchronized(pending) {
            closed = true
            pending.toList().also { pending.clear() }
        }
        ShutdownSteps.run(tasks.map { task -> ShutdownSteps.Step("cancel Folia task") { task.cancel() } })?.let { throw it }
    }
}
