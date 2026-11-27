import React from 'react';
import { Icon } from '../icons.jsx';

export function Brand({ compact = false, onNavigate }) {
  return (
    <a className={`brand${compact ? ' compact' : ''}`} href="/" aria-label="WatchTogether 主页" title="返回主页"
      onClick={event => {
        if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) onNavigate?.();
      }}>
      <span className="brand-mark" aria-hidden="true">
        <Icon name="film" size={compact ? 15 : 18} />
      </span>
      <span className="brand-name">WatchTogether</span>
    </a>
  );
}

export function ThemeToggle({ theme, onToggle }) {
  const next = theme === 'dark' ? '浅色' : '深色';
  return (
    <button
      type="button"
      className="icon-button theme-toggle"
      onClick={onToggle}
      title={`切换到${next}模式`}
      aria-label={`切换到${next}模式`}
    >
      <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
    </button>
  );
}

export function FloatingToast({ message, busy = false, onDismiss }) {
  return (
    <div className={`floating-toast${busy ? ' is-busy' : ''}`} role="status" aria-live="polite">
      {busy ? <span className="toast-spinner" aria-hidden="true" /> : <span className="toast-indicator" aria-hidden="true">✓</span>}
      <span>{message}</span>
      {onDismiss ? <button type="button" className="toast-dismiss" onClick={onDismiss} aria-label="关闭提示">×</button> : null}
    </div>
  );
}
