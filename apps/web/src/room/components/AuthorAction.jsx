import { itemExternalUrl, SITE_NAMES } from '@wt/shared';
import { Icon } from '../../icons.jsx';

export default function AuthorAction({ item, followed, onToggle, className = '', compact = false }) {
  if (!item) return null;
  const platform = item.platform || 'x';
  if (platform !== 'x' && platform !== 'youtube') {
    const href = platform === 'bilibili' && item.authorId ? 'https://space.bilibili.com/' + item.authorId : itemExternalUrl(item);
    if (!href) return null;
    const label = '去' + (SITE_NAMES[platform] || '原站') + '关注';
    return <a href={href} target="_blank" rel="noreferrer" className={className} title={label} aria-label={label}>
      <Icon name="user-plus" size={17} />{!compact && label}
    </a>;
  }
  const label = followed ? '取消关注作者' : '关注作者';
  return <button type="button" className={className + (followed ? ' active' : '')} aria-pressed={Boolean(followed)}
    title={label} aria-label={label} disabled={!item.handle && !item.channelId} onClick={() => onToggle(item)}>
    <Icon name={followed ? 'user-check' : 'user-plus'} size={17} />{!compact && (followed ? '已关注' : '关注')}
  </button>;
}
