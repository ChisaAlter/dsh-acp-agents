import { h } from './primitives.js';

export function resolveOptionValue(selections, option) {
  return (selections || []).find((entry) => entry.id === option.id)?.value ?? option.currentValue;
}

export function renderOptionField({
  option,
  value,
  disabled,
  onChange,
  t,
  className,
  labelClassName,
}) {
  return h(
    'label',
    { key: option.id, className, title: option.description || '' },
    h('span', labelClassName ? { className: labelClassName } : null, option.name || option.label || option.id),
    option.type === 'boolean'
      ? h('input', {
          type: 'checkbox',
          checked: value === true,
          disabled,
          onChange: (event) => void onChange(option, event.target.checked),
        })
      : h(
          'select',
          {
            className: 'dsh-acp-settings-select',
            value: value ?? '',
            disabled,
            onChange: (event) => void onChange(option, event.target.value),
          },
          value === undefined ? h('option', { value: '', disabled: true }, t('effort.providerDefault')) : null,
          (option.options || []).map((choice) =>
            h('option', { key: choice.id, value: choice.id }, choice.name || choice.label || choice.id),
          ),
        ),
  );
}
