export default class ExpirableMap<K, V> extends Map<K, V> {
  private timer: NodeJS.Timeout | null = null
  private keyTimers = new Map<K, NodeJS.Timeout>()
  constructor(
    private expiresAfter: number,
    private updateTimer = false,
    private all = false,
  ) {
    super()
  }
  override set(key: K, value: V): this {
    if (this.updateTimer) {
      if (this.timer) {
        clearTimeout(this.timer)
      }
      this.timer = setTimeout(() => {
        if (this.all) {
          this.clear()
        } else {
          this.delete(key)
        }
      }, this.expiresAfter)
      // An eviction timer must never be a reason to keep the process running —
      // with a multi-hour TTL it otherwise holds the event loop open long after
      // there is nothing left to do (and hangs `npm test`).
      this.timer.unref?.()
    }
    // One timer per key: a repeat `set` restarts it, so an entry lives for the
    // full time after it was last set (spec 038 §4.1).
    clearTimeout(this.keyTimers.get(key))
    const keyTimer = setTimeout(() => {
      this.delete(key)
    }, this.expiresAfter)
    keyTimer.unref?.()
    this.keyTimers.set(key, keyTimer)
    return super.set(key, value)
  }
  override delete(key: K): boolean {
    clearTimeout(this.keyTimers.get(key))
    this.keyTimers.delete(key)
    return super.delete(key)
  }
  override clear(): void {
    this.keyTimers.forEach((t) => clearTimeout(t))
    this.keyTimers.clear()
    super.clear()
  }
}
