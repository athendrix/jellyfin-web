/**
 * Module that tells the SyncPlay group how far along this client is in loading the media,
 * and that notices when the player is ready although it never said so.
 * @module components/syncPlay/core/LoadProgressReporter
 */

import * as Helper from './Helper';

/**
 * Interval between two reports, in milliseconds.
 */
const ReportInterval = 1000;

/**
 * How much media must be buffered ahead of the playback position to count as fully buffered, in seconds.
 * The progress bar shows buffered seconds against this target.
 */
const BufferTargetSeconds = 10;

/**
 * How much media must be buffered ahead for this client to declare itself ready on its own, in seconds.
 */
const SelfReadyBufferSeconds = 3;

/**
 * How long the player gets to say it is ready by itself before this client checks on its own, in milliseconds.
 */
const SelfReadyGraceMillis = 4000;

/**
 * How long to wait before declaring ready a player that has the media open but cannot tell how much it buffered,
 * in milliseconds.
 */
const SelfReadyBlindMillis = 20000;

/**
 * Load stages, matching GroupMemberLoadStage on the server.
 */
export const LoadStage = {
    Loading: 'Loading',
    Buffering: 'Buffering',
    Seeking: 'Seeking'
};

function finiteOrNull(value) {
    return typeof value === 'number' && isFinite(value) ? value : null;
}

/**
 * Class that reports the loading progress of this client while the group waits for it.
 */
class LoadProgressReporter {
    constructor() {
        this.manager = null;
        this.stage = null;
        this.stageStartedAt = 0;
        this.readyChecks = 0;
        this.interval = null;
        this.unsupported = false;
    }

    /**
     * Initializes the reporter.
     * @param {Manager} syncPlayManager The SyncPlay manager.
     */
    init(syncPlayManager) {
        this.manager = syncPlayManager;
    }

    /**
     * Starts (or keeps) reporting, with the given stage.
     * @param {string} stage One of {@link LoadStage}.
     */
    start(stage) {
        if (this.stage !== stage) {
            this.stageStartedAt = Date.now();
            this.readyChecks = 0;
        }
        this.stage = stage;

        if (!this.interval) {
            this.interval = setInterval(() => this.tick(), ReportInterval);
        }

        this.report();
    }

    /**
     * Stops reporting, once this client is ready or no longer follows the group.
     */
    stop() {
        this.stage = null;
        this.readyChecks = 0;

        if (this.interval) {
            clearInterval(this.interval);
            this.interval = null;
        }
    }

    /**
     * Gets whether the reporter is running.
     * @returns {boolean} _true_ if reporting.
     */
    isActive() {
        return this.interval !== null;
    }

    /**
     * Reads what the player knows about loading the media.
     * @returns {Promise<Object>} The load info: open, bufferedSeconds, bytesPerSecond, endCached, progress.
     */
    async readLoadInfo() {
        const info = { open: false, bufferedSeconds: null, bytesPerSecond: null, endCached: false, progress: null };
        const playerWrapper = this.manager.getPlayerWrapper();
        const player = playerWrapper?.player;
        if (!player) {
            return info;
        }

        // The desktop app's mpv player reports its cache directly, which also works while it is paused.
        let bufferingProgress = null;
        if (typeof player.getSyncPlayLoadInfo === 'function') {
            const native = player.getSyncPlayLoadInfo() || {};
            info.open = !!native.open;
            info.bufferedSeconds = finiteOrNull(native.bufferedSeconds);
            info.bytesPerSecond = finiteOrNull(native.bytesPerSecond);
            info.endCached = !!native.endCached;
            bufferingProgress = finiteOrNull(native.bufferingProgress);
        } else if (typeof player.getSyncPlayLoadProgress === 'function') {
            bufferingProgress = finiteOrNull(player.getSyncPlayLoadProgress());
        }

        let positionMillis = null;
        try {
            positionMillis = finiteOrNull(playerWrapper.currentTimeAsync ?
                await playerWrapper.currentTimeAsync() :
                playerWrapper.currentTime());
        } catch {
            // No media.
        }

        let durationMillis = null;
        try {
            durationMillis = typeof player.duration === 'function' ? finiteOrNull(player.duration()) : null;
        } catch {
            // No media.
        }

        if (!info.open) {
            info.open = this.manager.isPlaybackActive() || (positionMillis !== null && durationMillis !== null && durationMillis > 0);
        }

        // Every player can tell what it has buffered, including older desktop apps.
        if (info.bufferedSeconds === null && positionMillis !== null && typeof player.getBufferedRanges === 'function') {
            const ranges = player.getBufferedRanges() || [];
            const positionTicks = positionMillis * Helper.TicksPerMillisecond;
            // Allow for a range that starts a little after the position, as players report keyframe-aligned ranges.
            const slackTicks = 1000 * Helper.TicksPerMillisecond;
            const range = ranges.find(r => r.start <= positionTicks + slackTicks && r.end >= positionTicks);
            if (range) {
                info.bufferedSeconds = Math.max(0, (range.end - positionTicks) / Helper.TicksPerMillisecond / 1000);
            } else if (ranges.length > 0) {
                info.bufferedSeconds = 0;
            }
        }

        if (!info.endCached && info.bufferedSeconds !== null && positionMillis !== null && durationMillis !== null && durationMillis > 0) {
            info.endCached = positionMillis + info.bufferedSeconds * 1000 >= durationMillis - 1000;
        }

        if (info.endCached) {
            info.progress = 1;
        } else if (bufferingProgress !== null) {
            info.progress = Math.min(1, Math.max(0, bufferingProgress));
        } else if (info.bufferedSeconds !== null) {
            info.progress = Math.min(1, info.bufferedSeconds / BufferTargetSeconds);
        }

        return info;
    }

    /**
     * Whether the player has what it needs to play, judging by what it buffered.
     * @param {Object} info The load info.
     * @param {number} elapsed How long this client has been in its stage, in milliseconds.
     * @returns {boolean} _true_ if the player can play.
     */
    static looksReady(info, elapsed) {
        if (!info.open) return false;
        if (info.endCached) return true;
        if (info.bufferedSeconds !== null) return info.bufferedSeconds >= SelfReadyBufferSeconds;
        // The player cannot tell how much it buffered: trust that the media is open, after a while.
        return elapsed >= SelfReadyBlindMillis;
    }

    /**
     * Runs once per interval: reports progress, and declares this client ready when the player is,
     * in case the player never said so.
     */
    async tick() {
        const stage = this.stage;
        const info = await this.report();
        if (!info || this.stage !== stage || !stage) {
            return;
        }

        const elapsed = Date.now() - this.stageStartedAt;
        if (elapsed < SelfReadyGraceMillis || !LoadProgressReporter.looksReady(info, elapsed)) {
            this.readyChecks = 0;
            return;
        }

        // Two checks in a row, so that a momentary reading does not count.
        this.readyChecks++;
        if (this.readyChecks < 2) {
            return;
        }

        console.warn(`SyncPlay LoadProgressReporter: player looks ready but did not say so after ${Math.round(elapsed / 1000)} s in stage ${stage}, telling the group.`, info);
        this.readyChecks = 0;

        if (stage === LoadStage.Loading) {
            this.manager.getQueueCore().completePendingReady('LoadProgressReporter');
        } else {
            this.manager.getPlaybackCore().completeStuckLoad(stage);
        }
    }

    /**
     * Sends one report to the server.
     * @returns {Promise<Object|null>} The load info that was reported, or null when nothing was sent.
     */
    async report() {
        if (!this.stage || !this.manager || !this.manager.isSyncPlayEnabled() || this.unsupported) {
            return null;
        }

        const playlistItemId = this.manager.getQueueCore().getCurrentPlaylistItemId();
        if (!playlistItemId) {
            return null;
        }

        let info = null;
        try {
            info = await this.readLoadInfo();
        } catch (error) {
            console.debug('SyncPlay LoadProgressReporter: unable to read the player state.', error);
        }

        // The stage may have changed while reading.
        if (!this.stage) {
            return null;
        }

        const apiClient = this.manager.getApiClient();
        try {
            await apiClient.ajax({
                type: 'POST',
                url: apiClient.getUrl('SyncPlay/LoadProgress'),
                data: JSON.stringify({
                    PlaylistItemId: playlistItemId,
                    Progress: info?.progress ?? null,
                    Stage: this.stage,
                    BufferedSeconds: info?.bufferedSeconds ?? null,
                    BytesPerSecond: info?.bytesPerSecond === null || info?.bytesPerSecond === undefined ?
                        null :
                        Math.round(info.bytesPerSecond)
                }),
                contentType: 'application/json'
            });
        } catch (error) {
            // An older server does not have the endpoint. Stop trying, the group works as before.
            if (error && error.status === 404) {
                console.warn('SyncPlay LoadProgressReporter: server does not support load progress.');
                this.unsupported = true;
                this.stop();
                return null;
            }
            console.debug('SyncPlay LoadProgressReporter: report failed.', error);
        }

        return info;
    }
}

export default LoadProgressReporter;
