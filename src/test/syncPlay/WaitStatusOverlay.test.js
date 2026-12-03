import { describe, expect, it, vi } from 'vitest';

vi.mock('lib/globalize', () => ({
    default: {
        translate: (key, ...args) => [key, ...args].join(':')
    }
}));

import Events from 'utils/events';
import WaitStatusOverlay from 'plugins/syncPlay/ui/WaitStatusOverlay';

function createManager() {
    return {
        getController: () => ({ unpause: vi.fn() }),
        getTimeSyncCore: () => ({ remoteDateToLocal: (date) => date })
    };
}

function waitingStatus(members) {
    return {
        State: 'Waiting',
        WaitingSince: new Date(Date.now() - 20000),
        Members: members
    };
}

describe('WaitStatusOverlay', () => {
    it('is shown only while somebody followed by the group is not ready', () => {
        expect(WaitStatusOverlay.isWaiting(null)).toBe(false);
        expect(WaitStatusOverlay.isWaiting({ State: 'Playing', Members: [{ IsReady: false }] })).toBe(false);
        expect(WaitStatusOverlay.isWaiting(waitingStatus([{ IsReady: true }]))).toBe(false);
        expect(WaitStatusOverlay.isWaiting(waitingStatus([{ IsReady: false, IsIgnoringWait: true }]))).toBe(false);
        expect(WaitStatusOverlay.isWaiting(waitingStatus([{ IsReady: true }, { IsReady: false }]))).toBe(true);
    });

    it('renders one progress row per member and keeps names as text', () => {
        const manager = createManager();
        new WaitStatusOverlay(manager);

        Events.trigger(manager, 'wait-status', [waitingStatus([
            { UserName: 'alice', DeviceName: 'Desktop', IsReady: true, Stage: 'Ready', Progress: 1 },
            { UserName: '<img src=x onerror=alert(1)>', DeviceName: 'Laptop', IsReady: false, Stage: 'Buffering', Progress: 0.42 },
            { UserName: 'carol', DeviceName: 'Browser', IsReady: false, Stage: 'Loading', Progress: null }
        ])]);

        const root = document.querySelector('.syncPlayWaitStatus');
        expect(root).not.toBeNull();
        expect(root.classList.contains('syncPlayWaitStatus-hidden')).toBe(false);

        const rows = root.querySelectorAll('.syncPlayWaitStatus-member');
        expect(rows).toHaveLength(3);
        expect(root.querySelector('img')).toBeNull();
        expect(rows[1].textContent).toContain('<img src=x onerror=alert(1)>');
        expect(rows[1].querySelector('.syncPlayWaitStatus-barFill').style.width).toBe('42%');
        // No measurement, no bar: nothing pretends to move.
        expect(rows[2].querySelector('.syncPlayWaitStatus-bar')).toBeNull();
        expect(rows[2].textContent).toContain('SyncPlayWaitNoMeasurements');
        expect(root.querySelector('.syncPlayWaitStatus-title').textContent).toContain('SyncPlayWaitTitleNames:');
        expect(root.querySelector('.syncPlayWaitStatus-title').textContent).toContain('carol');

        // Waiting for 20 seconds: the group can be started without the slow members.
        expect(root.querySelector('.syncPlayWaitStatus-startNow').hidden).toBe(false);

        root.remove();
    });

    it('shows the measurements and when the group gives up', () => {
        const manager = createManager();
        new WaitStatusOverlay(manager);

        Events.trigger(manager, 'wait-status', [waitingStatus([
            { UserName: 'alice', IsReady: true, Stage: 'Ready', Progress: 1 },
            {
                UserName: 'bob', IsReady: false, Stage: 'Buffering', Progress: 0.25, SecondsInStage: 12,
                SecondsSinceProgress: 0.5, SecondsUntilGiveUp: 29.5, BufferedSeconds: 2.5, BytesPerSecond: 2400000,
                IsTranscodingVideo: true, TranscodeSpeed: 3.2, TranscodedAheadSeconds: 40
            },
            {
                UserName: 'carol', IsReady: false, Stage: 'Loading', Progress: null, SecondsInStage: 40,
                SecondsSinceProgress: 22, SecondsUntilGiveUp: 8
            },
            { UserName: 'dave', IsReady: false, IsAbandoned: true, Stage: 'Seeking', Progress: 0.1 }
        ])]);

        const root = document.querySelector('.syncPlayWaitStatus');
        const rows = root.querySelectorAll('.syncPlayWaitStatus-member');
        expect(rows[1].textContent).toContain('SyncPlayWaitBuffered:2.5');
        expect(rows[1].textContent).toContain('2.4 MB/s');
        expect(rows[1].textContent).toContain('SyncPlayWaitTranscodingSpeed:3.2');
        expect(rows[1].textContent).toContain('SyncPlayWaitTranscodedAhead:40');
        expect(rows[1].textContent).toContain('SyncPlayWaitProgressing');
        expect(rows[1].textContent).toContain('0:12');
        expect(rows[2].textContent).toContain('SyncPlayWaitNoProgressGiveUp:22:8');
        expect(rows[2].classList.contains('syncPlayWaitStatus-stalled')).toBe(true);
        expect(rows[3].textContent).toContain('SyncPlayWaitStageSkipped');
        expect(rows[3].querySelector('.syncPlayWaitStatus-bar')).toBeNull();

        // The skipped member is no longer waited for.
        const title = root.querySelector('.syncPlayWaitStatus-title').textContent;
        expect(title).toContain('bob');
        expect(title).not.toContain('dave');

        root.remove();
    });

    it('lists the members during normal play, following the video controls', () => {
        const manager = createManager();
        new WaitStatusOverlay(manager);

        Events.trigger(manager, 'wait-status', [{
            State: 'Playing',
            WaitingSince: null,
            Members: [
                { UserName: 'alice', IsReady: true },
                { UserName: '<b>bob</b>', IsReady: true },
                { UserName: 'carol', IsReady: false }
            ]
        }]);

        const roster = document.querySelector('.syncPlayRoster');
        expect(roster).not.toBeNull();
        expect(roster.classList.contains('syncPlayWaitStatus-hidden')).toBe(false);
        expect(roster.textContent).toContain('alice');
        expect(roster.textContent).toContain('<b>bob</b>');
        expect(roster.querySelector('b')).toBeNull();
        expect(roster.querySelectorAll('.syncPlayRoster-away')).toHaveLength(1);

        Events.trigger(document, 'SHOW_VIDEO_OSD', [false]);
        expect(roster.classList.contains('syncPlayWaitStatus-hidden')).toBe(true);
        Events.trigger(document, 'SHOW_VIDEO_OSD', [true]);
        expect(roster.classList.contains('syncPlayWaitStatus-hidden')).toBe(false);

        Events.trigger(manager, 'enabled', [false]);
        expect(roster.classList.contains('syncPlayWaitStatus-hidden')).toBe(true);

        roster.remove();
    });
});
