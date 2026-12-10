import { Component } from 'react';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';

// Catches a render error anywhere in the Trip planner so the driver sees a
// message and a way out ("Try again" starts a fresh form, saved trips are kept)
// instead of a blank screen. The error text is shown small so a screenshot of
// it tells us exactly what failed.
export default class TripErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('Trip page error:', error, info?.componentStack);
  }

  componentDidUpdate(prevProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const labels = this.props.labels || {};
    return (
      <div className="px-4 pt-6" data-testid="trip-error">
        <div className="rounded-xl border border-warning/40 bg-warning-surface p-4 text-warning-surface-foreground">
          <div className="flex items-center gap-2 font-semibold text-sm">
            <AlertTriangle className="w-4 h-4" /> {labels.title || 'Something went wrong on the Trip page'}
          </div>
          <p className="text-xs mt-1">{labels.body || 'Your saved trips and logbook are safe.'}</p>
          <p className="text-[10px] mt-2 opacity-70 break-words">{String(error?.message || error)}</p>
          <div className="flex gap-2 mt-3">
            <Button size="sm" onClick={() => { this.setState({ error: null }); this.props.onReset?.(); }}>
              {labels.retry || 'Try again'}
            </Button>
            <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
              {labels.reload || 'Reload page'}
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
