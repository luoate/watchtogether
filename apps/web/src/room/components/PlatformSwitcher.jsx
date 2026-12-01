import { SITE_NAMES } from '@wt/shared';

export default function PlatformSwitcher({ platform, onChange, sites = {}, className = '' }) {
  return <label className={'field ' + className}>
    <span>找片站点</span>
    <select className="input" value={platform} onChange={event => onChange(event.target.value)}>
      {Object.entries({ ...SITE_NAMES, mixed: '混合来源' }).map(([id, label]) =>
        <option key={id} value={id} disabled={sites[id]?.enabled === false}>
          {label}{sites[id]?.enabled === false ? '（已关闭）' : ''}
        </option>)}
    </select>
  </label>;
}
