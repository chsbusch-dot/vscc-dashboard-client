import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Box } from '@mui/material';
import { addonPanels, subscribeWaveform } from './index';

/** Contains a throwing add-on panel so it cannot blank the other panels or the dashboard. */
class PanelBoundary extends Component<{ id: string; title?: string; children: ReactNode }, { failed: boolean }> {
    state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    componentDidCatch(error: Error, info: ErrorInfo) {
        console.error(`Add-on panel "${this.props.id}" crashed`, error, info.componentStack);
    }

    render() {
        if (this.state.failed) {
            return (
                <Box data-addon-panel={this.props.id} data-addon-failed="" role="alert" sx={{ mt: 2, p: 2, border: 1, borderColor: 'divider', borderRadius: 1, color: 'text.secondary', fontSize: '0.875rem' }}>
                    Panel &quot;{this.props.title ?? this.props.id}&quot; failed to load.
                </Box>
            );
        }
        return this.props.children;
    }
}

/** Slot for build-injected panels: those of `family`, or those without a family when
 *  unset. Renders nothing when none match. Each panel has its own error boundary. */
const AddonPanels = ({ family }: { family?: string }) => {
    const panels = addonPanels.filter(p => p.family === family);
    if (panels.length === 0) return null;
    return (
        <Box data-addon-slot={family ?? ''}>
            {panels.map(({ id, title, component: Panel }) => (
                <PanelBoundary key={id} id={id} title={title}>
                    <Box data-addon-panel={id} sx={{ mt: 2 }}>
                        <Panel subscribeWaveform={subscribeWaveform} />
                    </Box>
                </PanelBoundary>
            ))}
        </Box>
    );
};

export default AddonPanels;
