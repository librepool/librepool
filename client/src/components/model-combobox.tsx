import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ChevronsUpDown, Check, Search } from 'lucide-react'
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover'
import { Tooltip } from '@/components/tooltip'
import { useI18n } from '@/i18n'

// Searchable model picker, extracted from the Playground so every model
// selection in the dashboard can use the same control. Substring match over
// name, provider names, and id; arrow keys + Enter select. The Add key dialog
// reuses it for its provider list too (#707), hence `header`/`triggerPlaceholder`.
export interface ModelComboOption {
  value: string
  label: string
  /** Right-aligned hint: provider name or "N providers". */
  sub?: string
  isNew?: boolean
  /** Provider names when the model is served by several (hover + search). */
  platforms?: string[]
  /**
   * Caveat badge: the option stays selectable but is dimmed and tagged (e.g.
   * "no image support" while the Playground has an image attached).
   */
  note?: string
  /**
   * Section heading. Consecutive options sharing a group are listed under one
   * heading, drawn when the group changes (the Add key picker's Search vs
   * Models split). Options without one get no heading.
   */
  group?: string
}

export function ModelCombobox({
  value,
  options,
  onSelect,
  ariaLabel,
  placeholder,
  emptyText,
  header,
  footer,
  align = 'end',
  triggerClassName,
  triggerPlaceholder,
  ariaInvalid,
}: {
  value: string
  options: ModelComboOption[]
  onSelect: (value: string) => void
  ariaLabel: string
  placeholder: string
  emptyText: string
  /** Optional row pinned above the list (e.g. a filter toggle). */
  header?: ReactNode
  /** Optional hint row under the list (e.g. "add a key to see models"). */
  footer?: ReactNode
  align?: 'start' | 'center' | 'end'
  triggerClassName?: string
  /** Shown on the trigger while nothing is selected. */
  triggerPlaceholder?: string
  /** Marks the trigger invalid for assistive tech (the border is a class). */
  ariaInvalid?: boolean
}) {
  const { t } = useI18n()
  // One listbox id per picker instance: several ModelComboboxes render side by
  // side (Platform picker, model picker, endpoint picker), and
  // aria-controls/aria-activedescendant must not point at another one's list.
  const listboxId = `combobox-${useId().replace(/:/g, '')}-listbox`
  const optionId = (index: number) => `${listboxId}-option-${index}`
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const listboxRef = useRef<HTMLDivElement>(null)

  const q = query.trim().toLowerCase()
  const filtered = q
    ? options.filter(o => `${o.label} ${o.sub ?? ''} ${o.value} ${(o.platforms ?? []).join(' ')}`.toLowerCase().includes(q))
    : options
  // Callers change `options` while the popover stays open (AddKeyForm's "Hide
  // added" checkbox, lists filled asynchronously), so the stored cursor is
  // clamped to the current list instead of trusted: a stale index would leave
  // nothing highlighted and make Enter a no-op.
  const active = filtered.length === 0 ? 0 : Math.max(0, Math.min(cursor, filtered.length - 1))
  const triggerLabel = options.find(o => o.value === value)?.label ?? value
  const activeOptionId = filtered[active] ? optionId(active) : undefined

  function pick(v: string) {
    onSelect(v)
    setOpen(false)
    setQuery('')
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setCursor(Math.min(active + 1, filtered.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setCursor(Math.max(active - 1, 0))
    } else if (e.key === 'Enter' && filtered[active]) {
      e.preventDefault()
      pick(filtered[active].value)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      setOpen(false)
    }
  }

  useEffect(() => {
    const el = listboxRef.current?.querySelector(`[id="${activeOptionId}"]`)
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [active, activeOptionId])

  return (
    <Popover
      open={open}
      onOpenChange={o => {
        setOpen(o)
        if (!o) setQuery('')
        else setCursor(0)
      }}
    >
      <PopoverTrigger
        role="combobox"
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid || undefined}
        aria-expanded={open}
        aria-controls={listboxId}
        aria-activedescendant={activeOptionId}
        aria-autocomplete="list"
        className={
          triggerClassName ??
          'flex h-8 w-[260px] items-center justify-between gap-2 whitespace-nowrap rounded-lg border border-input bg-transparent px-3 text-sm outline-none transition-colors hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30'
        }
      >
        <span className={`truncate ${triggerLabel ? '' : 'text-muted-foreground'}`} title={triggerLabel || undefined}>{triggerLabel || triggerPlaceholder}</span>
        <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
      <PopoverContent align={align} className="w-[300px] p-0" onKeyDown={onKeyDown}>
        <div className="flex items-center gap-2 border-b px-3">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            value={query}
            onChange={e => {
              setQuery(e.target.value)
              setCursor(0)
            }}
            placeholder={placeholder}
            aria-label={placeholder}
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            className="h-9 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </div>
        {header}
        <div ref={listboxRef} id={listboxId} role="listbox" aria-label={ariaLabel} className="max-h-72 overflow-y-auto p-1">
          {filtered.length === 0 ? (
            <div role="status" className="px-2 py-6 text-center text-xs text-muted-foreground">{emptyText}</div>
          ) : (
            filtered.map((o, i) => (
              <Fragment key={o.value}>
                {o.group && o.group !== filtered[i - 1]?.group && (
                  <div className="px-2 pt-2 pb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground" role="separator">
                    {o.group}
                  </div>
                )}
                <button
                  id={optionId(i)}
                  type="button"
                  role="option"
                  aria-selected={o.value === value}
                  onMouseEnter={() => setCursor(i)}
                  onClick={() => pick(o.value)}
                  className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent hover:text-accent-foreground ${
                    o.value === value ? 'bg-accent/50' : i === active ? 'bg-muted' : ''
                  }`}
                >
                  <Check aria-hidden="true" className={`size-4 shrink-0 ${o.value === value ? 'opacity-100' : 'opacity-0'}`} />
                  <span className={`min-w-0 flex-1 truncate ${o.note ? 'opacity-50' : ''}`} title={o.label}>{o.label}</span>
                  {o.note && (
                    <span className="rounded px-1 py-0.5 text-[9px] font-semibold uppercase leading-none tracking-wide bg-amber-500/15 text-amber-600 dark:text-amber-400">
                      {o.note}
                    </span>
                  )}
                  {o.isNew && (
                    <span className="rounded px-1 py-0.5 text-[9px] font-semibold uppercase leading-none tracking-wide bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                      {t('models.newBadge')}
                    </span>
                  )}
                  {o.sub && ((o.platforms?.length ?? 0) > 1 ? (
                    <Tooltip text={t('models.servedBy', { providers: (o.platforms ?? []).join('\n') })}>
                      <span className="shrink-0 text-xs text-muted-foreground underline decoration-dotted underline-offset-2">{o.sub}</span>
                    </Tooltip>
                  ) : (
                    <span className="shrink-0 text-xs text-muted-foreground">{o.sub}</span>
                  ))}
                </button>
              </Fragment>
            ))
          )}
          {footer}
        </div>
      </PopoverContent>
    </Popover>
  )
}
