// Tab strip for the side panel. The parse tab only exists for the host.

import { memo } from 'react';
import { Icon } from '../../icons.jsx';

const TABS = [
  { id: 'discover', label: '发现', icon: 'search' },
  { id: 'favorites', label: '收藏', icon: 'star' },
  { id: 'seen', label: '看过', icon: 'film' },
  { id: 'follows', label: '关注', icon: 'users' },
  { id: 'chat', label: '聊天', icon: 'message' },
  { id: 'settings', label: '设置', icon: 'settings', className: 'side-tab side-tab-settings' },
];

function SideTabs({ active, onSelect, onClose, role, favoriteCount, seenCount, followCount, chatCount }) {
  const tabs = role === 'host'
    ? [...TABS.slice(0, 2), { id: 'parse', label: '解析台', icon: 'monitor' }, ...TABS.slice(2)]
    : TABS;

  return (
    <div className="side-tabs" role="tablist" aria-label="房间工具">
      <div className="side-tab-list">
        {tabs.map((tab) => {
          const selected = active === tab.id;
          const count = tab.id === 'favorites'
            ? favoriteCount
            : tab.id === 'seen' ? seenCount : tab.id === 'follows' ? followCount : tab.id === 'chat' ? chatCount : 0;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              className={`${tab.className || 'side-tab'}${selected ? ' active' : ''}`}
              onClick={() => onSelect(tab.id)}
              title={tab.id === 'settings' ? '设置与高级选项' : undefined}
            >
              <Icon name={tab.icon} size={15} />
              {tab.label}
              {count ? <span className="side-tab-count">{count}</span> : null}
            </button>
          );
        })}
      </div>
      <button
        type="button"
        className="icon-button side-close"
        onClick={onClose}
        title="收起面板"
        aria-label="收起面板"
      >
        <Icon name="x" size={16} />
      </button>
    </div>
  );
}

export default memo(SideTabs);
