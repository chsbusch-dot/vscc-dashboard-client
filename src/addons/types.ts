import type { ComponentType } from 'react';
import type { MqttTelemetryMessage } from '../utils/dataParser';

/** One sample exactly as the live stream carried it: no resampling, no merging. */
export type WaveformSample = MqttTelemetryMessage;

/** One received live-stream message: its topic and its samples, in arrival order. */
export interface WaveformFrame {
    topic: string;
    samples: WaveformSample[];
}

export type WaveformListener = (frame: WaveformFrame) => void;

/** Receive the samples of `ids` as frames arrive. Returns the unsubscribe function. */
export type SubscribeWaveform = (ids: readonly string[], listener: WaveformListener) => () => void;

export interface AddonPanelProps {
    subscribeWaveform: SubscribeWaveform;
}

export interface AddonPanel {
    /** Stable key, also set as the panel wrapper's data-addon-panel attribute. */
    id: string;
    component: ComponentType<AddonPanelProps>;
    /** Display name used in the "failed to load" placeholder; falls back to `id`. */
    title?: string;
    /** Mounts right after the charts of the `signals` with this family (see SignalMeta.family). */
    family?: string;
}

/** Display metadata of one series: the shape of a PHYSIO_META entry. */
export interface SignalMeta {
    /** Label in the live menu, the session legend and the chart's stats box and tooltip. */
    name: string;
    /** Y-axis title and tooltip unit, '' for none. */
    unit: string;
    /** Selected series with the same group share one chart. */
    group: string;
    /** CSS colour of the line, the checkbox and the stats box. */
    color: string;
    /**
     * Series and panels of one family list as one block in the menu and chart as one
     * block under the wave charts, followed by that family's panels. Unset: the series
     * lists and charts in its own place.
     */
    family?: string;
    /**
     * Value-axis bounds for charts of this series. A bound that is set is fixed and a
     * bound left out follows the data, so `{ min: 0, max: 100 }` pins a percentage and
     * `{ min: 0 }` keeps the axis from going below zero. Unset: the axis follows the data.
     * A chart that holds several series uses a bound only when every series sets it.
     */
    yRange?: YRangeHint;
}

/** See SignalMeta.yRange. */
export interface YRangeHint {
    min?: number;
    max?: number;
}

/** What the module behind the `vscc-addons` entry point default-exports. */
export interface DashboardAddons {
    /** Extra live topics to subscribe on connect. Core drops their samples, add-ons read them. */
    topics?: readonly string[];
    /**
     * Live topics whose samples core charts, each mapped to the `signals` ids it takes
     * from that topic. Core subscribes them on connect and buffers those samples like
     * its own HF waves (a sample or an array of samples per message, flushed into the
     * live store every 100 ms), so a selected id charts live. Other ids on the topic,
     * ids not registered in `signals` and topics not listed here only reach the tap.
     * A topic core maps itself keeps its core mapping.
     */
    waveTopics?: Readonly<Record<string, readonly string[]>>;
    /** Panels mounted under the core charts, in this order, a panel with a family after its family's charts. */
    panels?: readonly AddonPanel[];
    /**
     * Extra series keyed by physio_id, listed after the core ones in the live menu
     * (each family as one block) and shown in the session legend. A core id keeps its
     * core metadata.
     */
    signals?: Readonly<Record<string, SignalMeta>>;
}
