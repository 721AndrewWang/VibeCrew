import { type LangChoice, tr } from '../i18n';
import { cx } from '../utils';

/** Each language in its own words, so that someone who can't read the page finds theirs. */
export function LanguageChoice({ value, onChange }: { value: LangChoice; onChange: (v: LangChoice) => void }) {
  const options: [LangChoice, string][] = [
    ['', tr('Automatic')],
    ['en', 'English'],
    ['zh', '中文'],
  ];
  return (
    <div className="segmented" role="radiogroup" aria-label={tr('Language')}>
      {options.map(([id, name]) => (
        <button key={id} type="button" role="radio" aria-checked={value === id} className={cx(value === id && 'on')} onClick={() => onChange(id)}>
          {name}
        </button>
      ))}
    </div>
  );
}
