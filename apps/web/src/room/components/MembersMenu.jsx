// Presence popover in the top bar: who is in the room and what each device
// is doing with playback right now.

import { Icon } from '../../icons.jsx';

export default function MembersMenu({
  menuRef,
  open,
  onToggle,
  people,
  capacity,
  ownClientId,
  peerLabel,
}) {
  return (
    <div className="members-menu" ref={menuRef}>
      <button
        type="button"
        className={`presence ${open ? 'open' : ''}`}
        title={`${people.length} / ${capacity} 人`}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={onToggle}
      >
        <Icon name="users" size={14} />
        <span>{people.length}/{capacity}</span>
      </button>
      {open ? (
        <div className="members-popover" role="dialog" aria-label="房间成员">
          <div className="members-popover-head">
            <strong>房间成员</strong>
            <span className="meta">{people.length}/{capacity}</span>
          </div>
          {people.length ? (
            <ul className="room-member-list">
              {people.map(person => (
                <li key={person.clientId}>
                  <span className={`status-dot ${person.isComputer ? 'on' : ''}`} />
                  <strong>{person.name || person.username || '成员'}</strong>
                  <span className="member-playback-status">
                    {person.clientId === ownClientId ? '本机' : peerLabel(person)}
                  </span>
                </li>
              ))}
            </ul>
          ) : <p className="panel-note">当前没有在线成员</p>}
        </div>
      ) : null}
    </div>
  );
}
