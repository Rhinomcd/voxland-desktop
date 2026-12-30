/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2023 Vendicated and Vencord contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "@vencord/types/utils";
import { FluxDispatcher, showToast } from "@vencord/types/webpack/common";
import { listCaptureDevices, openCaptureDevice } from "renderer/captureDevices";
import { openScreenSharePicker, openShareSourcePicker } from "renderer/components/ScreenSharePicker";
import { screenShareSession } from "renderer/ipcCommands";
import { Settings, State } from "renderer/settings";
import { isLinux } from "renderer/utils";
import { getMaxCaptureSize, scaleToPixelCount, toHardwareScale } from "renderer/utils/encodeSize";
import { type EncoderWatchFinding, startScreenShareEncoderWatch } from "renderer/utils/screenShareEncoderWatch";
import type { RendererLogData, RendererLogEvent } from "shared/screenShareLog";

import { addPatch } from "./shared";

const logger = new Logger("VesktopStreamFixes");

const PRESET_CUSTOM = 3;
// From Discord's web MediaEngine
const VIDEO_RESOLUTION_SCALE = 1;
// The connection each shared track is sent on. Discord can move a track to a new one mid-share
const trackConnections = new WeakMap<MediaStreamTrack, any>();
const trackSizes = new WeakMap<MediaStreamTrack, string>();
const trackScales = new WeakMap<MediaStreamTrack, string>();

function logScreenShare(event: RendererLogEvent, data?: RendererLogData) {
    if (typeof VesktopNative === "undefined" || !VesktopNative?.debug?.logScreenShare) return;
    try {
        VesktopNative.debug.logScreenShare(event, data).catch(() => {});
    } catch {}
}

const REPEATED_ERROR_MS = 60_000;
const lastErrors = new Map<string, { error: string; at: number }>();

// Discord calls some patches every second, so an error that keeps happening is logged once a minute
function logShareError(operation: string, e: unknown) {
    const error = String(e);
    const last = lastErrors.get(operation);
    if (last?.error === error && Date.now() - last.at < REPEATED_ERROR_MS) return;
    lastErrors.set(operation, { error, at: Date.now() });
    logScreenShare("share-error", { operation, error });
}

// resolution 0 means source resolution
function getStreamQuality() {
    const { resolution = "720", frameRate = "30" } = State.store.screenshareQuality ?? {};
    return { resolution: Number(resolution), frameRate: Number(frameRate) };
}

function getTrackConstraints(resolution: number, frameRate: number): MediaTrackConstraints {
    const { width, height } = getMaxCaptureSize(resolution);
    return { frameRate: { ideal: frameRate, max: frameRate }, width: { max: width }, height: { max: height } };
}

// Roughly matches Discord's native 9Mbps for 1080p60, scaled by pixel rate
function getMaxBitrate(width: number, height: number, frameRate: number) {
    return Math.round(Math.min(Math.max(width * height * frameRate * 0.08, 3.5e6), 20e6));
}

// Chromium reads both settings at launch
let hardwareEncoding: boolean | undefined;
function usesHardwareEncoding() {
    return (hardwareEncoding ??=
        isLinux && !!Settings.store.hardwareVideoEncoding && VesktopNative.app.getEnableHardwareAcceleration());
}

function notifyFinding(finding: EncoderWatchFinding) {
    if (finding.kind === "cpu-fallback") {
        logger.warn("Screenshare fell back to CPU encoding", finding);
        showToast({
            text: `Screenshare fell back to CPU encoding (${finding.encoder}). Relaunch Voxland between calls to restore GPU encoding.`,
            variant: "critical"
        });
    } else {
        logger.warn("Screenshare encoder bitrate stalled", finding);
        showToast({
            text: `Screenshare bitrate is stuck low (~${finding.bitrateKbps} kbps at ${finding.width}x${finding.height}) — GPU encoder may not be reconfiguring.`,
            variant: "critical"
        });
    }
}

function watchShare(track: MediaStreamTrack) {
    const log = (event: RendererLogEvent, data?: RendererLogData) =>
        logScreenShare(event, { trackId: track.id, ...data });
    const onMute = () => log("share-track-mute");
    const onUnmute = () => log("share-track-unmute");
    let endedByCapture = false;

    track.addEventListener("mute", onMute);
    track.addEventListener("unmute", onUnmute);
    track.addEventListener("ended", () => (endedByCapture = true), { once: true });

    startScreenShareEncoderWatch(track, {
        getPeerConnection: () => trackConnections.get(track)?.pc,
        onEvent: log,
        expectHardwareEncoding: usesHardwareEncoding(),
        onFinding: notifyFinding,
        // track.stop() fires no "ended" event, so a share the user stops is noticed on the next poll
        onStop: () => {
            track.removeEventListener("mute", onMute);
            track.removeEventListener("unmute", onUnmute);
            log("share-end", { reason: endedByCapture ? "capture-ended" : "stopped" });
        }
    });
}

// conn is the web MediaEngine's connection
function applyStreamQuality(conn: any, track: MediaStreamTrack) {
    const { resolution, frameRate } = getStreamQuality();
    const settings = track.getSettings();

    const width = settings.width ?? Math.round((resolution * 16) / 9);
    const height = settings.height ?? resolution;
    const size = { width, height, framerate: frameRate };
    const bitrateMax = getMaxBitrate(width, height, frameRate);

    conn.videoQualityManager.setGoliveQuality({ capture: size, encode: size, bitrateMax });

    const params = conn.videoStreamParameters.find((p: any) => p.quality === 100) ?? conn.videoStreamParameters[0];
    if (params) {
        params.maxResolution = resolution
            ? { type: "fixed", width: Math.round((resolution * 16) / 9), height: resolution }
            : { type: "source", width: 0, height: 0 };
    }

    logger.info("Applied stream quality", { width, height, frameRate, bitrateMax, track: settings });

    const isWatched = trackConnections.has(track);
    trackConnections.set(track, conn);
    logScreenShare(isWatched ? "share-quality-update" : "share-start", {
        trackId: track.id,
        width,
        height,
        frameRate,
        resolution,
        bitrateMax,
        captureFrameRate: settings.frameRate,
        displaySurface: settings.displaySurface,
        contentHint: track.contentHint,
        hardwareEncoding: usesHardwareEncoding()
    });
    if (!isWatched) watchShare(track);
}

addPatch({
    patches: [
        {
            // Web MediaEngine connection
            find: "BaseWebRTCConnection.updateVideoQuality",
            replacement: [
                {
                    // Discord derives quality from the track's constraints, ignoring frame rate and using a fixed bitrate
                    match: /(setDesktopInput=(\i)=>\{if\(null!=\2\)\{)let.{0,350}?this\.videoQualityManager\.setGoliveQuality\(\{encode:\i,capture:\i,bitrateMax:\i\}\)/,
                    replace: "$1$self.applyStreamQuality(this,$2.stream.getVideoTracks()[0])"
                },
                {
                    // Changing quality of an ongoing stream, e.g. via the Stream Settings context menu
                    match: /((\i)=this\.desktopInputPool\.get\((\i)\.desktopDescription\.id\);if\(null==\2\))return;/,
                    replace: "$1return $self.updateOngoingStream(this,$3);"
                },
                {
                    // Discord can let WebRTC shrink a stream by fixed fractions, which often leaves an odd side.
                    // Runs every second while sharing
                    match: /getWebStreamingDegradation\(\)\{/,
                    replace: '$&if($self.keepHardwareEncoding(this))return"maintain-resolution";'
                },
                {
                    match: /(getVideoScale\(\i\)\{return )([^{}]+)\}/,
                    replace: "$1$self.getHardwareScale(this.streamVideoTrack,$2)}"
                }
            ]
        },
        {
            // Video quality manager
            find: "getDefaultGoliveQuality(){",
            replacement: {
                // When viewers want a smaller resolution, Discord lowers the bitrate but keeps encoding at the full
                // resolution. Lower the encode resolution too, like the native client does
                match: /(getGoliveQuality\(\i,(\i)\)\{.+?return new \i\(\{encode:)this\.goliveMaxQuality\.encode/,
                replace: "$1$self.scaleToPixelCount(this.goliveMaxQuality.encode,$2)"
            }
        },
        {
            // Stereo stream audio (sending and receiving) and a higher audio bitrate are behind an experiment
            // Force enable it
            find: 'push("web_screen_share_audio")',
            replacement: {
                match: /\i\.getConfig\(\{location:"RTCConnection"\}\)\.enabled(?=&&\i\.push\("web_screen_share_audio"\))/,
                replace: "true"
            }
        },
        {
            // Stream context menu. The Stream Settings submenu is only shown in the native client
            find: '"stream-settings-audio-enable"',
            replacement: {
                match: /\i\.isPlatformEmbedded(?=\?\(0,\i\.jsx\)\(\i\.\i,\{id:"stream-settings")/,
                replace: "true"
            }
        }
    ],

    applyStreamQuality(conn: any, track: MediaStreamTrack) {
        try {
            applyStreamQuality(conn, track);
        } catch (e) {
            logger.error("Failed to apply stream quality", e);
            logShareError("apply-stream-quality", e);
        }
    },

    scaleToPixelCount,

    getHardwareScale(track: MediaStreamTrack | null, scale: number | undefined) {
        try {
            if (!track || !usesHardwareEncoding()) return scale;
            const { width, height } = track.getSettings();
            if (!width || !height) return scale;

            const appliedScale = toHardwareScale({ width, height }, scale ?? 1);
            const key = `${width}x${height}:${scale}:${appliedScale}`;
            if (trackScales.get(track) !== key) {
                trackScales.set(track, key);
                logScreenShare("share-scale-adjust", {
                    trackId: track.id,
                    width,
                    height,
                    requestedScale: scale,
                    appliedScale
                });
            }
            return appliedScale;
        } catch (e) {
            logger.error("Failed to pick a hardware encoder scale", e);
            logShareError("pick-hardware-scale", e);
            return scale;
        }
    },

    keepHardwareEncoding(conn: any) {
        try {
            const hardware = usesHardwareEncoding();
            const track: MediaStreamTrack | null = conn.streamVideoTrack;
            if (track) {
                const { width, height } = track.getSettings();
                const size = `${width}x${height}`;
                const previousSize = trackSizes.get(track);
                if (previousSize !== size) {
                    trackSizes.set(track, size);
                    if (previousSize) logScreenShare("share-resize", { trackId: track.id, previousSize, size });
                    // The shared window was resized, so the scale may no longer give an even size
                    if (hardware) {
                        conn.setVideoEncoderParameters([
                            { parameter: VIDEO_RESOLUTION_SCALE, value: conn.requestedVideoScale }
                        ]);
                    }
                }
            }
            return hardware;
        } catch (e) {
            logger.error("Failed to keep the hardware encoder", e);
            logShareError("keep-hardware-encoding", e);
            return false;
        }
    },

    async updateOngoingStream(engine: any, { quality }: { quality?: { resolution: number; frameRate: number } }) {
        try {
            if (!quality) return;

            State.store.screenshareQuality = {
                resolution: String(quality.resolution),
                frameRate: String(quality.frameRate)
            };

            const conns: any[] = [];
            engine.eachConnection((c: any) => c.streamUserId === c.userId && conns.push(c), "stream");

            for (const conn of conns) {
                const track: MediaStreamTrack | undefined = conn.input.getVideoStream()?.getVideoTracks()[0];
                if (!track) continue;

                try {
                    await track.applyConstraints(getTrackConstraints(quality.resolution, quality.frameRate));
                    applyStreamQuality(conn, track);
                    conn.updateVideoQuality();
                    conn.handleVideo(conn.input.getVideoStreamId());
                } catch (e) {
                    logger.error("Failed to update stream quality", e);
                    logShareError("update-stream-quality", e);
                }
            }
        } catch (e) {
            logger.error("Failed to update ongoing stream", e);
            logShareError("update-ongoing-stream", e);
        }
    }
});

async function getVirtmic() {
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const audioDevice = devices.find(({ label }) => label === "vencord-screen-share");
        return audioDevice?.deviceId;
    } catch (e) {
        logShareError("find-virtmic", e);
        return null;
    }
}

const originalGetDisplayMedia = navigator.mediaDevices.getDisplayMedia;

const aborted = () => new DOMException("Permission denied", "NotAllowedError");

async function pickStream(mediaDevices: MediaDevices, opts?: DisplayMediaStreamOptions) {
    const devices = await listCaptureDevices().catch(() => []);
    if (!devices.length) return originalGetDisplayMedia.call(mediaDevices, opts);

    const source = await openShareSourcePicker(devices).catch(() => null);
    if (!source) throw aborted();
    if (source.kind === "display") return originalGetDisplayMedia.call(mediaDevices, opts);

    const pick = await openScreenSharePicker([source.device], true).catch(() => null);
    if (!pick) throw aborted();
    await screenShareSession.start(pick).catch(e => {
        logger.error("Failed to set up venmic", e);
        logShareError("start-virtmic", e);
    });
    try {
        return await openCaptureDevice(source.device.id);
    } catch (e) {
        logShareError("open-capture-device", e);
        await screenShareSession.stop();
        throw e;
    }
}

navigator.mediaDevices.getDisplayMedia = async function (opts) {
    // our picker runs while this is pending, so the quality is final once it resolves
    const stream = await pickStream(this, opts);
    const { resolution, frameRate } = getStreamQuality();
    const track = stream.getVideoTracks()[0];

    const contentHint = screenShareSession.contentHint();
    if (contentHint) track.contentHint = contentHint;

    try {
        await track.applyConstraints(getTrackConstraints(resolution, frameRate));
    } catch (e) {
        logger.error("Failed to apply constraints", e);
        logShareError("apply-constraints", e);
    }

    FluxDispatcher.dispatch({
        type: "STREAM_UPDATE_SETTINGS",
        preset: PRESET_CUSTOM,
        resolution,
        frameRate
    });

    try {
        await attachVirtmic(stream);
    } catch (e) {
        logShareError("attach-virtmic", e);
        stream.getTracks().forEach(t => t.stop());
        await screenShareSession.stop();
        throw e;
    }

    return stream;
};

async function attachVirtmic(stream: MediaStream) {
    const virtmicId = isLinux && (await getVirtmic());
    if (virtmicId) {
        const audio = await navigator.mediaDevices.getUserMedia({
            audio: {
                deviceId: {
                    exact: virtmicId
                },
                autoGainControl: false,
                echoCancellation: false,
                noiseSuppression: false,
                channelCount: 2,
                sampleRate: 48000,
                sampleSize: 16
            }
        });

        stream.getAudioTracks().forEach(t => stream.removeTrack(t));
        stream.addTrack(audio.getAudioTracks()[0]);
    }
}
