/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/** The only events the renderer may write to the screen share log. */
export const RENDERER_LOG_EVENTS = [
    "share-start",
    "share-quality-update",
    "share-resize",
    "share-scale-adjust",
    "share-track-mute",
    "share-track-unmute",
    "share-end",
    "share-error",
    "stats-baseline",
    "encoder-change",
    "quality-limitation-change",
    "resolution-change",
    "encode-latency-spike",
    "encode-latency-recovered",
    "bitrate-degraded",
    "bitrate-recovered",
    "frame-stall",
    "frame-stall-recovered",
    "packet-loss-or-pli",
    "packet-loss-or-pli-recovered",
    "pc-state-change",
    "watchdog-finding"
] as const;

/** The only data keys the renderer may write to the screen share log. */
export const RENDERER_LOG_KEYS = [
    "trackId",
    "operation",
    "error",
    "reason",

    "frameRate",
    "resolution",
    "bitrateMax",
    "captureFrameRate",
    "displaySurface",
    "contentHint",
    "hardwareEncoding",
    "size",
    "previousSize",
    "requestedScale",
    "appliedScale",

    "encoder",
    "powerEfficientEncoder",
    "codec",
    "width",
    "height",
    "sourceWidth",
    "sourceHeight",
    "fps",
    "sourceFps",
    "qualityLimitationReason",
    "qualityLimitationResolutionChanges",
    "encodingActive",
    "degradationPreference",
    "scaleResolutionDownBy",
    "maxBitrate",
    "maxFramerate",
    "availableOutgoingBitrate",
    "packetsLost",
    "fractionLost",
    "rttMs",
    "jitterMs",
    "connectionState",
    "iceConnectionState",
    "intervalMs",
    "bitrateKbps",
    "encodeMs",
    "packetSendDelayMs",
    "framesEncodedDelta",
    "framesSentDelta",
    "sourceFramesDelta",
    "keyFramesDelta",
    "pliDelta",
    "firDelta",
    "nackDelta",

    "previousEncoder",
    "previousPowerEfficientEncoder",
    "previousCodec",
    "previousReason",
    "previousWidth",
    "previousHeight",
    "previousConnectionState",
    "previousIceConnectionState",
    "kind",
    "stallKind",
    "durationMs",
    "ongoingMs"
] as const;

export type RendererLogEvent = (typeof RENDERER_LOG_EVENTS)[number];
export type RendererLogData = Partial<Record<(typeof RENDERER_LOG_KEYS)[number], unknown>>;
