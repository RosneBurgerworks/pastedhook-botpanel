export const BOOTING = Object.freeze(['preparing', 'display', 'steam_starting']);
export const STARTING = Object.freeze([...BOOTING, 'steam_ready', 'game_starting']);

export class StartScheduler {
    constructor({ concurrency = 1, maxStarting = Infinity, bootDelayMs = 0, waveDelayMs = 0, onGrant = () => {}, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, defer = queueMicrotask } = {}) {
        this.concurrency = Math.max(1, concurrency);
        this.maxStarting = Math.max(1, maxStarting);
        this.starting = new Set();
        this.bootDelayMs = Math.max(0, bootDelayMs);
        this.waveDelayMs = Math.max(0, waveDelayMs);
        this.onGrant = onGrant;
        this.now = now;
        this.setTimer = setTimer;
        this.clearTimer = clearTimer;
        this.defer = defer;
        this.pending = false;
        this.waiting = new Map();
        this.booting = new Map();
        this.lastBootAt = new Map();
        this.lastGrantAt = null;
        this.lastWaveAt = null;
        this.timer = null;
        this.wakeAt = null;
        this.closed = false;
    }

    configure({ concurrency, maxStarting, bootDelayMs, waveDelayMs }) {
        this.concurrency = Math.max(1, concurrency);
        this.maxStarting = Math.max(1, maxStarting);
        this.bootDelayMs = Math.max(0, bootDelayMs);
        this.waveDelayMs = Math.max(0, waveDelayMs);
        this.schedule();
    }

    order() {
        return [...this.waiting.keys()].sort((a, b) => (this.lastBootAt.get(a) ?? 0) - (this.lastBootAt.get(b) ?? 0) || b - a);
    }

    request(botId, attempt) {
        const current = this.waiting.get(botId);
        this.waiting.set(botId, { attempt, since: current?.since ?? this.now() });
        this.schedule();
    }

    observe(botId, stateName) {
        if (stateName !== 'queued')
            this.waiting.delete(botId);
        if (!BOOTING.includes(stateName))
            this.booting.delete(botId);
        if (!STARTING.includes(stateName))
            this.starting.delete(botId);
        this.schedule();
    }

    schedule() {
        if (this.pending || this.closed)
            return;
        this.pending = true;
        this.defer(() => {
            this.pending = false;
            this.pump();
        });
    }

    nextGrantAt() {
        if (!this.waiting.size || this.booting.size >= this.concurrency || this.starting.size >= this.maxStarting)
            return null;
        const spaced = this.lastGrantAt === null ? -Infinity : this.lastGrantAt + this.bootDelayMs;
        if (this.booting.size === 0 && this.lastWaveAt !== null)
            return Math.max(spaced, this.lastWaveAt + this.waveDelayMs);
        return spaced;
    }

    pump() {
        if (this.closed)
            return;
        if (this.timer) {
            this.clearTimer(this.timer);
            this.timer = null;
            this.wakeAt = null;
        }
        while (true) {
            const at = this.nextGrantAt();
            if (at === null)
                return;
            const now = this.now();
            if (at > now) {
                this.wakeAt = at;
                this.timer = this.setTimer(() => {
                    this.timer = null;
                    this.wakeAt = null;
                    this.pump();
                }, at - now);
                this.timer?.unref?.();
                return;
            }
            const [botId] = this.order();
            const { attempt } = this.waiting.get(botId);
            if (this.booting.size === 0)
                this.lastWaveAt = now;
            this.lastGrantAt = now;
            this.lastBootAt.set(botId, now);
            this.waiting.delete(botId);
            this.booting.set(botId, now);
            this.starting.add(botId);
            this.onGrant(botId, attempt);
        }
    }

    describe() {
        return {
            queued: this.order().map((botId) => `b${botId}`),
            booting: [...this.booting.keys()].sort((a, b) => a - b).map((botId) => `b${botId}`),
            starting: [...this.starting].sort((a, b) => a - b).map((botId) => `b${botId}`),
            next_grant_at: this.wakeAt ? new Date(this.wakeAt).toISOString() : null,
            limits: { max_starting: Number.isFinite(this.maxStarting) ? this.maxStarting : null, steam_boot_concurrency: this.concurrency, steam_boot_delay_seconds: this.bootDelayMs / 1000, start_delay_seconds: this.waveDelayMs / 1000 }
        };
    }

    close() {
        this.closed = true;
        if (this.timer)
            this.clearTimer(this.timer);
        this.timer = null;
        this.wakeAt = null;
    }
}
