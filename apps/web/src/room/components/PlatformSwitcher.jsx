// The resident playback-source segmented switcher, `[ X | YouTube | 混合 ]`.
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
      <button
        type="button"
        role="tab"
        aria-selected={platform === 'mixed'}
        className={`platform-switch-option${platform === 'mixed' ? ' active' : ''}`}
        onClick={() => onChange('mixed')}
      >
        混合
      </button>
    </div>
  );
}
