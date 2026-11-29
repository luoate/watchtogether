// The resident playback-source segmented switcher, `[ X | YouTube ]`.
// Selecting a source only aims discovery and bare-id parsing at that
// platform; it never clears the (mixed-platform) queue.
export default function PlatformSwitcher({ platform, onChange, className = '' }) {
  return (
    <div className={`platform-switch${className ? ` ${className}` : ''}`} role="tablist" aria-label="播放源">
      <button
        type="button"
        role="tab"
        aria-selected={platform === 'x'}
        className={`platform-switch-option${platform === 'x' ? ' active' : ''}`}
        onClick={() => onChange('x')}
      >
        X
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={platform === 'youtube'}
        className={`platform-switch-option${platform === 'youtube' ? ' active' : ''}`}
        onClick={() => onChange('youtube')}
      >
        YouTube
      </button>
    </div>
  );
}
