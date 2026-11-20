// Bottom tab bar on narrow screens; it drives the same side panel drawer.

import { memo } from 'react';
import { Icon } from '../../icons.jsx';

function MobileTabs({ active, open, onSelect, role, favoriteCount, seenCount, followCount, chatCount }) {
  const tabs = [
    { id: 'discover', label: '发现', icon: 'search' },
    { id: 'favorites', label: `收藏${favoriteCount ? ` · ${favoriteCount}` : ''}`, icon: 'star' },
    { id: 'seen', label: `看过${seenCount ? ` · ${seenCount}` : ''}`, icon: 'film' },
    { id: 'follows', label: `关注${followCount ? ` · ${followCount}` : ''}`, icon: 'users' },
    ...(role === 'host' ? [{ id: 'parse', label: '解析台', icon: 'monitor' }] : []),
    { id: 'chat', label: `聊天${chatCount ? ` · ${chatCount}` : ''}`, icon: 'message' },
    { id: 'settings', label: '设置', icon: 'settings' },
  ];

  return (
    <nav className="mobile-tabbar" aria-label="房间工具">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          type="button"
          className={`mobile-tab${active === tab.id && open ? ' active' : ''}`}
          onClick={() => onSelect(tab.id)}
          aria-expanded={open && active === tab.id}
        >
          <Icon name={tab.icon} size={19} />
          <span>{tab.label}</span>
        </button>
      ))}
    </nav>
  );
}

export default memo(MobileTabs);
