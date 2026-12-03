/**
 * Module that shows which SyncPlay group members the group is waiting for, and how far along they are.
 * @module components/syncPlay/ui/WaitStatusOverlay
 */

import globalize from '../../../lib/globalize';
import Events from '../../../utils/events.ts';
import { EventType } from '../../../constants/eventType';
import './waitStatusOverlay.scss';

/**
 * Time after which the "start now" button is offered, in milliseconds.
 */
const StartNowDelay = 15000;

/**
 * Time the panel lingers once everyone is ready, in milliseconds, so the last change is visible.
 */
const HideDelay = 1200;

const StageStrings = {
    Unknown: 'SyncPlayWaitStageWaiting',
    Loading: 'SyncPlayWaitStageLoading',
    Buffering: 'SyncPlayWaitStageBuffering',
    Seeking: 'SyncPlayWaitStageSeeking',
    Ready: 'SyncPlayWaitStageReady'
};

function formatElapsed(millis) {
    const totalSeconds = Math.max(0, Math.floor(millis / 1000));
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

function isNumber(value) {
    return typeof value === 'number' && isFinite(value);
}

function formatRate(bytesPerSecond) {
    if (bytesPerSecond >= 1e6) return `${(bytesPerSecond / 1e6).toFixed(1)} MB/s`;
    return `${Math.max(1, Math.round(bytesPerSecond / 1e3))} kB/s`;
}

function formatNames(names) {
    try {
        return new Intl.ListFormat(globalize.getCurrentLocale?.() || undefined, { style: 'long', type: 'conjunction' }).format(names);
    } catch {
        return names.join(', ');
    }
}

function createElement(tag, className, text) {
    const elem = document.createElement(tag);
    if (className) elem.className = className;
    // Names come from other users: always set them as text, never as markup.
    if (text !== undefined) elem.textContent = text;
    return elem;
}

/**
 * Class that renders the SyncPlay wait status.
 */
class WaitStatusOverlay {
    constructor(syncPlayManager) {
        this.manager = syncPlayManager;
        this.status = null;
        this.element = null;
        this.tickInterval = null;
        this.hideTimeout = null;

        Events.on(this.manager, 'wait-status', (_event, status) => this.update(status));
        Events.on(this.manager, 'enabled', (_event, enabled) => {
            if (!enabled) this.update(null);
        });

        // The member list shown during normal play follows the video controls, so it does not sit on the video.
        this.osdHidden = false;
        Events.on(document, EventType.SHOW_VIDEO_OSD, (_event, visible) => {
            this.osdHidden = !visible;
            this.renderRoster();
        });
        document.addEventListener('viewshow', () => {
            this.osdHidden = false;
            this.renderRoster();
        });
    }

    /**
     * Whether the status describes a group that is waiting for somebody.
     * @param {Object|null} status The wait status.
     * @returns {boolean} _true_ if the panel should be visible.
     */
    static isWaiting(status) {
        return !!status
            && status.State === 'Waiting'
            && Array.isArray(status.Members)
            && status.Members.some(m => !m.IsReady && !m.IsIgnoringWait);
    }

    ensureElement() {
        if (this.element) return this.element;

        const root = createElement('div', 'syncPlayWaitStatus syncPlayWaitStatus-hidden');
        root.setAttribute('role', 'status');
        root.setAttribute('aria-live', 'polite');

        const title = createElement('div', 'syncPlayWaitStatus-title');
        this.titleText = createElement('span', null, '');
        this.elapsedText = createElement('span', 'syncPlayWaitStatus-elapsed', '');
        title.appendChild(this.titleText);
        title.appendChild(this.elapsedText);

        this.membersContainer = createElement('div', 'syncPlayWaitStatus-members');

        const actions = createElement('div', 'syncPlayWaitStatus-actions');
        this.startNowButton = createElement('button', 'syncPlayWaitStatus-startNow', globalize.translate('SyncPlayWaitStartNow'));
        this.startNowButton.type = 'button';
        this.startNowButton.addEventListener('click', () => {
            // An unpause while the group waits starts playback for the members that are ready.
            this.manager.getController().unpause();
        });
        actions.appendChild(this.startNowButton);

        root.appendChild(title);
        root.appendChild(this.membersContainer);
        root.appendChild(actions);
        document.body.appendChild(root);

        this.element = root;
        return root;
    }

    getWaitingSinceLocal() {
        const since = this.status?.WaitingSince;
        if (!(since instanceof Date) || isNaN(since.getTime())) return null;

        try {
            return this.manager.getTimeSyncCore().remoteDateToLocal(since);
        } catch {
            return since;
        }
    }

    update(status) {
        this.updatePanel(status);
        this.renderRoster();
    }

    /**
     * Shows the members of the group in a single line during normal play, under the header with the SyncPlay menu.
     */
    renderRoster() {
        const members = this.status?.Members || [];
        const show = members.length > 0 && !WaitStatusOverlay.isWaiting(this.status) && !this.osdHidden
            && (!this.element || this.element.classList.contains('syncPlayWaitStatus-hidden'));

        if (!this.rosterElement) {
            if (!show) return;
            this.rosterElement = createElement('div', 'syncPlayRoster syncPlayWaitStatus-hidden');
            this.rosterElement.setAttribute('aria-label', globalize.translate('SyncPlayRosterLabel'));
            document.body.appendChild(this.rosterElement);
        }

        const roster = this.rosterElement;
        roster.classList.toggle('syncPlayWaitStatus-hidden', !show);
        if (!show) return;

        while (roster.firstChild) roster.removeChild(roster.firstChild);
        const icon = createElement('span', 'material-icons groups syncPlayRoster-icon');
        icon.setAttribute('aria-hidden', 'true');
        roster.appendChild(icon);
        members.forEach((member, index) => {
            if (index > 0) roster.appendChild(document.createTextNode(', '));
            // Names come from other users: text only.
            const name = createElement('span', 'syncPlayRoster-name', member.UserName || '?');
            if (member.IsIgnoringWait) {
                name.classList.add('syncPlayRoster-away');
                name.title = globalize.translate('SyncPlayWaitStageNotFollowing');
            } else if (!member.IsReady) {
                name.classList.add('syncPlayRoster-away');
                name.title = globalize.translate('SyncPlayRosterCatchingUp');
            }
            roster.appendChild(name);
        });
    }

    updatePanel(status) {
        this.status = status;
        // Durations in the status are as of when the server sent it; they are counted on from here.
        this.receivedAt = Date.now();

        if (WaitStatusOverlay.isWaiting(status)) {
            clearTimeout(this.hideTimeout);
            this.hideTimeout = null;
            this.render();
            this.element.classList.remove('syncPlayWaitStatus-hidden');

            if (!this.tickInterval) {
                this.tickInterval = setInterval(() => this.render(), 1000);
            }
            return;
        }

        if (!this.element || this.element.classList.contains('syncPlayWaitStatus-hidden')) {
            this.stopTicking();
            return;
        }

        // Show the final state briefly (everyone ready), then get out of the way.
        if (status?.Members) this.render();
        clearTimeout(this.hideTimeout);
        this.hideTimeout = setTimeout(() => {
            this.element.classList.add('syncPlayWaitStatus-hidden');
            this.stopTicking();
            this.renderRoster();
        }, status ? HideDelay : 0);
    }

    stopTicking() {
        clearInterval(this.tickInterval);
        this.tickInterval = null;
    }

    renderElapsed() {
        if (!this.element) return;

        const sinceLocal = this.getWaitingSinceLocal();
        const elapsed = sinceLocal ? Date.now() - sinceLocal.getTime() : null;
        this.elapsedText.textContent = elapsed === null ? '' : formatElapsed(elapsed);
        this.startNowButton.hidden = !(WaitStatusOverlay.isWaiting(this.status) && elapsed !== null && elapsed >= StartNowDelay);
    }

    render() {
        this.ensureElement();

        const members = this.status?.Members || [];
        const waitingFor = members.filter(m => !m.IsReady && !m.IsIgnoringWait && !m.IsAbandoned);
        this.titleText.textContent = waitingFor.length > 0 ?
            globalize.translate('SyncPlayWaitTitleNames', formatNames(waitingFor.map(m => m.UserName || '?'))) :
            globalize.translate('SyncPlayWaitEveryoneReady');

        while (this.membersContainer.firstChild) {
            this.membersContainer.removeChild(this.membersContainer.firstChild);
        }
        const age = Math.max(0, (Date.now() - (this.receivedAt || Date.now())) / 1000);
        for (const member of members) {
            this.membersContainer.appendChild(this.renderMember(member, age));
        }
        this.renderElapsed();
    }

    /**
     * Renders one member: what it is doing, for how long, and the measurements that show whether it moves forward.
     * @param {Object} member The member status.
     * @param {number} age Seconds since the status was received.
     * @returns {HTMLElement} The row.
     */
    renderMember(member, age) {
        const row = createElement('div', 'syncPlayWaitStatus-member');
        const loading = !member.IsReady && !member.IsIgnoringWait;
        if (member.IsReady) row.classList.add('syncPlayWaitStatus-ready');

        const sinceProgress = isNumber(member.SecondsSinceProgress) ? member.SecondsSinceProgress + age : null;
        const giveUpIn = isNumber(member.SecondsUntilGiveUp) ? Math.max(0, member.SecondsUntilGiveUp - age) : null;
        const stalled = loading && !member.IsAbandoned && (member.IsStalled || (sinceProgress !== null && sinceProgress >= 5));
        if (stalled || member.IsAbandoned) row.classList.add('syncPlayWaitStatus-stalled');

        const line = createElement('div', 'syncPlayWaitStatus-memberLine');
        const name = createElement('span', 'syncPlayWaitStatus-name', member.UserName || '');
        if (member.DeviceName) {
            name.appendChild(document.createTextNode(' '));
            name.appendChild(createElement('span', 'syncPlayWaitStatus-device', `(${member.DeviceName})`));
        }

        let stageText;
        if (member.IsReady) {
            stageText = globalize.translate('SyncPlayWaitStageReady');
        } else if (member.IsIgnoringWait) {
            stageText = globalize.translate('SyncPlayWaitStageNotFollowing');
        } else if (member.IsAbandoned) {
            stageText = globalize.translate('SyncPlayWaitStageSkipped');
        } else if (member.IsStalled) {
            stageText = globalize.translate('SyncPlayWaitStageNotResponding');
        } else {
            stageText = globalize.translate(Object.hasOwn(StageStrings, member.Stage) ? StageStrings[member.Stage] : StageStrings.Unknown);
            if (isNumber(member.SecondsInStage)) {
                stageText += ` · ${formatElapsed((member.SecondsInStage + age) * 1000)}`;
            }
        }
        line.appendChild(name);
        line.appendChild(createElement('span', 'syncPlayWaitStatus-stage', stageText));
        row.appendChild(line);

        // A bar only for a real measurement: how much is buffered against what playback needs.
        const hasProgress = loading && !member.IsAbandoned && isNumber(member.Progress);
        if (member.IsReady || hasProgress) {
            const percent = member.IsReady ? 100 : Math.round(Math.min(1, Math.max(0, member.Progress)) * 100);
            const bar = createElement('div', 'syncPlayWaitStatus-bar');
            const fill = createElement('div', 'syncPlayWaitStatus-barFill');
            fill.style.width = `${percent}%`;
            bar.setAttribute('role', 'progressbar');
            bar.setAttribute('aria-label', member.UserName || '');
            bar.setAttribute('aria-valuemin', '0');
            bar.setAttribute('aria-valuemax', '100');
            bar.setAttribute('aria-valuenow', String(percent));
            bar.appendChild(fill);
            row.appendChild(bar);
        }

        if (!loading) {
            return row;
        }

        // The facts, measured by the member's player and by the server.
        const facts = [];
        if (isNumber(member.BufferedSeconds)) {
            facts.push(globalize.translate('SyncPlayWaitBuffered', member.BufferedSeconds.toFixed(1)));
        }
        if (isNumber(member.BytesPerSecond) && member.BytesPerSecond > 0) {
            facts.push(globalize.translate('SyncPlayWaitDownloading', formatRate(member.BytesPerSecond)));
        }
        if (member.IsTranscodingVideo === true || member.IsTranscodingVideo === false) {
            const key = member.IsTranscodingVideo ? 'SyncPlayWaitTranscoding' : 'SyncPlayWaitRemuxing';
            facts.push(isNumber(member.TranscodeSpeed) ?
                globalize.translate(key + 'Speed', member.TranscodeSpeed.toFixed(1)) :
                globalize.translate(key));
            if (isNumber(member.TranscodedAheadSeconds)) {
                facts.push(globalize.translate('SyncPlayWaitTranscodedAhead', Math.max(0, Math.round(member.TranscodedAheadSeconds))));
            }
        }
        if (facts.length === 0 && !member.IsAbandoned) {
            facts.push(globalize.translate('SyncPlayWaitNoMeasurements'));
        }
        if (facts.length > 0) {
            row.appendChild(createElement('div', 'syncPlayWaitStatus-facts', facts.join(' · ')));
        }

        // Whether it is moving forward, and what happens if it does not.
        let verdict = null;
        if (member.IsAbandoned) {
            verdict = globalize.translate('SyncPlayWaitSkippedDetail');
        } else if (member.IsStalled) {
            verdict = giveUpIn !== null ?
                globalize.translate('SyncPlayWaitNoResponseGiveUp', Math.ceil(giveUpIn)) :
                globalize.translate('SyncPlayWaitNoResponse');
        } else if (stalled) {
            verdict = giveUpIn !== null ?
                globalize.translate('SyncPlayWaitNoProgressGiveUp', Math.floor(sinceProgress), Math.ceil(giveUpIn)) :
                globalize.translate('SyncPlayWaitNoProgress', Math.floor(sinceProgress));
        } else if (sinceProgress !== null) {
            verdict = globalize.translate('SyncPlayWaitProgressing');
        }
        if (verdict) {
            row.appendChild(createElement('div', 'syncPlayWaitStatus-verdict', verdict));
        }

        return row;
    }
}

export default WaitStatusOverlay;
