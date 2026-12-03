import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('plugins/syncPlay/core/Helper', () => ({ TicksPerMillisecond: 10000 }));

import LoadProgressReporter from 'plugins/syncPlay/core/LoadProgressReporter';

const TicksPerSecond = 10000000;

function createManager(player, { active = true } = {}) {
    const ajax = vi.fn(() => Promise.resolve());
    const queueCore = {
        getCurrentPlaylistItemId: () => 'item',
        completePendingReady: vi.fn()
    };
    const playbackCore = { completeStuckLoad: vi.fn() };
    const manager = {
        isSyncPlayEnabled: () => true,
        isPlaybackActive: () => active,
        getQueueCore: () => queueCore,
        getPlaybackCore: () => playbackCore,
        getApiClient: () => ({ ajax, getUrl: (path) => path }),
        getPlayerWrapper: () => ({ player, currentTime: () => player.position })
    };
    return { manager, ajax, queueCore, playbackCore };
}

async function runTicks(reporter, count) {
    for (let i = 0; i < count; i++) {
        vi.advanceTimersByTime(1000);
        await reporter.tick();
    }
}

describe('LoadProgressReporter', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('reports buffered seconds and the download rate from the desktop player', async () => {
        const player = {
            position: 0,
            duration: () => 1440000,
            getSyncPlayLoadInfo: () => ({ open: true, bufferedSeconds: 4, bytesPerSecond: 1500000.4, endCached: false, bufferingProgress: null })
        };
        const { manager, ajax } = createManager(player);
        const reporter = new LoadProgressReporter();
        reporter.init(manager);
        reporter.stage = 'Buffering';

        await reporter.report();

        const body = JSON.parse(ajax.mock.calls[0][0].data);
        expect(body.BufferedSeconds).toBe(4);
        expect(body.BytesPerSecond).toBe(1500000);
        expect(body.Progress).toBeCloseTo(0.4);
        reporter.stop();
    });

    it('declares a paused, buffered player ready although it never said so', async () => {
        // An older desktop app: only buffered ranges, no playing event while the group keeps it paused.
        const player = {
            position: 60000,
            duration: () => 1440000,
            getBufferedRanges: () => [{ start: 59 * TicksPerSecond, end: 75 * TicksPerSecond }]
        };
        const { manager, playbackCore } = createManager(player);
        const reporter = new LoadProgressReporter();
        reporter.init(manager);
        reporter.start('Buffering');

        await runTicks(reporter, 3);
        expect(playbackCore.completeStuckLoad).not.toHaveBeenCalled();

        await runTicks(reporter, 3);
        expect(playbackCore.completeStuckLoad).toHaveBeenCalledWith('Buffering');
        reporter.stop();
    });

    it('sends the pending ready request when the media opened but playback start was never reported', async () => {
        const player = {
            position: 0,
            duration: () => 1440000,
            getSyncPlayLoadInfo: () => ({ open: true, bufferedSeconds: 8, bytesPerSecond: null, endCached: false })
        };
        const { manager, queueCore } = createManager(player, { active: false });
        const reporter = new LoadProgressReporter();
        reporter.init(manager);
        reporter.start('Loading');

        await runTicks(reporter, 6);
        expect(queueCore.completePendingReady).toHaveBeenCalled();
        reporter.stop();
    });

    it('keeps waiting while the player has too little buffered', async () => {
        const player = {
            position: 0,
            duration: () => 1440000,
            getSyncPlayLoadInfo: () => ({ open: true, bufferedSeconds: 1, bytesPerSecond: 50000, endCached: false })
        };
        const { manager, playbackCore } = createManager(player);
        const reporter = new LoadProgressReporter();
        reporter.init(manager);
        reporter.start('Seeking');

        await runTicks(reporter, 10);
        expect(playbackCore.completeStuckLoad).not.toHaveBeenCalled();
        reporter.stop();
    });
});
